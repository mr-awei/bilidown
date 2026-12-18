'use strict';

// 哔哩哔哩 Web 数据通道：Node 侧 electron.net.fetch 直连 + WBI 签名，
// 登录态复用 persist:bili 分区 cookie（SESSDATA / DedeUserID）。
// 对外方法形态对齐原 Douyin 通道，主进程/本地库按同一契约调用。
const { session, BrowserWindow } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const API = 'https://api.bilibili.com';

// WBI 混排索引表（前端混淆提取，自 wbi 上线以来未变）
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 52, 44, 34,
];
const CHR_FILTER = /[!'()*]/g;

function md5(s) { return crypto.createHash('md5').update(s, 'utf8').digest('hex'); }
function getMixinKey(orig) { return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32); }

function isMid(s) { return /^\d{5,12}$/.test(String(s || '').trim()); }

class Bilibili {
  constructor() {
    this.chain = Promise.resolve();
    this.pending = 0;
    this.paused = false;
    this.lastAt = 0;
    this.minGap = 260;
    this.riskBackoff = 0;
    this.cooldownUntil = 0;
    this.imgKey = '';
    this.subKey = '';
    this.keysAt = 0;
    this.win = null;
  }

  // 主进程启动 / showWindow 前预热：播种指纹 + 取 WBI 密钥（不建后台窗口）
  async ensure() { await this.ensureKeys(); }

  setPacing(gap) {
    const n = Number(gap) || 0;
    this.minGap = Math.max(260, Math.min(8000, n));
    return this.minGap;
  }

  noteRisk(status) {
    const code = Number(status) || 0;
    if (code !== 412 && code !== 429 && code !== -352 && code !== 799) return;
    this.riskBackoff = Math.min(120000, Math.max(4000, (this.riskBackoff || 2000) * 2));
    this.cooldownUntil = Date.now() + this.riskBackoff;
  }

  noteHealthy() {
    if (Date.now() >= this.cooldownUntil) this.riskBackoff = 0;
  }

  get ses() { return session.fromPartition('persist:bili'); }

  get busy() { return this.pending > 0; }
  idle() { return this.chain.catch(() => { }); }

  // 串行网关：避免多任务并发撞风控；保留与原通道一致的退避/独占语义
  enqueue(fn) {
    this.pending++;
    const p = this.chain.then(async () => {
      while (this.paused) await new Promise((r) => setTimeout(r, 300));
      const gap = Math.max(this.minGap - (Date.now() - this.lastAt), this.cooldownUntil - Date.now());
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      this.lastAt = Date.now();
      return fn();
    }).finally(() => { this.pending = Math.max(0, this.pending - 1); });
    this.chain = p.catch(() => { });
    return p;
  }

  // 纯 Node https 请求（带分区 Cookie）：Electron net.fetch 走 Chromium 网络栈，
  // 请求指纹缺浏览器上下文，B 站 WBI 接口会直接 412 request was banned；Node TLS 指纹正常
  raw(url, { method = 'GET', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(url); } catch (e) { return reject(e); }
      const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
      const req = mod.request(u, { method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // 单条 CDN 下载：Node https 直连 + 分区 Cookie/Referer，跟随 302，先写 .part 再改名
  async _downloadOnce(url, dest, timeoutMs = 300000, referer = REFERER, redirects = 0, onProgress = null) {
    let u;
    try { u = new URL(String(url).replace(/^http:\/\//, 'https://')); } catch (e) { throw new Error('下载地址无效'); }
    const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
    const cookie = await this.cookieHeader(u.href).catch(() => '');
    return await new Promise((resolve, reject) => {
      const headers = {
        'User-Agent': UA, Referer: referer, Origin: 'https://www.bilibili.com',
        Accept: '*/*', 'Accept-Encoding': 'identity',
      };
      if (cookie) headers.Cookie = cookie;
      const req = mod.request(u, { method: 'GET', headers }, (res) => {
        const st = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(st) && res.headers.location && redirects < 4) {
          res.resume();
          const next = new URL(res.headers.location, u).href;
          this._downloadOnce(next, dest, timeoutMs, referer, redirects + 1, onProgress).then(resolve, reject);
          return;
        }
        if (st !== 200 && st !== 206) {
          res.resume();
          if ([403, 412, 429].includes(st)) this.noteRisk(st);
          const e = new Error(`CDN HTTP ${st}`);
          e.biliCode = st; e.biliBlocked = [403, 412, 429].includes(st);
          return reject(e);
        }
        const tmp = dest + '.part';
        try { fs.mkdirSync(require('node:path').dirname(dest), { recursive: true }); } catch { }
        const ws = fs.createWriteStream(tmp);
        let size = 0;
        const total = Number(res.headers['content-length'] || 0);
        res.on('data', (c) => {
          size += c.length;
          if (onProgress) { try { onProgress(size, total); } catch { } }
        });
        pipeline(res, ws).then(() => {
          if (!size) { try { fs.rmSync(tmp, { force: true }); } catch { } return reject(new Error('下载内容为空')); }
          try { fs.rmSync(dest, { force: true }); fs.renameSync(tmp, dest); } catch (e) { return reject(e); }
          resolve(size);
        }).catch((err) => {
          try { fs.rmSync(tmp, { force: true }); } catch { }
          reject(err);
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('CDN 下载超时')));
      req.on('error', reject);
      req.end();
    });
  }

  // 多线路重试下载：主地址 + 全部备用镜像，每条线路重试 attempts 次，任一路成功即返回字节数
  async download(urls, dest, { timeoutMs = 300000, attempts = 2, minSize = 1, onProgress = null } = {}) {
    const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map((x) => String(x).replace(/^http:\/\//, 'https://')))];
    if (!list.length) throw new Error('没有可用的下载地址');
    let lastErr = null;
    for (const url of list) {
      for (let a = 0; a < attempts; a++) {
        try {
          const size = await this._downloadOnce(url, dest, timeoutMs, undefined, 0, onProgress);
          if (size >= minSize) return size;
          lastErr = new Error('下载内容不完整');
        } catch (e) {
          lastErr = e;
        }
        if (a < attempts - 1 || url !== list[list.length - 1]) {
          const cool = Math.min(8000, Math.max(0, (this.cooldownUntil || 0) - Date.now()));
          await sleep(Math.max(700 + a * 1200, cool) + Math.round(Math.random() * 500));
        }
      }
    }
    throw lastErr || new Error('下载失败');
  }

  async cookieHeader(url) {
    const ck = await this.ses.cookies.get({ url }).catch(() => []);
    return ck.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  async http(pathName, params = {}, { signed = false, method = 'GET', body = null } = {}) {
    const attempts = signed ? 3 : 2;
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await this._httpOnce(pathName, params, { signed, method, body });
      } catch (e) {
        lastErr = e;
        const code = Number(e && e.biliCode) || 0;
        const blocked = !!(e && e.biliBlocked);
        const retryable = (blocked && [412, 429, -352, -509, -799, -412, 0].includes(code))
          || /HTTP 5\d\d|超时|ECONN|socket|非 JSON/i.test(String(e && e.message || ''));
        if (!retryable || attempt >= attempts - 1) throw e;
        if ([412, -352, -412, -799].includes(code)) {
          // 风控命中：清掉 WBI 密钥和旧冷却，换新指纹/新签名再试
          this.imgKey = ''; this.subKey = ''; this.keysAt = 0;
          await this.ensureBuvid().catch(() => { });
        }
        const wait = Math.min(15000, Math.max(1200, (this.cooldownUntil || 0) - Date.now())) + Math.round(Math.random() * 800);
        await sleep(wait);
      }
    }
    throw lastErr || new Error('B站接口请求失败');
  }

  async _httpOnce(pathName, params = {}, { signed = false, method = 'GET', body = null } = {}) {
    let query = '';
    const merged = { ...params };
    if (signed) {
      await this.ensureKeys();
      merged.wts = Math.round(Date.now() / 1000);
      const mixinKey = getMixinKey(this.imgKey + this.subKey);
      const qs = Object.keys(merged).sort().map((k) => {
        const v = String(merged[k]).replace(CHR_FILTER, '');
        return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
      }).join('&');
      const wbiSign = md5(qs + mixinKey);
      query = qs + '&w_rid=' + wbiSign;
    } else if (Object.keys(merged).length) {
      query = new URLSearchParams(merged).toString();
    }
    const url = API + pathName + (query ? '?' + query : '');
    const headers = {
      'User-Agent': UA, Referer: REFERER, Origin: 'https://www.bilibili.com',
      Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9',
      Cookie: await this.cookieHeader(url),
    };
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const res = await this.raw(url, { method, headers, body: body || null });
    if (res.status < 200 || res.status >= 300) {
      this.noteRisk(res.status);
      const e = new Error(`HTTP ${res.status}`);
      e.biliBlocked = true; e.dyBlocked = true;
      e.biliCode = res.status;
      throw e;
    }
    const text = res.text;
    if (!text || text[0] !== '{') {
      const e = new Error('接口返回非 JSON（可能被风控降级）');
      e.biliBlocked = true; e.dyBlocked = true;
      e.biliCode = res.status || 0;
      throw e;
    }
    const json = JSON.parse(text);
    if (json.code !== 0) {
      this.noteRisk(json.code);
      const e = new Error(json.message || `B站接口错误 code=${json.code}`);
      e.biliBlocked = true; e.dyBlocked = true;
      e.biliCode = json.code;
      throw e;
    }
    this.noteHealthy();
    return json.data;
  }

  // 设备指纹：分区里缺 buvid3/buvid4 时，从指纹 SPI 播种一份，降低匿名请求被 -352 拦的概率
  async ensureBuvid() {
    try {
      const exist = await this.ses.cookies.get({ domain: '.bilibili.com' });
      if (exist.some((c) => c.name === 'buvid3')) return;
      const res = await this.raw(API + '/x/frontend/finger/spi', {
        headers: { 'User-Agent': UA, Referer: REFERER },
      }).catch(() => null);
      const json = res ? JSON.parse(res.text || '{}') : null;
      const d = json && json.data;
      if (!d) return;
      const put = (name, value) => this.ses.cookies.set({ url: 'https://www.bilibili.com/', name, value, domain: '.bilibili.com', path: '/', secure: true, httpOnly: false });
      if (d.b_3) await put('buvid3', d.b_3);
      if (d.b_4) await put('buvid4', d.b_4);
    } catch { }
  }

  // 取 WBI 密钥：nav 接口匿名返回 code=-101 但仍带 wbi_img，这里容忍未登录码，不按风控抛错
  async ensureKeys() {
    await this.ensureBuvid();
    if (this.imgKey && this.subKey && Date.now() - this.keysAt < 10 * 3600 * 1000) return;
    let data = null;
    try {
      const res = await this.raw(API + '/x/web-interface/nav', {
        headers: { 'User-Agent': UA, Referer: REFERER, Accept: 'application/json', Cookie: await this.cookieHeader(API + '/x/web-interface/nav') },
      }).catch(() => null);
      let json = null;
      try { json = res ? JSON.parse(res.text || '') : null; } catch { json = null; }
      data = json && json.data;
    } catch { data = null; }
    const img = data && data.wbi_img;
    if (!img || !img.img_url) return;
    const cut = (u) => { const i = u.lastIndexOf('/'); const j = u.lastIndexOf('.'); return u.slice(i + 1, j > i ? j : undefined); };
    this.imgKey = cut(img.img_url);
    this.subKey = cut(img.sub_url);
    this.keysAt = Date.now();
  }

  state() { return { busy: this.busy, pending: this.pending, keys: !!(this.imgKey && this.subKey), badStreak: 0 }; }

  async loginState() {
    const cookies = await this.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
    const has = cookies.some((c) => c.name === 'SESSDATA' || c.name === 'DedeUserID');
    return { loggedIn: has, cookies: cookies.length };
  }

  // 作者资料：card 取昵称/头像/签名/粉丝，navnum 取稿件数，relation/stat 补关注数
  profile(mid) {
    return this.enqueue(async () => {
      const m = String(mid || '').trim();
      if (!isMid(m)) throw new Error('MID 格式不正确');
      const card = await this.http('/x/web-interface/card', { mid: m }).catch(() => null);
      const c = card && card.card;
      if (!c) return null;
      let follower = Number(c.fans || 0), following = Number(c.attention || 0), archive = 0;
      try {
        const nav = await this.http('/x/space/navnum', { mid: m });
        if (nav && nav.video != null) archive = Number(nav.video) || 0;
      } catch { }
      try {
        const stat = await this.http('/x/relation/stat', { vmid: m });
        if (stat) { follower = stat.follower || follower; following = stat.following || following; }
      } catch { }
      return normalizeUser({
        mid: c.mid || m, name: c.name, sign: c.sign || c.description, face: c.face,
        archive_count: archive, fans: follower, following,
      });
    });
  }

  // 作者作品列表（按发布时间倒序）。cursor 为页码 pn，count 为每页 ps。
  posts(mid, cursor = 0, count = 30) {
    return this.enqueue(async () => {
      const m = String(mid || '').trim();
      const pn = Math.max(1, Math.floor(Number(cursor) || 0) + 1);
      const ps = Math.min(50, Math.max(1, Number(count) || 30));
      const data = await this.http('/x/space/wbi/arc/search', { mid: m, pn, ps, order: 'pubdate' }, { signed: true });
      const list = (data && data.list && data.list.vlist) || [];
      const total = (data && data.page && data.page.count) || 0;
      const items = list.map(normalizeSpaceItem);
      return { items, hasMore: pn * ps < total, cursor: pn };
    });
  }

  // 兼容原通道兜底方法：空间列表已走 WBI，无第二套无签名通道，直接复用 posts
  postsRaw(mid, cursor = 0, count = 30) { return this.posts(mid, cursor, count); }

  // 稿件详情：view 免签名
  detail(id) {
    return this.enqueue(async () => {
      const raw = String(id || '').trim();
      const q = {};
      if (/^BV[0-9A-Za-z]+$/.test(raw)) q.bvid = raw;
      else if (/^av\d+$/i.test(raw)) q.aid = raw.replace(/^av/i, '');
      else if (/^\d+$/.test(raw)) q.aid = raw;
      else return null;
      const data = await this.http('/x/web-interface/view', q).catch(() => null);
      return data ? normalizeVideo(data) : null;
    });
  }

  // 由稿件反查 UP 主 MID
  secFromVideo(id) {
    return this.detail(id).then((d) => (d && d.secUid) || '').catch(() => '');
  }

  // 评论列表：type=1 稿件，oid=aid
  commentList(aid, cursor = 0, count = 20) {
    return this.enqueue(async () => {
      const oid = /^\d+$/.test(String(aid)) ? aid : await this._aidOf(aid);
      if (!oid) return { items: [], total: 0, hasMore: false };
      const pn = Math.max(1, Math.floor(Number(cursor) || 0) + 1);
      const data = await this.http('/x/v2/reply', { type: 1, oid, pn, ps: count }).catch(() => null);
      const replies = (data && data.replies) || [];
      return {
        items: replies.map((r) => ({
          id: r.rpid_str || String(r.rpid), text: (r.content && r.content.message) || '',
          likes: r.like || 0, replies: r.rcount || 0,
          user: (r.member && r.member.uname) || '',
          avatar: (r.member && r.member.avatar) || '',
          at: r.ctime ? r.ctime * 1000 : 0,
        })),
        total: (data && data.page && data.page.count) || replies.length,
        hasMore: !!(data && data.page && data.page.has_more), cursor: pn,
      };
    });
  }

  // 相关推荐
  related(bvid, count = 20) {
    return this.enqueue(async () => {
      const data = await this.http('/x/web-interface/related', { bvid }).catch(() => null);
      const items = (data || []).slice(0, count).map(normalizeVideo);
      return { items, hasMore: false };
    });
  }

  // 热门（综合热门榜），对标原热搜入口
  hotSearch() {
    return this.enqueue(async () => {
      const data = await this.http('/x/web-interface/popular', { ps: 30, pn: 1 }).catch(() => null);
      const list = (data && data.list) || [];
      return list.slice(0, 30).map((v) => ({ word: v.title || '', hot: (v.stat && v.stat.view) || 0, bvid: v.bvid }));
    });
  }

  // 稿件搜索（WBI）
  search(keyword, offset = 0, count = 10) {
    return this.enqueue(async () => {
      const pn = Math.max(1, Math.floor(Number(offset) / 20) + 1);
      const data = await this.http('/x/web-interface/wbi/search/type', {
        search_type: 'video', keyword, keyword, page: pn, page_size: Math.min(20, count),
      }, { signed: true }).catch(() => null);
      if (!data) return { needVerify: true, items: [], hasMore: false };
      const items = (data.result || []).map(normalizeSearchItem);
      return { items, hasMore: items.length >= count, cursor: pn };
    });
  }

  // 用户搜索（WBI），供作者候选人工确认
  searchUsers(keyword) {
    return this.enqueue(async () => {
      const data = await this.http('/x/web-interface/wbi/search/type', {
        search_type: 'upuser', keyword, page: 1, page_size: 12,
      }, { signed: true }).catch(() => null);
      const rows = (data && data.result) || [];
      return rows.slice(0, 8).map((u) => ({
        secUid: String(u.mid || ''), uid: String(u.mid || ''),
        nickname: u.uname || '', avatar: u.avatar || '',
        followerCount: u.fans || 0, workCount: u.videos || 0,
      }));
    });
  }

  // 播放流（DASH，音视频分离）。返回最高清晰度的视频/音频候选。
  playUrl(bvid, cid, qn = 127) {
    return this.enqueue(async () => {
      const data = await this.http('/x/player/wbi/playurl', {
        bvid, cid, qn, fnval: 4048, fnver: 0, fourk: 1, otype: 'json',
      }, { signed: true });
      if (!data) return null;
      const dash = data.dash;
      if (!dash) {
        // 旧 FLV/mp4 直链兜底（fnval=1）
        const durl = (data.durl || []).map((x) => ({ url: x.url, bandwidth: x.size || 0, width: 0, height: 0, codecs: '' }));
        return { videos: durl, audios: [], quality: data.quality, format: data.format };
      }
      const pick = (arr) => (arr || []).map((x) => ({
        id: x.id || 0,
        url: x.baseUrl || x.base_url,
        backupUrl: (x.backupUrl || x.backup_url || [])[0] || '',
        backupUrls: (x.backupUrl || x.backup_url || []).filter(Boolean),
        bandwidth: x.bandwidth || 0, width: x.width || 0, height: x.height || 0,
        codecs: x.codecs || '', mimeType: x.mimeType || x.mime_type,
      })).sort((a, b) => b.bandwidth - a.bandwidth);
      return { videos: pick(dash.video), audios: pick(dash.audio), quality: data.quality, format: 'dash', duration: dash.duration };
    });
  }

  async self() {
    const data = await this.http('/x/web-interface/nav').catch(() => null);
    if (!data || !data.isLogin) return null;
    const rel = await this.http('/x/relation/stat', { vmid: data.mid }).catch(() => null);
    return normalizeUser({
      mid: data.mid, name: data.uname, sign: '', face: data.face,
      archive_count: 0, fans: Number((rel && rel.follower) || data.fans || 0),
      following: Number((rel && rel.following) || 0),
    });
  }

  _self() { return this.self(); }

  // 关注列表（B站接口 /x/relation/followings）
  async following(offset = 0, count = 20) {
    const me = await this.self().catch(() => null);
    if (!me) return { items: [], hasMore: false, total: 0, needLogin: true };
    const data = await this.http('/x/relation/followings', { vmid: me.uid, pn: Math.floor(offset / count) + 1, ps: count }).catch(() => null);
    const items = ((data && data.list) || []).map(normalizeUser);
    return { items, hasMore: !!(data && data.has_more), total: (data && data.total) || 0 };
  }
  follower() { return this.following().then((r) => ({ items: r.items, hasMore: r.hasMore, total: r.total })); }
  async _relationOf(mid, kind, offset = 0, count = 20) {
    const pn = Math.floor(offset / count) + 1;
    const path = kind === 'fans' ? '/x/relation/followers' : '/x/relation/followings';
    const data = await this.http(path, { vmid: mid, pn, ps: count }).catch(() => null);
    if (!data) return { items: [], hasMore: false, total: 0, error: '接口无返回（关注/粉丝通常需要登录）' };
    return { items: (data.list || []).map(normalizeUser), hasMore: !!data.has_more, total: data.total || 0 };
  }
  followingsOf(mid, o, c) { return this._relationOf(mid, 'following', o, c); }
  followersOf(mid, o, c) { return this._relationOf(mid, 'fans', o, c); }

  async _aidOf(bvid) {
    const d = await this.detail(bvid).catch(() => null);
    return d ? d.aid || '' : '';
  }

  // 登录：扫码窗加载 bilibili.com，轮询 SESSDATA / DedeUserID
  login() {
    return this.idle().then(async () => {
      this.paused = true;
      try { return await this._login(); } finally { this.paused = false; }
    });
  }

  async _login() {
    const snap = await this.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
    await this.ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb'] }).catch(() => { });
    const win = new BrowserWindow({
      width: 560, height: 760, title: '扫码登录哔哩哔哩', autoHideMenuBar: true,
      webPreferences: { partition: 'persist:bili', contextIsolation: true, nodeIntegration: false },
    });
    this.win = win;
    win.setMenuBarVisibility(false);
    win.center();
    win.setAlwaysOnTop(true);
    win.once('ready-to-show', () => { win.focus(); win.moveTop(); });
    // 登录页自带的扫码卡片居中显示；隐藏可能出现的横向/纵向滚动条
    win.webContents.on('did-finish-load', () => {
      win.webContents.insertCSS('html,body{overflow:hidden!important} ::-webkit-scrollbar{display:none!important}').catch(() => { });
    });
    let closed = false;
    win.on('closed', () => { closed = true; this.win = null; });
    await Promise.race([
      win.loadURL('https://passport.bilibili.com/login', { userAgent: UA }).catch(() => { }),
      new Promise((r) => setTimeout(r, 20000)),
    ]);
    const t0 = Date.now();
    const r = await new Promise((resolve) => {
      const timer = setInterval(async () => {
        if (closed) return resolve({ loggedIn: false, cancelled: true });
        const ck = await this.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
        const authed = ck.some((c) => c.name === 'SESSDATA' || c.name === 'DedeUserID');
        if (authed) return resolve({ loggedIn: true, cookies: ck.length, waited: Date.now() - t0 });
        if (Date.now() - t0 > 300000) resolve({ loggedIn: false, timeout: true });
      }, 1500);
    });
    if (!win.isDestroyed()) win.close();
    this.win = null;
    if (r.loggedIn) {
      const user = await this.self().catch(() => null);
      return { ...r, user };
    }
    if (snap.length) await this.restoreCookies(snap).catch(() => { });
    return r;
  }

  async restoreCookies(list) {
    for (const c of list) {
      const host = String(c.domain || '.bilibili.com').replace(/^\./, '');
      await this.ses.cookies.set({
        url: 'https://' + host + (c.path || '/'), name: c.name, value: c.value,
        domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'unspecified', expirationDate: c.expirationDate || undefined,
      }).catch(() => { });
    }
  }

  logout() {
    return this.idle().then(async () => {
      this.paused = true;
      try {
        await this.ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb'] }).catch(() => { });
        return true;
      } finally { this.paused = false; }
    });
  }

  // 兼容原通道的空操作占位：B 站直连无需隐藏窗口导航
  home() { return this.idle(); }
  resetSession() { return this.idle(); }
  secByName() { return Promise.resolve(null); }

  // 接口自检
  async probe() {
    const out = [];
    const push = (key, label, ok, note, needsLogin = false) => out.push({ key, label, ok, note, needsLogin });
    const st = await this.loginState().catch(() => ({ loggedIn: false }));
    try {
      const nav = await this.self().catch(() => null);
      push('self', '我的资料 nav', !!nav, nav ? nav.nickname : '未登录', true);
    } catch (e) { push('self', '我的资料 nav', false, e.message, true); }
    try {
      const h = await this.hotSearch();
      push('hot', '综合热门 popular', !!h, h ? `${h.length} 条` : '无数据');
    } catch (e) { push('hot', '综合热门 popular', false, e.message); }
    push('login', '登录态', st.loggedIn, st.loggedIn ? '已登录' : '未登录（匿名最高 480P）', true);
    return out;
  }

  destroy() { }
}

// ---------- 字段归一化 ----------

function httpsUrl(u) { return String(u || '').replace(/^http:\/\//, 'https://'); }

function normalizeUser(c) {
  const mid = String(c.mid || c.uid || '');
  return {
    secUid: mid, uid: mid, nickname: c.name || '', signature: c.sign || '',
    avatar: httpsUrl(c.face), workCount: Number(c.archive_count || 0),
    likeCount: 0, followerCount: Number(c.fans || c.follower || 0),
    followingCount: Number(c.following || 0), douyinId: mid,
  };
}

// 空间列表条目
function normalizeSpaceItem(v) {
  return {
    awemeId: v.bvid, aid: v.aid, cid: 0,
    desc: v.title || v.description || '', title: v.title || v.description || '',
    createTime: (v.pubdate || v.created || 0) * 1000,
    durationMs: parseBiliDuration(v.length || v.duration) * 1000,
    width: 0, height: 0,
    coverUrl: httpsUrl(v.pic), dynamicCoverUrl: '',
    likes: 0, comments: Number(v.comment || 0), collects: 0, shares: 0,
    plays: Number(v.play || 0), danmaku: Number(v.video_review || 0),
    secUid: String(v.mid || ''), nickname: v.author || '', avatar: '',
    mixId: '', mixTitle: '', musicUrl: '', musicTitle: '', musicAuthor: '', musicDurationMs: 0,
    imageCount: 0, videoUrls: [], videoUrl: '', imageUrls: [], isTop: 0,
  };
}

// 详情/相关/搜索稿件条目
function normalizeVideo(v) {
  const st = v.stat || {};
  const owner = v.owner || {};
  const dim = v.dimension || {};
  return {
    awemeId: v.bvid, aid: v.aid, cid: v.cid || (v.pages && v.pages[0] && v.pages[0].cid) || 0,
    desc: v.title || v.desc || '', title: v.title || v.desc || '',
    createTime: v.pubdate ? v.pubdate * 1000 : (v.created ? v.created * 1000 : 0),
    durationMs: (v.duration || 0) * 1000,
    width: Number(dim.width || 0), height: Number(dim.height || 0),
    coverUrl: httpsUrl(v.pic), dynamicCoverUrl: '',
    likes: Number(st.like || 0), comments: Number(st.reply || 0),
    collects: Number(st.favorite || 0), shares: Number(st.share || 0),
    plays: Number(st.view || 0), danmaku: Number(st.danmaku || 0),
    secUid: String(owner.mid || v.mid || ''), nickname: owner.name || v.author || '',
    avatar: httpsUrl(owner.face || v.avatar),
    mixId: '', mixTitle: '', musicUrl: '', musicTitle: '', musicAuthor: '', musicDurationMs: 0,
    imageCount: 0, videoUrls: [], videoUrl: '', imageUrls: [], isTop: 0,
    pages: v.pages || [],
  };
}

// 搜索结果条目（字段名与详情不同）
function normalizeSearchItem(v) {
  return {
    awemeId: v.bvid, aid: v.aid, cid: 0,
    desc: v.title || v.description || '', title: v.title || v.description || '',
    createTime: (v.pubdate || v.created || 0) * 1000,
    durationMs: parseBiliDuration(v.length || v.duration) * 1000,
    width: 0, height: 0, coverUrl: httpsUrl(v.pic),
    likes: Number(v.like || 0), comments: Number(v.review || 0), collects: 0, shares: 0,
    plays: Number(v.play || 0), danmaku: Number(v.video_review || 0),
    secUid: String(v.mid || ''), nickname: v.author || '', avatar: '',
    mixId: '', mixTitle: '', musicUrl: '', imageCount: 0,
    videoUrls: [], videoUrl: '', imageUrls: [], isTop: 0,
  };
}

// "MM:SS" / "HH:MM:SS" → 秒
function parseBiliDuration(s) {
  if (typeof s === 'number') return s;
  const parts = String(s || '').split(':').map(Number);
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

// 置顶判定（与平台无关的通用字段兼容）
function isTopOf(a) {
  if (!a) return 0;
  const vals = [a.is_top, a.is_top_aweme, a.isTop, a.top, a.is_stick, a.isStick];
  for (const v of vals) if (v === true || v === 1 || v === '1' || v === 'true') return 1;
  const lab = a.label_text || a.video_label || a.top_label || '';
  if (typeof lab === 'string' && /置顶/.test(lab)) return 1;
  return 0;
}

module.exports = { Bilibili, UA, isMid, normalizeUser, normalizeVideo, isTopOf };
module.exports.default = new Bilibili();
