'use strict';

// 哔哩哔哩 Web 数据通道：Node 侧 electron.net.fetch 直连 + WBI 签名，
// 登录态复用 persist:bili 分区 cookie（SESSDATA / DedeUserID）。
// 主进程与本地库按同一数据结构调用。
const { session, BrowserWindow } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortableSleep = async (ms, shouldStop) => {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < end) {
    if (shouldStop && shouldStop()) throw abortError();
    await sleep(Math.min(250, Math.max(1, end - Date.now())));
  }
  if (shouldStop && shouldStop()) throw abortError();
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const abortError = () => { const e = new Error('已手动停止下载'); e.aborted = true; return e; };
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

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');

// Node https 走 HTTP/HTTPS 代理（CONNECT 隧道）
class ProxyHttpsAgent extends https.Agent {
  constructor(proxy) { super({ keepAlive: false }); this.proxy = proxy; }
  createConnection(options, cb) {
    let p;
    try { p = new URL(this.proxy); } catch { return cb(new Error('代理地址格式不正确')); }
    if (!/^https?:$/.test(p.protocol)) return cb(new Error('目前仅支持 http:// 或 https:// 代理'));
    const host = options.host || options.hostname;
    const port = Number(options.port) || 443;
    const headers = { Host: host + ':' + port };
    if (p.username || p.password) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(p.username || '') + ':' + decodeURIComponent(p.password || '')).toString('base64');
    const req = http.request({ host: p.hostname, port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80), method: 'CONNECT', path: host + ':' + port, headers });
    req.setTimeout(20000, () => req.destroy(new Error('代理连接超时')));
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); return cb(new Error('代理 CONNECT 失败 HTTP ' + res.statusCode)); }
      const servername = options.servername || String(host).split(':')[0];
      const tlsSock = tls.connect({ socket, servername });
      tlsSock.once('secureConnect', () => cb(null, tlsSock));
      tlsSock.once('error', (e) => cb(e));
    });
    req.once('error', (e) => cb(e));
    req.end();
  }
}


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
    this.speedLimitKB = 0; // 0 = 不限速
    this.proxy = '';
    this.playApi = 'web';
    this.playExtra = '';
  }

  setNetOptions(o = {}) {
    if (o.speedLimitKB !== undefined) this.speedLimitKB = Math.max(0, Math.min(1024 * 200, Number(o.speedLimitKB) || 0));
    if (o.proxy !== undefined) this.proxy = String(o.proxy || '').trim();
    if (o.playApi !== undefined) this.playApi = ['web', 'tv', 'app', 'intl'].includes(String(o.playApi)) ? String(o.playApi) : 'web';
    if (o.playExtra !== undefined) this.playExtra = String(o.playExtra || '').trim().slice(0, 300);
    if (o.ua !== undefined) this.userAgent = String(o.ua || '').replace(/[\r\n]/g, '').trim().slice(0, 200);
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
    // B站风控冷却通常要几分钟：退避上限放到 8 分钟，别 2 分钟就再去撞
    this.riskBackoff = Math.min(480000, Math.max(6000, (this.riskBackoff || 2000) * 2));
    this.cooldownUntil = Date.now() + this.riskBackoff;
  }

  // 距离风控冷却结束还有多久（毫秒），采集线程据此等待而不是硬撞
  riskLeft() { return Math.max(0, (this.cooldownUntil || 0) - Date.now()); }

  // 备用 CDN：B站 upos 主机可互换（同 path/query 直接换 host 即可取流，BBDown/yutto 的 upos 镜像思路）
  // 已实测可用的镜像站排在前面；bda / akam 等部分线路只对部分稿件有效，放后面兜底
  static UPOS_HOSTS = ['upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com', 'upos-sz-mirror08h.bilivideo.com', 'upos-sz-mirror08c.bilivideo.com', 'upos-sz-mirrorhw.bilivideo.com', 'upos-sz-mirrorcosov.bilivideo.com', 'upos-hz-mirrorakam.akamaized.net'];
  withMirrors(urls = [], limit = 12) {
    const out = [];
    const seen = new Set();
    const add = (u) => { const s = String(u || '').trim(); if (!s || seen.has(s)) return; seen.add(s); out.push(s); };
    for (const u of urls) add(u);
    for (const u of urls) {
      let parsed;
      try { parsed = new URL(String(u).replace(/^http:\/\//, 'https://')); } catch { continue; }
      if (!/\.bilivideo\.com$|\.akamaized\.net$|\.bilivideo\.cn$/.test(parsed.hostname)) continue;
      for (const host of Bilibili.UPOS_HOSTS) {
        if (out.length >= limit) break;
        const next = new URL(parsed.href); next.hostname = host; add(next.href);
      }
      if (out.length >= limit) break;
    }
    // 备用协议：https 握手/丢包异常时，同地址 http 往往还能通（BBDown 的 --force-http）
    if (!this.proxy) {
      for (const u of out.slice(0, 4)) {
        if (u.startsWith('https://') && out.length < limit + 2) add('http://' + u.slice(8));
      }
    }
    return out.slice(0, limit + 2);
  }

  // 同时下载的文件数（视频/音频各算一个），用于把总连接数控制在 B 站不翻脸的范围
  beginFile() { this.activeFiles = (this.activeFiles || 0) + 1; }
  endFile() { this.activeFiles = Math.max(0, (this.activeFiles || 0) - 1); }
  effThreads(threads) {
    const want = Math.max(1, Math.min(8, Number(threads) || 1));
    const active = Math.max(1, Number(this.activeFiles) || 1);
    // 总连接预算 24：单/双文件时可放宽到最多 8 连接（用户设定值的 2 倍封顶）；并发文件多时按预算摊薄
    const budget = this.maxConns || (this.maxConns = 24);
    return Math.max(1, Math.min(Math.min(8, want * 2), Math.floor(budget / active)));
  }
  // 全局连接上限（24）：按当前同时下载的文件数做「公平配额」（每文件至少能分到 floor(24/活动文件数) 条），
// 避免先启动的文件占满连接把后来的文件饿死；释放时唤醒全部等待者重新按配额竞争
  async acquireConn(key = '', shouldStop = null) {
    const max = this.maxConns || (this.maxConns = 24);
    this.connByKey = this.connByKey || new Map();
    this.connWaiters = this.connWaiters || [];
    for (;;) {
      if (shouldStop && shouldStop()) throw abortError();
      const active = Math.max(1, Number(this.activeFiles) || 1);
      const fair = Math.max(1, Math.floor(max / active));
      const mine = this.connByKey.get(key) || 0;
      if ((this.connActive || 0) < max && mine < fair) {
        this.connActive = (this.connActive || 0) + 1;
        this.connByKey.set(key, mine + 1);
        return;
      }
      // 最多等 250ms 就重新检查停止/暂停，避免暂停或停止时卡在连接配额等待里
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
        const t = setTimeout(fin, 250);
        this.connWaiters.push(fin);
      });
    }
  }
  releaseConn(key = '') {
    const mine = (this.connByKey && this.connByKey.get(key)) || 0;
    if (mine > 0) {
      if (mine <= 1) this.connByKey.delete(key); else this.connByKey.set(key, mine - 1);
      this.connActive = Math.max(0, (this.connActive || 0) - 1);
    }
    if (!this.connActive && this.connByKey) this.connByKey.clear();
    const waiters = this.connWaiters || [];
    this.connWaiters = [];
    for (const w of waiters) { try { w(); } catch { } }
  }

  // 镜像站主机健康状态：某个镜像返回 403/404/410/412/429 就拉黑 10 分钟，后续分片不再反复撞它
  markBadHost(u) {
    try { const h = new URL(String(u)).host; (this.badHosts || (this.badHosts = new Map())).set(h, Date.now() + 10 * 60 * 1000); } catch { }
  }
  isBadHost(u) {
    try { const h = new URL(String(u)).host; return (((this.badHosts && this.badHosts.get(h)) || 0) > Date.now()); } catch { return false; }
  }
  // 慢节点/卡死节点临时降权：只跳过几分钟，别因为一次抖动永久拉黑好镜像
  markSlowHost(u, ttl = 180000) {
    try { const h = new URL(String(u)).host; (this.slowHosts || (this.slowHosts = new Map())).set(h, Date.now() + ttl); } catch { }
  }
  isSlowHost(u) {
    try { const h = new URL(String(u)).host; return (((this.slowHosts && this.slowHosts.get(h)) || 0) > Date.now()); } catch { return false; }
  }

  // CDN 连续失败（412/429/5xx）：累计到阈值就全局停一会儿，别继续往限流墙上撞。
  // 注意：CDN 单节点 412/429 不能触发 B 站接口那套指数风控退避（会涨到 8 分钟把全部下载卡死），
  // 这里只短暂全局冷却，出问题的节点由 markBadHost 单独拉黑。
  noteCdnFail(status) {
    this.cdnFail = (this.cdnFail || 0) + 1;
    if (this.cdnFail >= 8) {
      this.cdnFail = 0;
      this.cooldownUntil = Math.max(this.cooldownUntil || 0, Date.now() + 15000);
    }
  }
  noteCdnOk() { this.cdnFail = 0; }

  // 实时网络吞吐采样（最近 N 秒实际收到的字节），用于动态调整同时下载的文件数
  trackReq(req) {
    if (!this.activeReqs) this.activeReqs = new Set();
    this.activeReqs.add(req);
    const del = () => { try { this.activeReqs.delete(req); } catch { } };
    req.once('close', del); req.once('error', del);
  }
  // 强制踢掉当前所有传输连接（休眠唤醒/窗口恢复/长时间零字节看门狗用），让各层重试逻辑立刻换线续传
  kickActive(reason = 'stall') {
    let n = 0;
    for (const req of (this.activeReqs || [])) {
      try {
        const e = new Error('连接长时间无数据，已自动重连（' + reason + '）');
        e.stalled = true;
        req.destroy(e);
        n++;
      } catch { }
    }
    if (n) { this.lastKickAt = Date.now(); this.lastKickReason = reason; }
    return n;
  }
  netMark(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return;
    const now = Date.now();
    this.netWindow = this.netWindow || [];
    this.netWindow.push([now, n]);
    this.lastNetAt = now;
    if (this.netWindow.length > 4000) this.netWindow.splice(0, this.netWindow.length - 4000);
  }
  netRate(ms = 3000) {
    const now = Date.now();
    const cut = now - ms;
    const w = (this.netWindow || []).filter((x) => x[0] >= cut);
    this.netWindow = w;
    let sum = 0;
    for (const x of w) sum += x[1];
    return sum * 1000 / ms;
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
      if (body && headers['Content-Type'] && headers['Content-Length'] === undefined) headers['Content-Length'] = Buffer.byteLength(String(body));
      const ro = { method, headers };
      if (u.protocol === 'https:' && this.proxy) ro.agent = new ProxyHttpsAgent(this.proxy);
      const req = mod.request(u, ro, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const b = Buffer.concat(chunks); resolve({ status: res.statusCode || 0, headers: res.headers, text: b.toString('utf8'), buf: b }); });
      });
      req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // 单条 CDN 下载：支持断点续传（Range + .part）、限速、分区 Cookie/Referer，跟随 302
  async _downloadOnce(url, dest, timeoutMs = 300000, referer = REFERER, redirects = 0, onProgress = null, shouldStop = null) {
    if (shouldStop && shouldStop()) throw abortError();
    let u;
    try { u = new URL(String(url)); } catch (e) { throw new Error('下载地址无效'); }
    const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
    const cookie = await this.cookieHeader(u.href).catch(() => '');
    const pathMod = require('node:path');
    try { fs.mkdirSync(pathMod.dirname(dest), { recursive: true }); } catch { }
    const tmp = dest + '.part';
    let resumeAt = 0;
    try { if (fs.existsSync(tmp)) resumeAt = fs.statSync(tmp).size || 0; } catch { resumeAt = 0; }
    return await new Promise((resolve, reject) => {
      const headers = {
        'User-Agent': this.userAgent || UA, Referer: referer, Origin: 'https://www.bilibili.com',
        Accept: '*/*', 'Accept-Encoding': 'identity',
      };
      if (cookie) headers.Cookie = cookie;
      // 始终带 Range：部分 B 站 CDN 节点对「无 Range 的整文件请求」会一直不返回数据（卡到超时），
      // 带 bytes=0- 走 206 分块响应才稳定
      headers.Range = 'bytes=' + resumeAt + '-';
      const ro = { method: 'GET', headers };
      if (u.protocol === 'https:' && this.proxy) ro.agent = new ProxyHttpsAgent(this.proxy);
      // CDN 偶发「连上了但迟迟不返回响应头」：20 秒没响应就断开换线路，别干等满 5 分钟
      let respTimer = null;
      const req = mod.request(u, ro, (res) => {
        if (respTimer) { clearTimeout(respTimer); respTimer = null; }
        const st = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(st) && res.headers.location && redirects < 4) {
          res.resume();
          const next = new URL(res.headers.location, u).href;
          this._downloadOnce(next, dest, timeoutMs, referer, redirects + 1, onProgress, shouldStop).then(resolve, reject);
          return;
        }
        if (st === 416 && resumeAt > 0) {
          res.resume();
          // .part 已经和远端一样长（上次完成但没来得及改名）：直接收尾，别死循环 416
          const cr = String(res.headers['content-range'] || '').match(/\/(\d+)/);
          const full = cr ? Number(cr[1]) || 0 : 0;
          if (full > 0 && resumeAt === full) {
            try { fs.rmSync(dest, { force: true }); fs.renameSync(tmp, dest); this.noteCdnOk(); return resolve(resumeAt); }
            catch (e) { return reject(e); }
          }
          try { fs.rmSync(tmp, { force: true }); } catch { }
          const e = new Error('断点分片已失效，已从 0 重下');
          e.retryFromZero = true;
          return reject(e);
        }
        if (st !== 200 && st !== 206) {
          res.resume();
          if ([403, 404, 410, 412, 429].includes(st)) this.markBadHost(u.href);
          if ([412, 429].includes(st) || st >= 500) this.noteCdnFail(st);
          const e = new Error(`CDN HTTP ${st}`);
          e.biliCode = st; e.biliBlocked = [403, 412, 429].includes(st);
          return reject(e);
        }
        // 206 必须核对返回的分片起点：CDN/镜像忽略或篡改 Range 时直接丢弃，否则会把错位数据拼进文件
        if (st === 206 && resumeAt > 0) {
          const m = String(res.headers['content-range'] || '').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
          if (!m || Number(m[1]) !== resumeAt) {
            res.resume();
            try { fs.rmSync(tmp, { force: true }); } catch { }
            const e = new Error('CDN 返回的分片起点不一致，已从 0 重下');
            e.retryFromZero = true;
            return reject(e);
          }
        }
        // 服务器忽略 Range 返回 200：从 0 重下，截断已有分片
        let offset = st === 206 && resumeAt > 0 ? resumeAt : 0;
        const cl = Number(res.headers['content-length'] || 0);
        let total = cl > 0 ? offset + cl : 0;
        if (st === 206) {
          const cr = String(res.headers['content-range'] || '').match(/\/(\d+)/);
          if (cr && Number(cr[1]) > 0) total = Number(cr[1]);
        }
        const ws = fs.createWriteStream(tmp, { flags: offset > 0 ? 'a' : 'w' });
        let size = offset;
        let chunkBytes = 0, windowAt = Date.now();
        let lastDataAt = Date.now();
        const startedAt = Date.now();
        let slowBytesAt = 0, slowTicks = 0;
        let abortReason = null;
        const limit = this.speedLimitKB;
        // 卡死看门狗：12 秒一个字节都没到就断开换线路，别让用户对着 0% 干等 5 分钟
        let lastTickAt = Date.now();
        const stall = setInterval(() => {
          const now = Date.now();
          const dt = now - lastTickAt; lastTickAt = now;
          // 只有真正休眠/长时间冻住（>25s 跳变）才重置基线；普通后台计时器被拖慢到 8~20s 时仍要能判出卡死，
          // 否则每次 tick 都被当成“刚休眠过”重置，连接挂一整夜也不会重连
          if (dt > 25000) { lastDataAt = now; slowBytesAt = size; slowTicks = 0; return; }
          if (now - lastDataAt > 12000) {
            clearInterval(stall);
            const e = new Error('连接长时间无数据（已自动换线路重试）');
            e.stalled = true;
            abortReason = e;
            res.destroy(e);
            return;
          }
          // 单流顺序下载也有「涓流」看门狗：连续 3 个 5 秒窗口都 < 12KB（或低于用户限速预期）视为节点被限速/挂死，换线路
          if (now - startedAt > 15000) {
            const minWin = limit > 0 ? Math.min(12 * 1024, Math.max(1024, limit * 1024 * 5 * 0.6)) : 12 * 1024;
            if (size - slowBytesAt < minWin) {
              slowTicks++;
              if (slowTicks >= 3) {
                clearInterval(stall);
                const e = new Error('连接速度异常过慢（已自动换线路重试）');
                e.stalled = true;
                abortReason = e;
                res.destroy(e);
                return;
              }
            } else slowTicks = 0;
            slowBytesAt = size;
          }
        }, 5000);
        res.on('close', () => clearInterval(stall));
        res.on('data', (c) => {
          if (shouldStop && shouldStop()) { abortReason = abortError(); res.destroy(abortReason); return; }
          lastDataAt = Date.now();
          size += c.length; chunkBytes += c.length; this.netMark(c.length);
          if (onProgress) { try { onProgress(size, total || size); } catch { } }
          if (limit > 0) {
            const expectMs = (chunkBytes / (limit * 1024)) * 1000;
            const realMs = Date.now() - windowAt;
            if (expectMs > realMs + 50) {
              res.pause();
              setTimeout(() => { chunkBytes = 0; windowAt = Date.now(); res.resume(); }, Math.min(1500, expectMs - realMs));
            } else if (realMs > 1000) { chunkBytes = 0; windowAt = Date.now(); }
          }
        });
        pipeline(res, ws).then(() => {
          if (abortReason) return reject(abortReason);
          if (!size) { try { fs.rmSync(tmp, { force: true }); } catch { } return reject(new Error('下载内容为空')); }
          if (total > 0 && size < total) return reject(new Error('下载不完整，已保留分片可续传'));
          try { fs.rmSync(dest, { force: true }); fs.renameSync(tmp, dest); } catch (e) { return reject(e); }
          this.noteCdnOk();
          resolve(size);
        }).catch((err) => {
          // 保留 .part 供下次续传；优先把看门狗/停止的真实原因往外抛
          reject(abortReason || err);
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('CDN 下载超时')));
      this.trackReq(req);
      req.on('error', (e) => {
        if (respTimer) { clearTimeout(respTimer); respTimer = null; }
        reject(e);
      });
      respTimer = setTimeout(() => { try { req.destroy(new Error('连接超时（10 秒无响应，已换线路）')); } catch { } }, 10000);
      req.end();
    });
  }

  // 单段 Range 请求（自动跟随 302 / 走代理）
  _rangeOpen(url, start, end, timeoutMs, redirects = 0, shouldStop = null) {
    return new Promise(async (resolve, reject) => {
      if (shouldStop && shouldStop()) return reject(abortError());
      let u;
      try { u = new URL(String(url)); } catch (e) { return reject(new Error('下载地址无效')); }
      const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
      const cookie = await this.cookieHeader(u.href).catch(() => '');
      const headers = { 'User-Agent': this.userAgent || UA, Referer: REFERER, Origin: 'https://www.bilibili.com', Accept: '*/*', 'Accept-Encoding': 'identity', Range: 'bytes=' + start + '-' + end };
      if (cookie) headers.Cookie = cookie;
      const ro = { method: 'GET', headers };
      if (u.protocol === 'https:' && this.proxy) ro.agent = new ProxyHttpsAgent(this.proxy);
      let respTimer = null;
      let stopIv = null;
      const clearStopIv = () => { if (stopIv) { clearInterval(stopIv); stopIv = null; } };
      const req = mod.request(u, ro, (res) => {
        clearStopIv();
        if (respTimer) { clearTimeout(respTimer); respTimer = null; }
        const st = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(st) && res.headers.location && redirects < 4) {
          res.resume();
          const next = new URL(res.headers.location, u).href;
          this._rangeOpen(next, start, end, timeoutMs, redirects + 1, shouldStop).then(resolve, reject);
          return;
        }
        if (st !== 206 && !(st === 200 && start === 0 && end === 0)) { res.resume(); if ([403, 404, 410, 412, 429].includes(st)) this.markBadHost(u.href); if ([412, 429].includes(st) || st >= 500) this.noteCdnFail(st); return reject(Object.assign(new Error('CDN Range HTTP ' + st), { biliCode: st, biliBlocked: [403, 412, 429].includes(st) })); }
        // 分片响应必须从请求的 start 开始；起点不对的话续传会写错位
        if (st === 206 && end > start) {
          const cr = String(res.headers['content-range'] || '').match(/bytes\s+(\d+)-/i);
          if (!cr || Number(cr[1]) !== start) {
            res.resume();
            return reject(Object.assign(new Error('CDN Range 返回起点不一致'), { biliCode: 416 }));
          }
        }
        resolve({ res, u });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('CDN 下载超时')));
      this.trackReq(req);
      req.on('error', (e) => { clearStopIv(); reject(e); });
      respTimer = setTimeout(() => { try { req.destroy(new Error('连接超时（10 秒无响应，已换线路）')); } catch { } }, 10000);
      if (shouldStop) stopIv = setInterval(() => { if (shouldStop()) { clearStopIv(); try { req.destroy(abortError()); } catch { } } }, 250);
      req.end();
    });
  }

  async _probeRange(url, timeoutMs = 20000) {
    const { res } = await this._rangeOpen(url, 0, 0, timeoutMs);
    const st = res.statusCode || 0;
    const cr = String(res.headers['content-range'] || '').match(/\/(\d+)/);
    res.resume();
    if (st === 206 && cr) return Number(cr[1]) || 0;
    return 0;
  }

  async _downloadChunk(url, start, end, outFile, timeoutMs, onBytes, append = false, shouldStop = null, connKey = '') {
    if (shouldStop && shouldStop()) throw abortError();
    await this.acquireConn(connKey, shouldStop);
    try {
      if (shouldStop && shouldStop()) throw abortError();
      const { res } = await this._rangeOpen(url, start, end, timeoutMs, 0, shouldStop);
      const ws = fs.createWriteStream(outFile, { flags: append ? 'a' : 'w' });
      let got = 0;
      let lastDataAt = Date.now();
      const startedAt = Date.now();
      let tickGot = 0, slowTicks = 0;
      const limit = Number(this.speedLimitKB) || 0;
      let chunkBytes = 0, windowAt = Date.now();
      // 分片看门狗：12 秒无数据断开换线路；连续 3 个 4 秒窗口都低于 24KB/s（或用户限速预期）视为被限速节点，换线路
      let lastTickAt = Date.now();
      const stall = setInterval(() => {
        const now = Date.now();
        const dt = now - lastTickAt; lastTickAt = now;
        // 只有真正休眠/长时间冻住（>25s 跳变）才重置基线；后台计时器被拖慢时仍要能判出卡死并自动换线
        if (dt > 25000) { tickGot = got; slowTicks = 0; lastDataAt = now; return; }
        if (now - lastDataAt > 8000) {
          clearInterval(stall);
          const e = new Error('CDN 长时间无数据（已自动换线路）');
          e.stalled = true;
          res.destroy(e);
          return;
        }
        const minWin = limit > 0 ? Math.min(96 * 1024, Math.max(2048, limit * 1024 * 4 * 0.6)) : 96 * 1024;
        if (now - startedAt > 8000 && got - tickGot < minWin) {
          slowTicks++;
          if (slowTicks >= 3) {
            clearInterval(stall);
            const e = new Error('CDN 节点过慢（已自动换线路）');
            e.stalled = true;
            res.destroy(e);
          }
        } else slowTicks = 0;
        tickGot = got;
      }, 4000);
      res.on('close', () => clearInterval(stall));
      res.on('data', (c) => {
        if (shouldStop && shouldStop()) { res.destroy(abortError()); return; }
        lastDataAt = Date.now();
        got += c.length; if (onBytes) onBytes(c.length); this.netMark(c.length);
        if (limit > 0) {
          chunkBytes += c.length;
          const expectMs = (chunkBytes / (limit * 1024)) * 1000;
          const realMs = Date.now() - windowAt;
          if (expectMs > realMs + 40) {
            res.pause();
            setTimeout(() => { chunkBytes = 0; windowAt = Date.now(); try { res.resume(); } catch { } }, Math.min(1500, expectMs - realMs));
          } else if (realMs > 1000) { chunkBytes = 0; windowAt = Date.now(); }
        }
      });
      try { await pipeline(res, ws); } finally { clearInterval(stall); }
      if (shouldStop && shouldStop()) throw abortError();
      if (got !== end - start + 1) throw new Error('分片长度不完整');
    } finally { this.releaseConn(connKey); }
  }

  // 分块并发多线程下载：Range 探测支持 + 分片并发 + 任一失败自动回退顺序续传下载
  async downloadParallel(urls, dest, { threads = 4, timeoutMs = 300000, attempts = 2, minSize = 1, onProgress = null, shouldStop = null } = {}) {
    const connKey = dest;
    const aborted = () => !!(shouldStop && shouldStop());
    if (aborted()) throw abortError();
    const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map((x) => String(x).trim()))];
    if (!list.length) throw new Error('没有可用的下载地址');
    const want = Math.max(1, Math.min(8, Math.round(Number(threads) || 4)));
    if (want < 2) return this.download(list, dest, { timeoutMs, attempts, minSize, onProgress, shouldStop });
    const n = want;
    const pathMod = require('node:path');
    try { fs.mkdirSync(pathMod.dirname(dest), { recursive: true }); } catch { }
    // 优先用健康镜像（403/404 的镜像已被拉黑 10 分钟），全部拉黑才退回完整列表
    const mirrors = list.filter((u) => !this.isBadHost(u));
    const pool = mirrors.length ? mirrors : list;
    // 已有单流/回退留下的 .part 断点：优先顺序续传，别再开一套 .chunks 从 0 下
    try {
      const prePart = dest + '.part';
      if (fs.existsSync(prePart) && fs.statSync(prePart).size > 0) {
        const ordered = [...pool, ...list.filter((u) => !pool.includes(u))];
        return this.download(ordered, dest, { timeoutMs, attempts, minSize, onProgress, shouldStop });
      }
    } catch { }
    // 选支持 Range 的线路探测总大小：前 4 条并行探测，谁先返回用谁（省掉串行等慢线路的时间）
    let url = '', total = 0;
    const probeOne = async (u) => {
      const t = await this._probeRange(u, 8000);
      if (t >= 2 * 1024 * 1024) return { u, t };
      throw new Error('不支持 Range');
    };
    try {
      const r = await Promise.any(pool.map((u) => probeOne(u)));
      url = r.u; total = r.t;
    } catch { }
    if (!url || !total) {
      return this.download(list, dest, { timeoutMs, attempts, minSize, onProgress, shouldStop });
    }
    const partDir = dest + '.chunks';
    const metaFile = pathMod.join(partDir, 'meta.json');
    // 分片数按体积固定（约 8MB 一片，4~24 片），与并发线程数无关：
    // 线程数可按当前同时下载的文件数动态放宽/摊薄，暂停恢复也不会因分片布局变化而重下
    const chunkCount = Math.max(4, Math.min(24, Math.ceil(total / (8 * 1024 * 1024))));
    let canResume = false;
    try {
      if (fs.existsSync(metaFile)) {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        canResume = !!(meta && Number(meta.total) === total && Number(meta.chunks) === chunkCount);
      }
    } catch { canResume = false; }
    try {
      if (!canResume) {
        fs.rmSync(partDir, { recursive: true, force: true });
        fs.mkdirSync(partDir, { recursive: true });
        fs.writeFileSync(metaFile, JSON.stringify({ total, chunks: chunkCount }), 'utf8');
      } else fs.mkdirSync(partDir, { recursive: true });
    } catch { }
    const chunk = Math.ceil(total / chunkCount);
    const sizes = new Array(chunkCount).fill(0);
    let lastEmit = 0;
    const emit = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 150) return;
      lastEmit = now;
      const done = sizes.reduce((a, b) => a + b, 0);
      if (onProgress) { try { onProgress(done, total); } catch { } }
    };
    // 多轮：分片失败时保留已下分片，下一轮从各自断点续传；多轮仍失败才清空并回退顺序单流下载
    let chunkErr = null;
    for (let pass = 0; pass < 3; pass++) {
      if (pass > 0) {
        // 分片失败多半是 CDN 限流：短暂等一下，期间响应暂停/停止；坏节点已单独拉黑，不再全局长睡
        const wait = Math.min(30000, Math.max(0, (this.cooldownUntil || 0) - Date.now()));
        if (wait > 0) await abortableSleep(wait + 300 + Math.round(Math.random() * 500), shouldStop);
      }
      try {
        // 待下载分片队列 + 固定数量 worker 并发拉取：分片数 > 连接数，慢分片/失败分片可被换线路快速接管
        const queue = [];
        for (let i = 0; i < chunkCount; i++) {
          const start = i * chunk;
          const end = Math.min(total - 1, start + chunk - 1);
          if (end < start) continue;
          const pf = pathMod.join(partDir, 'p' + i);
          const len = end - start + 1;
          let have = 0;
          try { have = fs.existsSync(pf) ? fs.statSync(pf).size : 0; } catch { have = 0; }
          if (have > len) { have = 0; try { fs.rmSync(pf, { force: true }); } catch { } }
          if (have >= len) { sizes[i] = len; continue; }
          sizes[i] = have;
          queue.push({ i, start, end, pf, len, have });
        }
        emit(true);
        if (queue.length) {
          let qi = 0;
          const runChunk = async (job) => {
            const { i, start, end, pf, len } = job;
            let have = job.have;
            let lastErr = null;
            let lastUrl = '';
            for (let a = 0; a < 3; a++) {
              try {
                if (aborted()) throw abortError();
                if (have < len) {
                  // 分片分散到不同线路：第 i 个分片首选 list[i]，重试/下一轮依次轮换
                  // （主地址、backupUrl、镜像站、http 协议都在 list 里，单节点限流不影响整条下载）
                  // 运行中被拉黑/判定过慢的镜像及时剔除，别继续把后续分片往坏节点上送
                  const alive = pool.filter((u) => !this.isBadHost(u));
                  const fast = alive.filter((u) => !this.isSlowHost(u));
                  const usePool = fast.length ? fast : (alive.length ? alive : pool);
                  const alt = usePool[(i + a + pass) % usePool.length] || url;
                  lastUrl = alt;
                  await this._downloadChunk(alt, start + have, end, pf, timeoutMs, (bytes) => { sizes[i] += bytes; emit(); }, have > 0, shouldStop, connKey);
                }
                let now = 0; try { now = fs.statSync(pf).size; } catch { now = 0; }
                if (now !== len) throw new Error('分片长度不完整');
                sizes[i] = len; emit();
                return;
              } catch (e) {
                lastErr = e;
                if ((e && e.aborted) || aborted()) throw abortError();
                if (e && e.stalled && lastUrl) this.markSlowHost(lastUrl, 120000);
                try {
                  const rawHave = fs.existsSync(pf) ? fs.statSync(pf).size : 0;
                  // 严格校验分片实际字节数：超过目标长度说明节点返回了多余数据或串写，必须丢弃重下；
                  // 不能把 min(len, size) 当作已完成（旧逻辑会把超长/损坏分片误判成功）
                  if (rawHave > len) { try { fs.rmSync(pf, { force: true }); } catch { } have = 0; }
                  else have = rawHave;
                } catch { have = 0; }
                sizes[i] = have;
                if (have === len) return;
                await abortableSleep(400 + a * 700, shouldStop);
              }
            }
            throw lastErr || new Error('分片下载失败');
          };
          const worker = async () => {
            for (;;) {
              const job = queue[qi++];
              if (!job) return;
              await runChunk(job);
            }
          };
          // 等所有 worker 真正收尾（暂停/失败时也要等写入流关闭），否则立即继续可能并发写同一个分片文件
          const settled = await Promise.allSettled(Array.from({ length: Math.min(n, queue.length) }, () => worker()));
          const bad = settled.find((s) => s.status === 'rejected');
          if (bad) throw bad.reason;
        }
        emit(true);
        chunkErr = null;
        break;
      } catch (e) {
        if ((e && e.aborted) || aborted()) throw abortError();
        chunkErr = e;
        // 分片原样保留，下一轮从断点续传；短暂等待给 CDN 限流恢复（可被暂停/停止打断）
        if (pass < 2) await abortableSleep(1200 * (pass + 1), shouldStop);
      }
    }
    if (chunkErr) {
      // 回退单流前，把已完整下载的连续分片拼成 dest.part，让单流 Range 续传接着下；
      // 旧逻辑直接删掉整个 .chunks 从 0 重下，几百 MB 白下，看起来就像“一直没进展”
      const ordered = [...pool, ...list.filter((u) => !pool.includes(u))];
      let prefix = 0;
      try {
        const lenOf = (i) => Math.min(chunk, total - i * chunk);
        let full = 0;
        while (full < chunkCount) {
          const pf = pathMod.join(partDir, 'p' + full);
          let sz = 0; try { sz = fs.statSync(pf).size; } catch { sz = 0; }
          if (sz !== lenOf(full)) break;
          full++;
        }
        if (full > 0) {
          const tmp = dest + '.part';
          try { fs.rmSync(tmp, { force: true }); } catch { }
          const ws = fs.createWriteStream(tmp);
          for (let i = 0; i < full; i++) {
            const pf = pathMod.join(partDir, 'p' + i);
            await new Promise((resolve, reject) => {
              const rs = fs.createReadStream(pf);
              rs.on('error', reject);
              rs.on('end', resolve);
              rs.pipe(ws, { end: false });
            });
          }
          await new Promise((resolve, reject) => ws.end((err) => err ? reject(err) : resolve()));
          prefix = fs.existsSync(tmp) ? (fs.statSync(tmp).size || 0) : 0;
        }
      } catch { prefix = 0; }
      try { fs.rmSync(partDir, { recursive: true, force: true }); } catch { }
      if (prefix >= total) {
        try { fs.rmSync(dest, { force: true }); fs.renameSync(dest + '.part', dest); } catch { }
        return total;
      }
      if (!prefix) { try { fs.rmSync(dest + '.part', { force: true }); } catch { } }
      return this.download(ordered, dest, { timeoutMs, attempts, minSize, onProgress, shouldStop });
    }
    try {
      // 合并分片 → dest.part → dest
      const tmp = dest + '.part';
      try { fs.rmSync(tmp, { force: true }); } catch { }
      const ws = fs.createWriteStream(tmp);
      for (let i = 0; i < chunkCount; i++) {
        const pf = pathMod.join(partDir, 'p' + i);
        if (!fs.existsSync(pf)) continue;
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(pf);
          rs.on('error', reject);
          rs.on('end', resolve);
          rs.pipe(ws, { end: false });
        });
      }
      await new Promise((resolve, reject) => ws.end((err) => err ? reject(err) : resolve()));
      const got = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
      if (got !== total) throw new Error('合并分片大小不一致');
      try { fs.rmSync(dest, { force: true }); fs.renameSync(tmp, dest); } catch (e) { throw e; }
      this.noteCdnOk();
      try { fs.rmSync(partDir, { recursive: true, force: true }); } catch { }
      return got;
    } catch (e) {
      try { fs.rmSync(partDir, { recursive: true, force: true }); } catch { }
      try { fs.rmSync(dest + '.part', { force: true }); } catch { }
      if ((e && e.aborted) || aborted()) throw abortError();
      return this.download(list, dest, { timeoutMs, attempts, minSize, onProgress, shouldStop });
    }
  }

  // 外置 aria2c 下载：多连接分片 + 断点续传；调用方负责在失败时回退内置多线程
  async downloadAria2(urls, dest, { threads = 4, timeoutMs = 1800000, bin = '', onProgress = null, shouldStop = null } = {}) {
    const { spawn } = require('node:child_process');
    const pathMod = require('node:path');
    const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map((x) => String(x)))];
    if (!list.length) throw new Error('没有可用的下载地址');
    if (shouldStop && shouldStop()) throw abortError();
    const exe = String(bin || '').trim() || 'aria2c';
    try { fs.mkdirSync(pathMod.dirname(dest), { recursive: true }); } catch { }
    const n = Math.max(1, Math.min(16, Math.round(Number(threads) || 4)));
    const cookie = await this.cookieHeader(list[0]).catch(() => '');
    const total = await this._probeRange(list[0], 15000).catch(() => 0);
    const args = [
      '--dir=' + pathMod.dirname(dest), '--out=' + pathMod.basename(dest),
      '--continue=true', '--allow-overwrite=true', '--auto-file-renaming=false',
      '--file-allocation=none', '--summary-interval=0', '--console-log-level=warn',
      '--max-connection-per-server=' + n, '--split=' + n, '--min-split-size=1M',
      '--header=User-Agent: ' + (this.userAgent || UA), '--header=Referer: ' + REFERER, '--header=Origin: https://www.bilibili.com',
    ];
    if (cookie) args.push('--header=Cookie: ' + cookie);
    if (this.proxy) args.push('--all-proxy=' + this.proxy);
    if (this.speedLimitKB > 0) args.push('--max-overall-download-limit=' + this.speedLimitKB + 'K');
    args.push(...list);
    return await new Promise((resolve, reject) => {
      let done = false;
      let child;
      let timer = null, killTimer = null, stopIv = null;
      const cleanup = () => {
        if (timer) { clearInterval(timer); timer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (stopIv) { clearInterval(stopIv); stopIv = null; }
      };
      try { child = spawn(exe, args, { windowsHide: true }); }
      catch (e) { return reject(new Error('aria2c 启动失败：' + e.message)); }
      let errText = '';
      child.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-800); });
      child.on('error', (e) => {
        if (done) return; done = true;
        cleanup();
        reject(new Error('aria2c 不可用：' + e.message));
      });
      timer = setInterval(() => {
        try { const s = fs.statSync(dest).size; if (s > 0 && onProgress) onProgress(Math.min(s, total || s), total || 0); } catch { }
      }, 400);
      killTimer = setTimeout(() => { try { child.kill(); } catch { } }, timeoutMs);
      // 暂停/停止时立即杀掉 aria2c（旧逻辑不传 shouldStop，用户停止后子进程还在后台继续吃满带宽）
      if (shouldStop) {
        stopIv = setInterval(() => {
          if (!shouldStop()) return;
          cleanup();
          try { child.kill(); } catch { }
        }, 250);
      }
      child.on('close', (code) => {
        if (done) return; done = true;
        cleanup();
        if (shouldStop && shouldStop()) return reject(abortError());
        let size = 0;
        try { size = fs.statSync(dest).size; } catch { }
        if (code === 0 && size > 0) {
          try { fs.rmSync(dest + '.aria2', { force: true }); } catch { }
          if (onProgress) onProgress(size, total || size);
          return resolve(size);
        }
        reject(new Error('aria2c 退出码 ' + code + (errText ? '：' + errText.trim().split(/\r?\n/).pop() : '')));
      });
    });
  }

  // 多线路重试下载：主地址 + 全部备用镜像，每条线路重试 attempts 次，任一路成功即返回字节数
  async download(urls, dest, { timeoutMs = 300000, attempts = 2, minSize = 1, onProgress = null, shouldStop = null } = {}) {
    const raw = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map((x) => String(x).trim()))];
    if (!raw.length) throw new Error('没有可用的下载地址');
    const good = raw.filter((u) => !this.isBadHost(u));
    const list = good.length ? [...good, ...raw.filter((u) => !good.includes(u))] : raw;
    let lastErr = null;
    for (const url of list) {
      for (let a = 0; a < attempts; a++) {
        if (shouldStop && shouldStop()) throw abortError();
        try {
          const size = await this._downloadOnce(url, dest, timeoutMs, undefined, 0, onProgress, shouldStop);
          if (size >= minSize) return size;
          // 体积不达标：_downloadOnce 已经把 .part 改名成 dest，必须清掉这个残缺文件，
          // 否则全部线路失败后磁盘上会留下看似完整的坏文件，后续扫描还会把它当成本地视频
          try { fs.rmSync(dest, { force: true }); fs.rmSync(dest + '.part', { force: true }); } catch { }
          lastErr = new Error('下载内容不完整');
        } catch (e) {
          if (e && e.aborted) throw e;
          lastErr = e;
          if (e && e.stalled) break;   // 卡死/过慢换线路：同一条线路重试只会继续卡
          if (e && [403, 404, 410].includes(Number(e.biliCode))) break; // 明确被拒的线路不用在同 URL 上浪费重试
        }
        if (shouldStop && shouldStop()) throw abortError();
        if (a < attempts - 1 || url !== list[list.length - 1]) {
          const cool = Math.min(8000, Math.max(0, (this.cooldownUntil || 0) - Date.now()));
          await abortableSleep(Math.max(700 + a * 1200, cool) + Math.round(Math.random() * 500), shouldStop);
        }
      }
    }
    throw lastErr || new Error('下载失败');
  }

  async cookieHeader(url, timeoutMs = 4000) {
    // Electron 分区 Cookie 偶发不回调：超时按空 Cookie 继续，别把整个分片下载永远挂死
    let timer = null;
    const ck = await Promise.race([
      this.ses.cookies.get({ url }).catch(() => []),
      new Promise((resolve) => { timer = setTimeout(() => resolve([]), timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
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
        const wait = Math.min(180000, Math.max(1200, 1200 * (attempt + 1), (this.cooldownUntil || 0) - Date.now())) + Math.round(Math.random() * 800);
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
    const url = /^https?:\/\//.test(pathName) ? pathName + (query ? '?' + query : '') : API + pathName + (query ? '?' + query : '');
    const headers = {
      'User-Agent': this.userAgent || UA, Referer: REFERER, Origin: 'https://www.bilibili.com',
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
    // PGC / 番剧课程接口把数据放在 result，普通接口放在 data
    return json.data !== undefined ? json.data : json.result;
  }

  // 设备指纹：分区里缺 buvid3/buvid4 时，从指纹 SPI 播种一份，降低匿名请求被 -352 拦的概率
  async ensureBuvid() {
    try {
      const exist = await this.ses.cookies.get({ domain: '.bilibili.com' });
      if (exist.some((c) => c.name === 'buvid3')) return;
      const res = await this.raw(API + '/x/frontend/finger/spi', {
        headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER },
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
        headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER, Accept: 'application/json', Cookie: await this.cookieHeader(API + '/x/web-interface/nav') },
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

  // UP主资料：card 取昵称/头像/签名/粉丝，navnum 取稿件数，relation/stat 补关注数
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

  // UP主合集/系列：空间页的「合集」列表 + 每个合集的全部分P BV号。
  // 只拉列表页自带的少量 archives 会漏掉大部分视频，所以这里逐页补齐。
  collections(mid) {
    return this.enqueue(async () => {
      const m = String(mid || '').trim();
      if (!isMid(m)) throw new Error('MID 格式不正确');
      const seasons = [], series = [];
      for (let pn = 1; pn <= 30; pn++) {
        const data = await this.http('/x/polymer/web-space/home/seasons_series', { mid: m, page_num: pn, page_size: 20 });
        const il = (data && data.items_lists) || {};
        const sl = Array.isArray(il.seasons_list) ? il.seasons_list : [];
        const rl = Array.isArray(il.series_list) ? il.series_list : [];
        seasons.push(...sl);
        series.push(...rl);
        const totalPages = Number(il.page && il.page.total) || 1;
        if ((!sl.length && !rl.length) || pn >= totalPages) break;
        await sleep(900 + Math.round(Math.random() * 500));
      }
      const out = [];
      const bvidsOf = (arr) => (Array.isArray(arr) ? arr : []).map((a) => String((a && a.bvid) || '')).filter(Boolean);
      const fetchAll = async (initial, total, kind, meta) => {
        let ids = bvidsOf(initial);
        if (ids.length >= total || !total) return [...new Set(ids)];
        const all = [];
        const maxPages = Math.min(80, Math.ceil(total / 30) + 2);
        for (let pn = 1; pn <= maxPages; pn++) {
          let data;
          if (kind === 'season') {
            data = await this.http('/x/polymer/web-space/seasons_archives_list', {
              mid: m, season_id: meta.season_id, sort_reverse: 0, page_num: pn, page_size: 30,
            });
          } else {
            data = await this.http('/x/series/archives', {
              mid: m, series_id: meta.series_id, only_normal: 1, sort: 'desc', pn, ps: 30,
            });
          }
          const arr = (data && data.archives) || [];
          all.push(...bvidsOf(arr));
          if (!arr.length || all.length >= total) break;
          const pg = (data && data.page) || {};
          const totalPages = Number(pg.total) || 0;
          if (totalPages && pn >= totalPages) break;
          await sleep(700 + Math.round(Math.random() * 400));
        }
        return [...new Set(all.length ? all : ids)];
      };
      for (const s of seasons) {
        const meta = (s && s.meta) || {};
        if (!meta.season_id) continue;
        const total = Number(meta.total) || bvidsOf(s.archives).length;
        const bvids = await fetchAll(s.archives, total, 'season', meta);
        out.push({
          kind: 'season', sid: String(meta.season_id), title: String(meta.name || meta.title || '未命名合集').trim(),
          cover: String(meta.cover || ''), description: String(meta.description || ''), total, bvids,
        });
        await sleep(500 + Math.round(Math.random() * 300));
      }
      for (const s of series) {
        const meta = (s && s.meta) || {};
        if (!meta.series_id) continue;
        const total = Number(meta.total) || bvidsOf(s.archives).length;
        const bvids = await fetchAll(s.archives, total, 'series', meta);
        out.push({
          kind: 'series', sid: String(meta.series_id), title: String(meta.name || meta.title || '未命名系列').trim(),
          cover: String(meta.cover || ''), description: String(meta.description || ''), total, bvids,
        });
        await sleep(500 + Math.round(Math.random() * 300));
      }
      return out;
    });
  }

  // UP主视频列表（按发布时间倒序）。cursor 为页码 pn，count 为每页 ps。
  posts(mid, cursor = 0, count = 30) {
    return this.enqueue(async () => {
      const m = String(mid || '').trim();
      const pn = Math.max(1, Math.floor(Number(cursor) || 0) + 1);
      const ps = Math.min(50, Math.max(1, Number(count) || 30));
      // 参数与 Bili23-Downloader / yt-dlp 对齐：order_avoided + platform + tid 是空间列表按 pubdate 排序的完整参数集
      const data = await this.http('/x/space/wbi/arc/search', {
        mid: m, pn, ps, tid: 0, keyword: '', order: 'pubdate', order_avoided: 'true', platform: 'web', special_type: '', index: 0,
      }, { signed: true });
      const list = (data && data.list && data.list.vlist) || [];
      const total = (data && data.page && data.page.count) || 0;
      const items = list.map(normalizeSpaceItem);
      return { items, hasMore: pn * ps < total, cursor: pn, total, pageSize: ps, pages: total ? Math.ceil(total / ps) : 0 };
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

  // 首页推荐流（只取视频稿件，过滤广告/直播/番剧/课程）
  recommendHome(freshIdx = 1, ps = 12) {
    const idx = Math.max(1, Math.floor(Number(freshIdx) || 1));
    return this.http('/x/web-interface/wbi/index/top/feed/rcmd', {
      web_location: 1430650, y_num: 4, fresh_type: 4, feed_version: 'V8',
      fresh_idx: idx, fresh_idx_1h: idx, fetch_row: 1, ps,
    }, { signed: true }).then((data) => {
      const list = (data && data.item) || [];
      const out = [];
      for (const it of list) {
        if (!it || !it.bvid || it.ad_info || it.is_ad || it.business_info) continue;
        if (it.goto && it.goto !== 'av' && it.goto !== 'video') continue;
        if (!/^BV[0-9A-Za-z]+$/.test(String(it.bvid))) continue;
        out.push(it);
      }
      return out;
    }).catch(() => []);
  }

  // 稿件搜索（WBI）
  search(keyword, offset = 0, count = 10) {
    return this.enqueue(async () => {
      const size = Math.max(1, Math.min(20, Number(count) || 10));
      const pn = Math.max(1, Math.floor(Math.max(0, Number(offset) || 0) / size) + 1);
      const data = await this.http('/x/web-interface/wbi/search/type', {
        search_type: 'video', keyword, page: pn, page_size: size,
      }, { signed: true }).catch(() => null);
      if (!data) return { needVerify: true, items: [], hasMore: false };
      const items = (data.result || []).map(normalizeSearchItem);
      return { items, hasMore: items.length >= size, cursor: pn };
    });
  }

  // 用户搜索（WBI），供UP主候选人工确认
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

  // 播放流（DASH，音视频分离）。支持 Web / TV / APP / 国际版接口与自定义播放参数
  playUrl(bvid, cid, qn = 127, extra = {}) {
    return this.enqueue(async () => {
      const parseExtra = () => {
        const raw = String(extra.extra !== undefined ? extra.extra : this.playExtra || '').trim();
        const o = {};
        if (!raw) return o;
        try { for (const [k, v] of new URLSearchParams(raw)) if (k && Object.keys(o).length < 12) o[k] = v; } catch { }
        return o;
      };
      const extras = parseExtra();
      const fromData = (data) => {
        if (!data) return null;
        const dash = data.dash;
        if (!dash) {
          const durlMs = Number((data.durl && data.durl[0] && data.durl[0].length) || 0);
          const durl = (data.durl || []).map((x) => {
            const ms = Number(x.length) || durlMs;
            // size 是字节数不是码率：按 duration 估算 bit/s，避免界面把字节当 Mbps
            return { url: x.url, bandwidth: (x.size && ms > 0) ? Math.round(Number(x.size) * 8 / (ms / 1000)) : 0, width: 0, height: 0, codecs: '' };
          });
          return { videos: durl, audios: [], quality: data.quality, acceptQuality: data.accept_quality || [], acceptDescription: data.accept_description || [], format: data.format };
        }
        const pick = (arr) => (arr || []).map((x) => ({
          id: x.id || 0,
          url: x.baseUrl || x.base_url,
          backupUrl: (x.backupUrl || x.backup_url || [])[0] || '',
          backupUrls: (x.backupUrl || x.backup_url || []).filter(Boolean),
          bandwidth: x.bandwidth || 0, width: x.width || 0, height: x.height || 0,
          codecs: x.codecs || '', mimeType: x.mimeType || x.mime_type,
        })).sort((a, b) => b.bandwidth - a.bandwidth);
        // 音轨合并 dash.audio + 杜比(dash.dolby.audio) + 无损(dash.flac.audio)，按 id+codec 去重
        const aMap = new Map();
        for (const x of [...(dash.audio || []), ...((dash.dolby && dash.dolby.audio) || []), ...((dash.flac && dash.flac.audio) || [])]) {
          if (!x) continue; const k = (x.id || 0) + '|' + (x.codecs || ''); if (!aMap.has(k)) aMap.set(k, x);
        }
        return {
          videos: pick(dash.video), audios: pick([...aMap.values()]), quality: data.quality, format: 'dash', duration: dash.duration,
          acceptQuality: data.accept_quality || [], acceptDescription: data.accept_description || [],
          supportFormats: (data.support_formats || []).map((f) => ({ quality: f.quality, description: f.new_description || f.display_desc || '' })),
        };
      };
      const web = () => this.http('/x/player/wbi/playurl', {
        bvid, cid, qn, fnval: 4048, fnver: 0, fourk: 1, otype: 'json', ...extras,
      }, { signed: true });
      // 播放流短时缓存：同一稿件重试/换线路时直接复用地址，减少接口请求（接口请求才是风控重点）
      // key 必须带上接口模式 / 自定义 playExtra / 番剧参数：否则切换接口或参数后还会命中旧流
      const extraRaw = String(extra.extra !== undefined ? extra.extra : this.playExtra || '');
      const cacheKey = `${bvid}|${cid}|${qn}|${extra.apiMode || this.playApi || 'web'}|${extra.pgc ? 'pgc:' + (extra.epId || '') : ''}|${extraRaw}`;
      if (!this.playCache) this.playCache = new Map();
      if (extra.fresh) this.playCache.delete(cacheKey);
      const hit = this.playCache.get(cacheKey);
      if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.val;
      let data = null;
      const api = extra.apiMode || this.playApi || 'web';
      if (extra.pgc || /^(ep|ss)/i.test(String(bvid || ''))) {
        data = await this.http('/pgc/player/web/playurl', {
          ep_id: extra.epId || String(bvid || '').replace(/^ep/i, ''), cid, qn, fnval: 4048, fnver: 0, fourk: 1, ...extras,
        });
        return fromData(data);
      }
      const byMode = async (m) => {
        if (m === 'intl') {
          const d = await this.http('https://api.bilibili.tv/intl/gateway/web/playurl', { bvid, cid, qn, fnval: 4048, fnver: 0, fourk: 1, platform: 'pc', ...extras });
          return d;
        }
        if (m === 'tv' || m === 'app') {
          const isTv = m === 'tv';
          const appkey = isTv ? '4409e2ce8ffd12b8' : '1d8b6e7d45233436';
          const secret = isTv ? '59b43e04ad6965f34319062b478f83dd' : '560c52ccd288fed045859ed18bffd973';
          const params = { appkey, build: isTv ? '109500' : '8001200', bvid, cid, fnval: 4048, fnver: 0, fourk: 1, platform: 'android', qn, ts: Math.floor(Date.now() / 1000), ...extras };
          const qs = Object.keys(params).sort().map((k) => k + '=' + encodeURIComponent(String(params[k]))).join('&');
          const url = API + '/x/player/playurl?' + qs + '&sign=' + md5(qs + secret);
          const res = await this.raw(url, { headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER, Origin: 'https://www.bilibili.com', Accept: 'application/json', Cookie: await this.cookieHeader(url) } });
          const json = JSON.parse(res.text || '{}');
          if (json.code !== 0 || !json.data) throw new Error(json.message || '接口返回异常');
          return json.data;
        }
        return await web();
      };
      // 依次尝试用户选择的接口 + 其余接口兜底：单一接口被风控/不给流时换 API 模式，而不是整条失败
      const order = [api, 'web', 'tv', 'app'].filter((m, i, a) => a.indexOf(m) === i);
      let lastErr = null;
      let out = null;
      for (const m of order) {
        try {
          const d = await byMode(m);
          const parsed = fromData(d);
          const hasStream = parsed && ((parsed.videos || []).length || (parsed.audios || []).length);
          if (hasStream) { out = parsed; break; }
        } catch (e) { lastErr = e; }
        // 接口切换间隔一点，避免连续打同一接口
        await sleep(400 + Math.round(Math.random() * 400));
      }
      if (!out) throw lastErr || new Error('没有拿到可用的播放流');
      this.playCache.set(cacheKey, { at: Date.now(), val: out });
      if (this.playCache.size > 200) {
        const now = Date.now();
        for (const [k, v] of this.playCache) {
          if (this.playCache.size <= 160) break;
          if (!v || now - v.at > 5 * 60 * 1000 || this.playCache.size > 200) this.playCache.delete(k);
        }
      }
      return out;
    });
  }

  // 分 P 列表：pagelist 偶发风控/空响应时回退稿件详情里的 pages，避免多 P 稿件被误当成单 P 只下 P1
  pages(bvid) {
    return this.enqueue(async () => {
      const raw = String(bvid || '').trim();
      const q = /^av\d+$/i.test(raw) ? { aid: raw.replace(/^av/i, '') } : { bvid: raw };
      let rows = await this.http('/x/player/pagelist', q).catch(() => null);
      if (!Array.isArray(rows) || !rows.length) {
        const d = await this.http('/x/web-interface/view', q).catch(() => null);
        if (d && Array.isArray(d.pages) && d.pages.length) rows = d.pages;
        else if (d && d.cid) rows = [{ cid: d.cid, page: 1, part: '', duration: d.duration || 0 }];
      }
      const out = (rows || []).map((p) => ({ cid: Number(p.cid) || 0, page: Number(p.page) || 0, part: p.part || '', duration: Number(p.duration) || 0 }))
        .filter((p) => p.cid);
      return out.sort((a, b) => (a.page || 0) - (b.page || 0));
    });
  }

  // 字幕：player/v2 → subtitle_url JSON → 统一数组 [{from,to,text}]
  subtitle(bvid, cid) {
    return this.enqueue(async () => {
      const pv = await this.http('/x/player/v2', { bvid, cid }).catch(() => null);
      const list = (pv && pv.subtitle && pv.subtitle.subtitles) || [];
      const out = [];
      for (const s of list.slice(0, 4)) {
        let u = String(s.subtitle_url || '');
        if (!u) continue;
        if (u.startsWith('//')) u = 'https:' + u;
        const res = await this.raw(u, { headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER, Cookie: await this.cookieHeader(u).catch(() => '') } }).catch(() => null);
        if (!res || res.status !== 200) continue;
        let j = null; try { j = JSON.parse(res.text); } catch { continue; }
        const body = (j && j.body) || [];
        if (!body.length) continue;
        out.push({ lan: s.lan || 'zh-CN', lanDoc: s.lan_doc || s.lan || '中文', items: body.map((x) => ({ from: Number(x.from) || 0, to: Number(x.to) || 0, text: String(x.content || '') })) });
      }
      return out;
    });
  }

  // 章节：player/v2 的 view_points
  chapters(bvid, cid) {
    if (!bvid || !cid) return Promise.resolve([]);
    return this.enqueue(async () => {
      const pv = await this.http('/x/player/v2', { bvid, cid }).catch(() => null);
      const list = (pv && pv.view_points) || [];
      return list.map((c) => ({
        start_time: Number(c.from || c.start_time || 0), end_time: Number(c.to || c.end_time || 0),
        content: c.content || c.title || '',
      })).filter((c) => c.content && c.end_time > c.start_time);
    });
  }

  // 弹幕 XML（comment.bilibili.com 返回 deflate 原始流，解压后解析 <d p="时间,模式,字号,颜色,...">文本</d>）
  async danmaku(cid) {
    if (!cid) return [];
    const u = 'https://comment.bilibili.com/' + Number(cid) + '.xml';
    const res = await this.raw(u, { headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER, 'Accept-Encoding': 'identity' } }).catch(() => null);
    if (!res || res.status !== 200 || !res.buf) return [];
    let buf = res.buf;
    if (buf.length > 2 && buf[0] !== 0x3c) {
      let decoded = null;
      try { decoded = zlib.inflateRawSync(buf); } catch { }
      if (!decoded) { try { decoded = zlib.inflateSync(buf); } catch { } }
      if (!decoded) { try { decoded = zlib.gunzipSync(buf); } catch { } }
      if (decoded) buf = decoded;
    }
    const xml = buf.toString('utf8');
    const out = [];
    const re = /<d p="([^"]+)">([\s\S]*?)<\/d>/g;
    let m;
    while ((m = re.exec(xml))) {
      const a = m[1].split(',');
      const text = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"');
      // XML 的 p 第一段单位是「秒」（如 12.345），不是毫秒；旧代码误除以 1000 导致所有弹幕挤在前 1 秒内，播放时几乎看不到
      out.push({ time: Number(a[0]) || 0, mode: Number(a[1]) || 1, size: Number(a[2]) || 25, color: Number(a[3]) || 16777215, text });
    }
    return out;
  }

  // 资源列表型链接解析（收藏夹 / 稍后再看 / 历史 / 热门 / 每周必看 / 音频 / 番剧 / 课程）
  async resource(kind, id = '', raw = '') {
    if (kind === 'popular') {
      const d = await this.http('/x/web-interface/popular', { ps: 50, pn: 1 });
      return ((d && d.list) || []).map((v) => normalizeVideo(v));
    }
    if (kind === 'weekly') {
      const d = await this.http('/x/web-interface/popular/series/one', { number: id || 1 });
      return (((d && d.list) || [])).map((v) => normalizeVideo(v));
    }
    if (kind === 'watchlater') {
      const out = [];
      for (let pn = 1; pn <= 20; pn++) {
        const d = await this.http('/x/v2/history/toview', { pn, ps: 20 });
        const list = (d && d.list) || [];
        for (const x of list) out.push(normalizeVideo(x));
        if (!d || !d.count || pn * 20 >= d.count || !list.length) break;
      }
      return out;
    }
    if (kind === 'history') {
      const out = [];
      let max = 0, viewAt = 0;
      for (let i = 0; i < 5; i++) {
        const params = { business: 'archive', ps: 30 };
        if (max) { params.max = max; params.view_at = viewAt; }
        const d = await this.http('/x/web-interface/history/cursor', params);
        const list = (d && d.list) || [];
        for (const x of list) {
          const v = x.videos || 0;
          out.push(normalizeVideo({ bvid: x.bvid || (x.history && x.history.bvid), aid: x.aid, cid: x.cid || (x.history && x.history.cid), title: x.title || (x.history && x.history.title), pic: x.cover, duration: x.duration, owner: { mid: x.author_mid, name: x.author_name }, pubdate: x.view_at || 0 }));
        }
        if (!d || !d.cursor || !list.length) break;
        max = d.cursor.max || 0; viewAt = d.cursor.view_at || 0;
        if (!max) break;
      }
      return out;
    }
    if (kind === 'favAll') {
      const mid = String(id || '').replace(/\D/g, '');
      const fl = await this.http('/x/v3/fav/folder/created/list-all', { up_mid: mid });
      const folders = ((fl && fl.list) || []).slice(0, 30);
      const out = [];
      for (const f of folders) {
        try { const arr = await this.resource('favlist', String(f.id), ''); out.push(...arr); } catch { }
      }
      return out;
    }
    if (kind === 'favlist') {
      const fid = String(id || '').replace(/\D/g, '');
      const out = [];
      for (let pn = 1; pn <= 30; pn++) {
        const d = await this.http('/x/v3/fav/resource/list', { media_id: fid, pn, ps: 20, platform: 'web' });
        const medias = (d && d.medias) || [];
        for (const x of medias) out.push(normalizeSpaceItem({ bvid: x.bvid, aid: x.id, title: x.title, cover: x.cover, pubdate: x.pubtime || 0, duration: x.duration, author: x.upper && x.upper.name, mid: x.upper && x.upper.mid, play: x.cnt_info && x.cnt_info.play, danmaku: x.cnt_info && x.cnt_info.danmaku }));
        if (!d || !d.has_more) break;
      }
      return out;
    }
    if (kind === 'collection') {
      const [sub, mid, sid] = String(id || '').split(':');
      const prof = await this.profile(mid).catch(() => null);
      const ownerName = (prof && prof.nickname) || 'B站合集';
      const out = [];
      for (let pn = 1; pn <= 50; pn++) {
        let arr = [], total = 0;
        if (sub === 'series') {
          const d = await this.http('/x/series/archives', { mid, series_id: sid, only_normal: 'true', sort: 'desc', pn, ps: 30 });
          arr = (d && d.archives) || [];
          total = Number((d && d.page && d.page.total) || 0);
        } else {
          const d = await this.http('/x/polymer/web-space/seasons_archives_list', { mid, season_id: sid, sort_reverse: 'false', page_num: pn, page_size: 30 });
          arr = (d && d.archives) || [];
          total = Number((d && d.page && d.page.total) || 0);
        }
        for (const x of arr) out.push(normalizeSpaceItem({ bvid: x.bvid, aid: x.aid, title: x.title, pic: x.pic, pubdate: x.pubdate, duration: x.duration, author: ownerName, mid, play: x.stat && x.stat.view, danmaku: x.stat && x.stat.danmaku }));
        if (!arr.length || !total || pn * 30 >= total) break;
      }
      return out;
    }
    if (kind === 'bangumi') {
      let seasonId = String(id || '').replace(/\D/g, '');
      let epId = '';
      const m = String(raw || '').match(/ep(\d+)/i); if (m) epId = m[1];
      const mdM = String(raw || '').match(/\/md(\d+)|media_id=(\d+)/i);
      const mediaId = mdM ? (mdM[1] || mdM[2]) : '';
      if (epId && !seasonId && !mediaId) {
        const ep = await this.http('/pgc/view/web/season', { ep_id: epId }).catch(() => null);
        seasonId = ep && ep.season_id ? String(ep.season_id) : '';
      }
      // md 链接：season 接口不认 media_id，从番剧页面抓 season_id
      if (mediaId && !seasonId) {
        const pr = await this.raw('https://www.bilibili.com/bangumi/media/md' + mediaId + '/', {
          headers: { 'User-Agent': this.userAgent || UA, Referer: REFERER, Cookie: await this.cookieHeader('https://www.bilibili.com').catch(() => '') },
        }).catch(() => null);
        const mm = pr && String(pr.text || '').match(/season_id["\\:=\s]+(\d+)/);
        if (mm) seasonId = mm[1];
      }
      const d = await this.http('/pgc/view/web/season', seasonId ? { season_id: seasonId } : (mediaId ? { media_id: mediaId } : { ep_id: epId }));
      const eps = ((d && d.episodes) || []).filter((e) => epId ? String(e.ep_id) === epId : true);
      return eps.map((e) => ({
        awemeId: 'ep' + e.ep_id, aid: e.aid || 0, cid: e.cid || 0, epId: e.ep_id || '', pgc: true,
        desc: (d.season_title ? d.season_title + ' ' : '') + (e.title || ('第' + e.title || '集')), title: e.title || d.season_title || '',
        nickname: (d.up_info && d.up_info.uname) || '番剧', secUid: (d.up_info && d.up_info.mid) || '',
        coverUrl: e.cover || d.cover || '', durationMs: Number(e.duration || 0) * 1000, createTime: 0,
      }));
    }
    if (kind === 'cheese') {
      const sid = String(id || '').replace(/\D/g, '');
      const em = String(raw || '').match(/ep(\d+)/i);
      const epOnly = em ? em[1] : '';
      const d = await this.http('/pugv/view/web/season', sid ? { season_id: sid } : { ep_id: epOnly });
      let eps = ((d && d.episodes) || []);
      if (!sid && epOnly) eps = eps.filter((e) => String(e.id || e.ep_id || e.aid) === epOnly);
      return eps.map((e) => ({
        awemeId: 'ep' + e.id, aid: e.aid || 0, cid: e.cid || 0, epId: e.id || '', pgc: true,
        desc: (d.title ? d.title + ' ' : '') + (e.title || ''), title: e.title || d.title || '',
        nickname: (d.up_info && d.up_info.uname) || '芝士课堂', secUid: (d.up_info && d.up_info.mid) || '',
        coverUrl: e.cover || d.cover || '', durationMs: Number(e.duration || 0) * 1000, createTime: 0,
      }));
    }
    if (kind === 'dynamic' || kind === 'opus') {
      const dynId = String(id || '').replace(/\D/g, '');
      if (!dynId) return [];
      let item = null;
      if (kind === 'opus') {
        const od = await this.http('/x/polymer/web-dynamic/v1/opus/detail', { id: dynId }).catch(() => null);
        item = od && (od.item || od);
      }
      if (!item) {
        const d = await this.http('/x/polymer/web-dynamic/v1/detail', { id: dynId }).catch(() => null);
        item = d && d.item;
      }
      const major = item && item.modules && item.modules.module_dynamic && item.modules.module_dynamic.major;
      const arc = major && major.archive;
      if (arc && arc.bvid) return [await this.detail(arc.bvid)].filter(Boolean);
      return [];
    }
    if (kind === 'following') {
      const me = await this.self().catch(() => null);
      const mid = String(id || '') || (me && me.uid) || '';
      if (!mid) throw new Error('关注列表需要登录');
      const rel = await this._relationOf(mid, 'following', 0, 30).catch(() => null);
      const users = ((rel && rel.items) || []).slice(0, 20);
      const out = [];
      for (const u of users) {
        try {
          const p = await this.posts(u.uid, 0, 3);
          for (const it of (p.items || [])) out.push({ ...it, nickname: it.nickname || u.nickname, secUid: it.secUid || u.uid });
        } catch { }
      }
      return out;
    }
    if (kind === 'bangumiFollow') {
      const me = await this.self().catch(() => null);
      const mid = String(id || '') || (me && me.uid) || '';
      if (!mid) throw new Error('追番列表需要登录');
      const d = await this.http('/x/space/bangumi/follow/list', { type: 1, follow_status: 0, vmid: mid, pn: 1, ps: 30 });
      const list = (d && d.list) || [];
      const out = [];
      for (const b of list.slice(0, 15)) {
        try { const eps = await this.resource('bangumi', String(b.season_id || ''), ''); for (const e of eps) out.push({ ...e, nickname: b.title || e.nickname }); } catch { }
        if (out.length > 150) break;
      }
      return out;
    }
    return [];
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

  // 当前账号会员状态：1080P+/4K/HDR/杜比/8K 由 B 站服务端按有效大会员权限下发
  async vipInfo() {
    const data = await this.http('/x/web-interface/nav').catch(() => null);
    if (!data || !data.isLogin) return { login: false, active: false, type: 0, status: 0 };
    return { login: true, active: Number(data.vipStatus) === 1, type: Number(data.vipType) || 0, status: Number(data.vipStatus) || 0 };
  }

  // ---------- 作品页互动（严格按 B 站账号逻辑：点赞 / 投币 / 收藏 / 关注 / 发弹幕） ----------
  async csrfToken() {
    const ck = await this.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
    const hit = ck.find((c) => c.name === 'bili_jct');
    return hit ? String(hit.value || '') : '';
  }

  // 写操作一次成功/失败均不自动重试，避免投币、弹幕重复提交
  postForm(pathName, params = {}) {
    return this.enqueue(async () => {
      const st = await this.loginState().catch(() => ({ loggedIn: false }));
      if (!st.loggedIn) { const e = new Error('请先登录B站账号'); e.needLogin = true; throw e; }
      const csrf = await this.csrfToken();
      if (!csrf) { const e = new Error('登录态缺少 csrf，请重新登录B站账号'); e.needLogin = true; throw e; }
      const body = new URLSearchParams({ ...params, csrf }).toString();
      const data = await this._httpOnce(pathName, {}, { method: 'POST', body });
      this.noteHealthy();
      return data;
    });
  }

  // 只读查询当前账号对这条稿件 / UP主的操作状态
  async archiveState(bvid, mid = '') {
    const st = await this.loginState().catch(() => ({ loggedIn: false }));
    if (!st.loggedIn) return { ok: true, loggedIn: false, like: false, favorite: false, coin: 0, following: false };
    const bv = String(bvid || '');
    const [rel, coins] = await Promise.all([
      this.http('/x/web-interface/archive/relation', { bvid: bv }).catch(() => null),
      this.http('/x/web-interface/archive/coins', { bvid: bv }).catch(() => null),
    ]);
    return {
      ok: true, loggedIn: true,
      like: !!(rel && rel.like), favorite: !!(rel && rel.favorite),
      coin: Number((coins && coins.multiply) || 0) || 0,
      following: !!(rel && rel.attention),
      targetMid: String(mid || ''),
    };
  }

  async resolveAid(bvid, aid = 0) {
    let rid = Number(aid) || 0;
    if (!rid) {
      const d = await this.detail(String(bvid || ''));
      rid = Number(d && d.aid) || 0;
    }
    if (!rid) throw new Error('缺少 aid，无法执行操作');
    return rid;
  }

  async likeArchive(bvid, on, aid = 0) {
    const rid = await this.resolveAid(bvid, aid);
    return this.postForm('/x/web-interface/archive/like', { aid: rid, like: on ? 1 : 2 });
  }

  async coinArchive(bvid, count = 1, selectLike = true, aid = 0) {
    const n = Math.min(2, Math.max(1, Math.round(Number(count) || 1)));
    const rid = await this.resolveAid(bvid, aid);
    return this.postForm('/x/web-interface/coin/add', { aid: rid, multiply: n, select_like: selectLike ? 1 : 0 });
  }

  async favArchive(bvid, aid, on) {
    const rid = await this.resolveAid(bvid, aid);
    const me = await this.self();
    if (!me || !me.uid) { const e = new Error('请先登录B站账号'); e.needLogin = true; throw e; }
    const fl = await this.http('/x/v3/fav/folder/created/list-all', { up_mid: me.uid });
    const folders = ((fl && fl.list) || []).filter((f) => f && f.id);
    if (!folders.length) throw new Error('没有可用的B站收藏夹');
    const target = folders[0];
    return this.postForm('/x/v3/fav/resource/deal', {
      rid, type: 2,
      add_media_ids: on ? String(target.id) : '',
      del_media_ids: on ? '' : folders.map((f) => String(f.id)).join(','),
    });
  }

  followUser(mid, on) {
    return this.postForm('/x/relation/modify', {
      fid: String(mid || ''), act: on ? 1 : 2, re_src: 11,
    });
  }

  sendDanmaku(bvid, cid, msg, progressMs = 0) {
    return this.postForm('/x/v2/dm/post', {
      type: 1, oid: Number(cid) || 0, bvid: String(bvid || ''),
      msg: String(msg || ''), progress: Math.max(0, Math.round(Number(progressMs) || 0)),
      mode: 1, fontsize: 25, color: 16777215, plat: 1,
    });
  }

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
      win.loadURL('https://passport.bilibili.com/login', { userAgent: this.userAgent || UA }).catch(() => { }),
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
    awemeId: v.bvid, aid: v.aid, cid: Number(v.cid) || 0,
    videos: Number(v.videos) || 0,
    desc: v.title || v.description || '', title: v.title || v.description || '',
    createTime: (v.pubdate || v.created || 0) * 1000,
    durationMs: parseBiliDuration(v.length || v.duration) * 1000,
    width: 0, height: 0,
    coverUrl: httpsUrl(v.pic), dynamicCoverUrl: '',
    likes: 0, comments: Number(v.comment || 0), collects: 0, shares: 0,
    plays: Number(v.play || 0), danmaku: Number(v.video_review || 0),
    secUid: String(v.mid || ''), nickname: v.author || '', avatar: '',
    mixId: '', mixTitle: '',
    videoUrls: [], videoUrl: '', isTop: 0,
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
    mixId: '', mixTitle: '',
    videoUrls: [], videoUrl: '', isTop: 0,
    pages: v.pages || [], chapters: v.view_points || v.chapters || [],
    // 联合投稿：staff 列出所有参与 UP 主（含主投稿人），用于核对稿件确实与本 UP 主相关
    staff: (v.staff || []).map((s) => ({ mid: String(s.mid || ''), name: s.name || '', role: s.title || s.role || '' })),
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
    mixId: '', mixTitle: '',
    videoUrls: [], videoUrl: '', isTop: 0,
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
