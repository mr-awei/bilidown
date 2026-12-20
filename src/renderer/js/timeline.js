'use strict';

// 时间条：选帧 / 选片段
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- 时间条：选帧 / 选片段（类似剪辑软件） ---------- */
let tl = null;
let tlTimer = 0;

function fmtMs(ms) {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(3).padStart(6, '0')}`;
}
function seekTo(v, ms) {
  return new Promise((res) => {
    const dur = Number.isFinite(v.duration) ? Math.max(0, v.duration) : 0;
    const t = Math.max(0, Math.min(Math.max(0, dur - 0.05), ms / 1000));
    if (Math.abs(v.currentTime - t) < 0.01) return res();
    let done = false;
    const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); res(); };
    v.addEventListener('seeked', fin);
    v.currentTime = t;
    setTimeout(fin, 1200);
  });
}
function grabFrame(v, mime = 'image/jpeg') {
  // mpv 内核下画面在原生窗口里，canvas 抓不到，改由 mpv 自己截图
  if (typeof mpvShotFrame === 'function') {
    const pic = mpvShotFrame();
    if (pic) return pic;
  }
  const c = document.createElement('canvas');
  c.width = v.videoWidth || 720;
  c.height = v.videoHeight || 1280;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL(mime, 0.92);   // 跨域未放行时会抛 SecurityError
}

async function openTimeline(mode) {
  const w = playerWork;
  if (!w) return;
  const v = $('#vid');
  const durMs = Math.round((v.duration || 0) * 1000);
  if (!durMs) return toast('视频还没加载完，稍等一下');
  const pos = Math.round((v.currentTime || 0) * 1000);
  tl = {
    mode, id: w.id, dur: durMs,
    pos: Math.max(0, Math.min(durMs - 100, pos)),
    start: Math.max(0, Math.min(durMs - 600, pos)),
    end: Math.min(durMs, Math.max(pos + 2000, 3000)),
  };
  v.pause();
  const gif = mode === 'gif';
  $('#tlTitle').textContent = gif ? '导出 GIF 片段' : '选择一帧';
  $('#tlHint').textContent = gif ? '拖动两端选一段，上限 30 秒' : '拖时间条或按 ←/→ 单帧微调';
  $('#tlSingle').classList.toggle('hidden', gif);
  $('#tlRangeBox').classList.toggle('hidden', !gif);
  $('#tlOk').textContent = gif ? '生成 GIF' : '保存这一帧';
  $('#tlOk').disabled = false;
  $('#tlDur').textContent = '/ ' + fmtMs(durMs);
  $('#tlNote').textContent = '';
  $('#tlImg').classList.add('hidden');
  $('#tlEmpty').classList.remove('hidden');
  $('#tlEmpty').textContent = '正在准备预览…';
  for (const [sel, max, val] of [['#tlRange', durMs, tl.pos], ['#tlStart', durMs - 200, tl.start], ['#tlEnd', durMs, tl.end]]) {
    const el = $(sel);
    el.max = String(max);
    el.value = String(val);
  }
  paintTimeline();
  $('#tlModal').classList.remove('hidden');
  await refreshTlPreview();
}

function paintTimeline() {
  if (!tl) return;
  const gif = tl.mode === 'gif';
  $('#tlNow').textContent = fmtMs(gif ? tl.start : tl.pos);
  if (gif) {
    $('#tlStartVal').textContent = fmtMs(tl.start).slice(0, 8);
    $('#tlEndVal').textContent = fmtMs(tl.end).slice(0, 8);
    const left = tl.start / tl.dur * 100;
    const width = Math.max(0.4, (tl.end - tl.start) / tl.dur * 100);
    $('#tlClipFill').style.left = left + '%';
    $('#tlClipFill').style.width = width + '%';
    $('#tlClipTip').textContent = `片段 ${((tl.end - tl.start) / 1000).toFixed(1)} 秒`;
  }
}

let tlPreviewSeq = 0;
async function refreshTlPreview() {
  if (!tl || $('#tlModal').classList.contains('hidden')) return;
  const seq = ++tlPreviewSeq;
  const token = tl;
  const ms = tl.mode === 'gif' ? tl.start : tl.pos;
  const v = $('#vid');
  let url = '', errText = '';
  try {
    await seekTo(v, ms);
    url = await grabFrame(v);
  } catch (e) { url = ''; }
  if (!url) {
    // mpv 截图失败 / canvas 被污染 / 未就绪：统一退回主进程 ffmpeg 抽帧
    const r = await window.idy.framePreview(token.id, ms).catch(() => null);
    if (r && r.dataUrl) url = r.dataUrl;
    else errText = (r && r.error === 'no-ffmpeg') ? '没检测到 ffmpeg：预览不可用，但仍可按时间保存' : '预览不可用';
  }
  if (seq !== tlPreviewSeq || tl !== token) return;   // 已切时间/关闭/换视频，旧帧不能覆盖
  if (url) {
    $('#tlImg').src = url;
    $('#tlImg').classList.remove('hidden');
    $('#tlEmpty').classList.add('hidden');
  } else if (errText) {
    $('#tlEmpty').textContent = errText;
  }
}

function queuePreview() {
  clearTimeout(tlTimer);
  tlTimer = setTimeout(refreshTlPreview, 120);
}

$('#tlRange').oninput = () => {
  if (!tl) return;
  tl.pos = Number($('#tlRange').value);
  paintTimeline();
  queuePreview();
};
$('#tlStart').oninput = () => {
  if (!tl) return;
  // 与结束点一致：最短 200ms、最长 30s，不能只限制结束滑块
  const min = Math.max(0, tl.end - 30000);
  const maxStart = Math.max(0, tl.end - 200);
  tl.start = Math.max(min, Math.min(Number($('#tlStart').value) || 0, maxStart));
  $('#tlStart').value = String(tl.start);
  paintTimeline();
  queuePreview();
};
$('#tlEnd').oninput = () => {
  if (!tl) return;
  tl.end = Math.max(Number($('#tlEnd').value) || 0, tl.start + 200);
  tl.end = Math.min(tl.end, tl.start + 30000, tl.dur);
  $('#tlEnd').value = String(tl.end);
  paintTimeline();
};
const tlStep = (dir) => {
  if (!tl) return;
  if (tl.mode === 'gif') {
    const span = Math.max(200, Math.min(30000, tl.end - tl.start));
    const ns = Math.max(0, Math.min(Math.max(0, tl.dur - span), tl.start + dir * 40));
    tl.start = ns;
    tl.end = Math.min(tl.dur, ns + span);
    $('#tlStart').value = String(tl.start);
    $('#tlEnd').value = String(tl.end);
  } else {
    tl.pos = Math.max(0, Math.min(tl.dur - 40, tl.pos + dir * 40));
    $('#tlRange').value = String(tl.pos);
  }
  paintTimeline();
  queuePreview();
};
$('#tlPrevFrame').onclick = () => tlStep(-1);
$('#tlNextFrame').onclick = () => tlStep(1);
function closeTimeline() {
  clearTimeout(tlTimer);
  tlPreviewSeq++;
  tl = null;
  $('#tlModal').classList.add('hidden');
  $('#tlImg').removeAttribute('src');
  if ($('#tlOk')) $('#tlOk').disabled = false;   // 生成/保存中途关掉，不能把按钮永久锁死
}
$('#tlClose').onclick = closeTimeline;
$('#tlCancel').onclick = closeTimeline;
$('#tlModal').onclick = (e) => { if (e.target === $('#tlModal')) closeTimeline(); };
$('#tlOk').onclick = async () => {
  if (!tl) return;
  const token = tl;
  const { mode, id, pos } = tl;
  const start = tl.start, end = tl.end;
  const btn = $('#tlOk');
  if (mode === 'gif') {
    if (btn.disabled) return;
    btn.disabled = true;
    $('#tlNote').textContent = '正在生成…';
    const r = await window.idy.gifRange(id, start, end).catch((e) => ({ error: e.message }));
    if (tl !== token) return;   // 期间关了或换了别的视频，别误关新弹窗
    btn.disabled = false;
    if (!r) return closeTimeline();
    if (r.error) { $('#tlNote').textContent = r.error === 'no-ffmpeg' ? '需要 ffmpeg：请把 ffmpeg 放进 PATH 或 D:\\ffmpeg\\bin' : '生成失败：' + r.error; return; }
    closeTimeline();
    toast('已生成 GIF：' + r.path);
    return;
  }
  if (btn.disabled) return;
  btn.disabled = true;
  $('#tlNote').textContent = '正在保存…';
  let saved = null;
  const v = $('#vid');
  try {
    await seekTo(v, pos);
    const data = await grabFrame(v, 'image/png');
    if (!data) throw new Error('empty-frame');
    saved = await window.idy.saveFrame(`${id}-${pos}ms`, data);
  } catch (e) {
    const r = await window.idy.saveFrameAt(id, pos).catch((x) => ({ error: x.message }));
    saved = r && r.path ? r : null;
    if (r && r.error && tl === token) $('#tlNote').textContent = r.error === 'no-ffmpeg' ? '需要 ffmpeg 才能按时间保存' : '保存失败：' + r.error;
  }
  if (tl !== token) {
    if (saved && saved.path) toast('已保存截帧：' + saved.path);
    return;
  }
  btn.disabled = false;
  if (saved && saved.path) { closeTimeline(); toast('已保存截帧：' + saved.path); }
  else if (!saved) { $('#tlNote').textContent = $('#tlNote').textContent || '已取消'; }
};

const videoInfoCache = new Map();

function biliBvOf(w) {
  const raw = String((w && (w.bvid || w.dyId || w.douyinId || '')) || '').trim();
  const m = /BV[0-9A-Za-z]{10}/.exec(raw);
  return m ? m[0] : '';
}

function fmtBiliTime(ts) {
  const d = new Date(Number(ts) || 0);
  if (!ts || Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function linkifyBili(text) {
  const s = String(text || '');
  const re = /(https?:\/\/[^\s<>"']+|\b(?:BV[0-9A-Za-z]{10}|av\d+)\b)/g;
  let out = '', last = 0, m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(last, m.index));
    const tok = m[0];
    const href = /^https?:\/\//i.test(tok) ? tok : ('https://www.bilibili.com/video/' + tok);
    out += '<a data-href="' + esc(href) + '" title="在浏览器打开：' + esc(href) + '">' + esc(tok) + '</a>';
    last = m.index + tok.length;
  }
  return out + esc(s.slice(last));
}

function loadVideoInfo(w) {
  const bv = biliBvOf(w);
  if (!bv || !window.idy.videoInfo) return;
  if (w._bili) return;
  const hit = videoInfoCache.get(bv);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
    w._bili = hit.data;
    renderPlayerInfo(w);
    return;
  }
  if (w._biliLoading) return;
  w._biliLoading = true;
  window.idy.videoInfo(bv).then((r) => {
    if (!r || !r.ok) return;
    videoInfoCache.set(bv, { at: Date.now(), data: r });
    if (!playerWork || playerWork.id !== w.id) return;
    playerWork._bili = r;
    if (!playerWork.biliMid && r.owner && r.owner.mid) playerWork.biliMid = r.owner.mid;
    renderPlayerInfo(playerWork);
  }).catch(() => { }).finally(() => { w._biliLoading = false; });
}

function updatePlayerQuality(w) {
  if (!w) return;
  const bits = [];
  const vid = $('#vid');
  // 老库/扫描入库的条目 width/height/quality_id 是空的，改用 mpv/播放器解出来的真实分辨率兜底
  const vw = Number(w.width) || Number(mpvSt && mpvSt.videoW) || Number(vid && vid.videoWidth) || 0;
  const vh = Number(w.height) || Number(mpvSt && mpvSt.videoH) || Number(vid && vid.videoHeight) || 0;
  const qMap = { 127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60', 112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };
  let q = w.qualityLabel || qMap[Number(w.qualityId) || 0] || '';
  if (!q && vh > 0) q = vh >= 4320 ? '8K' : vh >= 2160 ? '4K' : vh >= 1080 ? '1080P' : vh >= 720 ? '720P' : vh >= 480 ? '480P' : vh + 'P';
  const res = (vw && vh) ? vw + '×' + vh : '';
  if (q) bits.push(q);
  if (res && res !== q) bits.push(res);
  const audio = w.audioLabel || (w.audioCodec ? audioLabelFromCodecText(w.audioCodec) : '');
  const tag = $('#pQualityTag');
  if (tag) {
    const line = [q || res, audio ? '音质 ' + audio : ''].filter(Boolean).join(' · ');
    tag.textContent = line;
    tag.title = bits.concat(audio ? ['音质 ' + audio] : []).join(' · ');
    tag.classList.toggle('hidden', !!w.online || !line);
  }
  const qb = $('#qualityBtn');
  if (qb && w.online) {
    const label = w.qualityLabel || (w.height ? w.height + 'P' : '') || q || '自动';
    qb.textContent = label;
    qb.title = '当前画质：' + label + '，点击切换';
  }
}
function audioLabelFromCodecText(c) {
  const s = String(c || '').toLowerCase();
  if (/flac|alac|lpcm/.test(s)) return 'Hi-Res';
  if (/ec-3|eac3|ac-3/.test(s)) return '杜比全景声';
  if (/mp4a|aac/.test(s)) return 'AAC';
  return s ? s.toUpperCase() : '';
}

function vpSetStat(sel, n) {
  const el = $(sel);
  if (!el) return;
  el.textContent = (n === undefined || n === null || n === '' || Number.isNaN(Number(n))) ? '--' : fmtCount(Number(n));
}

function renderVpHeader(w) {
  const b = w._bili || {};
  const st = b.stat || {};
  const title = b.title || w.title || w.desc || '';
  const titleEl = $('#vpTitle');
  if (titleEl) { titleEl.textContent = title; titleEl.title = title; }
  vpSetStat('#vpViews', st.view !== undefined ? st.view : w.plays);
  vpSetStat('#vpDanmaku', st.danmaku !== undefined ? st.danmaku : (w.danmaku || w.dmCount));
  const pub = Number(b.pubdate || w.createdAt || w.dyCreatedAt || 0);
  const dateEl = $('#vpPubdate');
  if (dateEl) { dateEl.textContent = pub ? fmtBiliTime(pub) : ''; dateEl.classList.toggle('hidden', !pub); }
  const honors = Array.isArray(b.honor) ? b.honor : [];
  const honor = honors.find((h) => /排行/.test(h)) || honors[0] || '';
  const hb = $('#vpHonor');
  if (hb) {
    hb.textContent = honor;
    hb.dataset.honor = honors.join(' · ');
    hb.title = honors.length ? ('B站荣誉：' + honors.join(' / ')) : '';
    hb.classList.toggle('hidden', !honor);
  }
  const ai = String(b.aiText || '');
  const aiEl = $('#vpAi');
  if (aiEl) { aiEl.classList.toggle('hidden', !ai); $('#vpAiText').textContent = ai; }
  const cat = String(b.tname || '');
  const catEl = $('#vpCat');
  if (catEl) { catEl.classList.toggle('hidden', !cat); catEl.textContent = cat; }
}

function renderVpActions(w) {
  const b = w._bili || {};
  const st = b.stat || {};
  vpSetStat('#likeCount', st.like !== undefined ? st.like : w.likes);
  vpSetStat('#coinCount', st.coin !== undefined ? st.coin : w.coins);
  vpSetStat('#favCount', st.favorite !== undefined ? st.favorite : w.collects);
  vpSetStat('#shareCount', st.share !== undefined ? st.share : w.shares);
}

function renderVpDesc(w) {
  const b = w._bili || {};
  let raw = String(b.desc !== undefined ? b.desc : (w.desc || w.title || '')).trim();
  if (raw === '-' || raw === '无') raw = '';
  const descEl = $('#vpDescText');
  if (!descEl) return;
  descEl.innerHTML = raw ? linkifyBili(raw) : '';
  descEl.classList.remove('open');
  const toggle = $('#vpDescToggle');
  if (toggle) {
    const refresh = () => {
      const open = descEl.classList.contains('open');
      toggle.classList.toggle('hidden', !open && descEl.scrollHeight <= descEl.clientHeight + 3);
      toggle.textContent = open ? '收起' : '展开';
    };
    toggle.onclick = () => { descEl.classList.toggle('open'); refresh(); };
    requestAnimationFrame(refresh);
  }
  const tags = [];
  for (const t of (Array.isArray(b.tags) ? b.tags : [])) if (t && !tags.includes(t)) tags.push(String(t));
  if (!tags.length) {
    for (const t of ((b.dynamic || raw || '') + ' ' + (w.title || '')).match(/#[\u4e00-\u9fa5A-Za-z0-9_]+/g) || []) {
      const k = t.slice(1);
      if (k && !tags.includes(k)) tags.push(k);
    }
  }
  const tagBox = $('#vpTags');
  if (tagBox) {
    tagBox.innerHTML = tags.slice(0, 16).map((t) => '<button class="vp-tag" data-tag="' + esc(t) + '">' + esc(t) + '</button>').join('');
    $$('#vpTags .vp-tag').forEach((el) => el.onclick = () => {
      closePlayer();
      location.hash = '#/search?q=' + encodeURIComponent(el.dataset.tag || '');
    });
  }
  const cp = $('#vpCopyright');
  if (cp) {
    const note = b.noReprint ? '未经作者授权，禁止转载' : (b.copyright === 1 ? '自制稿件' : '');
    cp.textContent = note;
    cp.classList.toggle('hidden', !note);
  }
}

function renderVpOwner(w) {
  const box = $('#vpOwner');
  if (!box) return;
  const b = w._bili || {};
  const owner = b.owner || {};
  const name = owner.name || w.author || '';
  const mid = String(owner.mid || w.biliMid || '');
  const face = owner.face || '';
  const fans = Number(owner.fans) || 0;
  const dyn = String(b.dynamic || '').trim();
  if (!name && !mid) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const canLocal = !!(w.authorId && !w.remote);
  box.innerHTML = '<div class="vp-owner-av">' + (face ? '<img src="' + esc(face) + '" referrerpolicy="no-referrer" onerror="this.remove()">' : esc((name || 'U')[0])) + '</div>'
    + '<div class="vp-owner-main"><span class="vp-owner-name" id="vpOwnerName">' + esc(name) + '</span>'
    + '<div class="vp-owner-sub">' + [fans ? fmtCount(fans) + '粉丝' : '', mid ? 'UID ' + esc(mid) : ''].filter(Boolean).join(' · ') + '</div>'
    + (dyn ? '<div class="vp-owner-dyn">' + linkifyBili(dyn) + '</div>' : '') + '</div>'
    + '<div class="vp-owner-btns">' + (canLocal ? '<button class="vp-owner-main-btn" id="vpOwnerLocalBtn">进入UP主主页</button>' : '')
    + (mid ? '<button class="vp-owner-bili-btn" id="vpOwnerBiliBtn">B站空间</button>' : '') + '</div>';
  const goOwner = () => {
    if (canLocal) { closePlayer(); location.hash = '#/author/' + w.authorId; return; }
    if (mid) return window.idy.openExternal('https://space.bilibili.com/' + mid);
    toast('这条没有UP主信息');
  };
  const nm = $('#vpOwnerName'); if (nm) nm.onclick = goOwner;
  const lb = $('#vpOwnerLocalBtn'); if (lb) lb.onclick = goOwner;
  const bb = $('#vpOwnerBiliBtn'); if (bb) bb.onclick = () => { if (mid) window.idy.openExternal('https://space.bilibili.com/' + mid); };
}

function renderVpPages(w) {
  const box = $('#vpPages');
  if (!box) return;
  const b = w._bili || {};
  const pages = Array.isArray(b.pages) ? b.pages : [];
  if (pages.length <= 1) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  const cur = Number(w.cid || b.cid || 0);
  box.innerHTML = '<div class="vp-sec-title">视频选集 <span>' + pages.length + 'P</span></div><div class="vp-pages-list">'
    + pages.map((p) => '<button class="vp-page-item' + ((Number(p.cid) === cur) ? ' on' : '') + '" data-pcid="' + Number(p.cid) + '" data-ppage="' + Number(p.page) + '"><b>P' + Number(p.page) + '</b><span>' + esc(p.part || '') + '</span><em>' + fmtTime((Number(p.durationMs) || 0) / 1000) + '</em></button>').join('')
    + '</div>';
  $$('#vpPages .vp-page-item').forEach((el) => el.onclick = () => {
    const cid = Number(el.dataset.pcid) || 0;
    if (w.online) {
      if (!cid || cid === cur) return toast('正在播放这一P');
      w.cid = cid;
      w._resumeMs = 0;
      w._dmLoad = (w._dmLoad || 0) + 1;
      w._dmAttached = 0;
      w.dmFile = '';
      resolveOnlineWork(w);
    } else {
      toast('本地文件为当前分P' + (pages.length > 1 ? '，其他分P请在B站下载' : ''));
    }
  });
}

function renderVpStaff(w) {
  const box = $('#vpStaff');
  if (!box) return;
  const b = w._bili || {};
  const staff = Array.isArray(b.staff) ? b.staff.filter((s) => s && s.name) : [];
  if (!staff.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = '<div class="vp-sec-title">联合投稿 <span>' + staff.length + '人</span></div><div class="vp-staff-list">'
    + staff.map((s) => '<span class="vp-staff-item"><span class="avatar">' + (s.face ? '<img src="' + esc(s.face) + '" referrerpolicy="no-referrer" onerror="this.remove()">' : esc((s.name || 'U')[0])) + '</span><b>' + esc(s.name) + '</b>' + (s.role ? '<em>' + esc(s.role) + '</em>' : '') + '</span>').join('')
    + '</div>';
}

function renderPlayerInfo(w) {
  if (!w) return;
  renderVpHeader(w);
  updatePlayerQuality(w);
  updateOnlineControls(w);
  renderVpDesc(w);
  renderVpActions(w);
  renderVpOwner(w);
  renderVpPages(w);
  renderVpStaff(w);
  const dmBar = document.querySelector('.vp-dmbar');
  if (dmBar) dmBar.classList.remove('hidden');
  const watch = $('#vpWatching');
  if (watch) {
    const b = w._bili || {};
    const n = b.watching || '';
    watch.textContent = (w.online || b.ok) ? ((n || '--') + '人正在看') : '本地播放';
  }
  const commentBtn = $('#commentBtn');
  if (commentBtn) commentBtn.classList.add('hidden'); // 评论按需求不展示
  loadVideoInfo(w);
}

// 播放器不再自带搜索框（顶栏搜索栏已经是全局搜索），老 DOM 还在时仍可用
if ($('#pSearchInput')) {
  $('#pSearchInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = e.target.value.trim();
    if (!q) return;
    e.target.blur();
    closePlayer();
    location.hash = '#/search?q=' + encodeURIComponent(q);
  });
}
if ($('#pSearchBox')) $('#pSearchBox').onclick = () => { if ($('#pSearchInput')) $('#pSearchInput').focus(); };

let playerOpenSeq = 0;
let dmOn = true;
try { dmOn = localStorage.getItem('idy-dm-on') !== '0'; } catch { }
let dmToken = 0;
let onlineSwitchSeq = 0;

function updateOnlineControls(w) {
  if (!w) return;
  const isOnline = !!w.online;
  const qb = $('#qualityBtn'), ab = $('#onlineAudioBtn'), dm = $('#dmBtn'), lb = $('#audioBtn');
  if (qb) qb.classList.toggle('hidden', !isOnline);
  if (ab) {
    const has = isOnline && Array.isArray(w.audios) && w.audios.length > 0;
    ab.classList.toggle('hidden', !has);
    if (has) {
      ab.textContent = '音质 ' + (w.audioLabel || '默认');
      ab.title = '当前音质：' + (w.audioLabel || '默认') + '，点击切换';
    }
  }
  if (lb) lb.classList.toggle('hidden', isOnline);
  if (dm) {
    dm.classList.remove('hidden');
    dm.classList.toggle('on', dmOn);
    const ds = $('#dmBtnState');
    if (ds) ds.textContent = dmOn ? '✓' : '✕';
    dm.title = dmOn ? '关闭B站弹幕' : '开启B站弹幕';
  }
}

// 视频 file-loaded/元数据就绪后，把弹幕挂到当前播放内核（只挂一次）
async function mpvAttachDanmaku(w) {
  if (!w || !w.online || !w.dmFile || !w.dmLoaded) return;
  if (typeof mpvOn === 'undefined' || !mpvOn) return;
  const key = w._dmLoad || 0;
  if (!key) return;
  if (w._dmAttached === key) { try { await window.idy.mpv.subVisible(dmOn); } catch { } return; }
  w._dmAttached = key;
  const r = await window.idy.mpv.addSub(w.dmFile, 'B站弹幕').catch(() => ({ ok: false }));
  if (!playerWork || playerWork.id !== w.id) return;
  if (!r || !r.ok) { w._dmAttached = 0; return; }
  try { await window.idy.mpv.subVisible(dmOn); } catch { }
}

function loadOnlineDanmaku(w) {
  if (!w || !w.online || !w.cid) return;
  if (typeof mpvOn === 'undefined' || !mpvOn) return;
  const token = ++dmToken;
  window.idy.onlineDanmaku(w.cid, w.bvid).then((r) => {
    if (token !== dmToken || !playerWork || playerWork.id !== w.id) return;
    if (!r || !r.ok || !r.file) return;
    w.dmFile = r.file;
    w.dmCount = r.count || 0;
    mpvAttachDanmaku(w);
  }).catch(() => { });
}

// 在线画质/音质：B站风格右下角浮层（不用居中大弹窗；挂在 #pOv 内，mpv 浮层窗口同步克隆）
let vpMenuAnchor = '';
function vpMenuSyncOverlay() {
  try {
    if (typeof mpvOn !== 'undefined' && mpvOn && typeof mpvPushOverlay === 'function') mpvPushOverlay();
  } catch { }
}
function closeVpStreamMenu() {
  const m = $('#vpStreamMenu');
  if (!m || m.classList.contains('hidden')) return;
  m.classList.add('hidden');
  m.innerHTML = '';
  vpMenuAnchor = '';
  vpMenuSyncOverlay();
}
function openVpStreamMenu(title, anchorId, items, onPick) {
  const m = $('#vpStreamMenu');
  if (!m) return;
  // 再点同一个按钮 = 收起
  if (!m.classList.contains('hidden') && vpMenuAnchor === anchorId) { closeVpStreamMenu(); return; }
  vpMenuAnchor = anchorId;
  m.innerHTML = '<div class="vp-menu-head">' + esc(title) + '</div>' + items.map((it, i) =>
    `<button class="vp-mi${it.cur ? ' vp-mi-cur' : ''}" id="vpStreamItem${i}" data-i="${i}" role="menuitem">` +
    `<span class="vp-mi-main"><span class="vp-mi-title">${esc(it.title)}</span>` +
    (it.sub ? `<span class="vp-mi-sub">${esc(it.sub)}</span>` : '') + '</span>' +
    (it.cur ? '<span class="vp-mi-check">✓</span>' : '') + '</button>').join('');
  m.classList.remove('hidden');
  // 右边缘对齐触发按钮（画质/音质按钮），并限制在播放器画面内
  const pOv = $('#pOv'), btn = $('#' + anchorId);
  if (pOv && btn) {
    const pr = pOv.getBoundingClientRect(), br = btn.getBoundingClientRect();
    const mw = m.offsetWidth || 280;
    let right = Math.round(pr.right - br.right);
    right = Math.max(8, Math.min(right, Math.max(8, Math.round(pr.width - mw - 8))));
    m.style.right = right + 'px';
  }
  m.querySelectorAll('.vp-mi').forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      const idx = Number(el.dataset.i);
      closeVpStreamMenu();
      try { onPick(idx); } catch { }
    };
  });
  vpMenuSyncOverlay();
}
document.addEventListener('click', (e) => {
  const m = $('#vpStreamMenu');
  if (!m || m.classList.contains('hidden')) return;
  const t = e.target;
  if (t && t.closest && (t.closest('.vp-menu') || t.closest('#qualityBtn') || t.closest('#onlineAudioBtn'))) return;
  closeVpStreamMenu();
}, true);

function pickOnlineQuality() {
  const w = playerWork;
  if (!w || !w.online) return;
  const qs = Array.isArray(w.qualities) ? w.qualities : [];
  if (!qs.length) return toast('该视频没有可选画质');
  const items = qs.map((q) => ({
    title: q.label || ('画质 ' + q.id),
    sub: [(q.width && q.height) ? `${q.width}×${q.height}` : '', q.codec ? String(q.codec).toUpperCase() : '', q.bandwidth ? (q.bandwidth / 1e6).toFixed(1) + ' Mbps' : ''].filter(Boolean).join(' · '),
    cur: Number(q.id) === Number(w.qualityId),
  }));
  openVpStreamMenu('清晰度', 'qualityBtn', items, (i) => {
    const q = qs[i];
    if (!q || Number(q.id) === Number(w.qualityId)) return;
    switchOnlineStream({ qn: Number(q.id) });
  });
}

function pickOnlineAudio() {
  const w = playerWork;
  if (!w || !w.online) return;
  const as = Array.isArray(w.audios) ? w.audios : [];
  if (!as.length) return toast('该视频没有可选音质');
  const items = as.map((a) => ({
    title: a.label || '默认音质',
    sub: ['编号 ' + a.id, a.bandwidth ? Math.round(a.bandwidth / 1000) + ' Kbps' : '', a.codec ? String(a.codec).toUpperCase() : ''].filter(Boolean).join(' · '),
    cur: a.key === w.audioKey,
  }));
  openVpStreamMenu('音质', 'onlineAudioBtn', items, (i) => {
    const a = as[i];
    if (!a || a.key === w.audioKey) return;
    switchOnlineStream({ audioKey: a.key });
  });
}

// 在线播放中切换画质/音质：保持当前进度与暂停状态；纯换音质走 mpv 热替换，避免整段重载
async function switchOnlineStream(patch) {
  const cur = playerWork;
  if (!cur || !cur.online || !cur.bvid || !patch) return;
  if (patch.qn === undefined && patch.audioKey === undefined) return;
  const my = ++onlineSwitchSeq;
  const vid = $('#vid');
  const prevPos = Number(vid.currentTime) || 0;
  const wasPaused = !!vid.paused;
  toast('正在切换…');
  const opt = {
    qn: patch.qn !== undefined ? patch.qn : (cur.qualityId || 0),
    audioKey: patch.audioKey !== undefined ? patch.audioKey : (cur.audioKey || ''),
  };
  const r = await window.idy.onlineStream(cur.bvid, cur.cid, opt).catch((e) => ({ ok: false, error: e.message }));
  if (my !== onlineSwitchSeq || !playerWork || playerWork.id !== cur.id) return;
  if (!r || !r.ok) return toast('切换失败：' + ((r && r.error) || '未知错误'));
  if (patch.qn !== undefined) { try { localStorage.setItem('idy-online-qn', String(r.qualityId || patch.qn)); } catch { } }
  if (patch.audioKey !== undefined) { try { localStorage.setItem('idy-online-audio', String(r.audioKey || '')); } catch { } }
  const useMpv = typeof mpvOn !== 'undefined' && !!mpvOn;
  // 仅换音质且仍是同一路视频流：mpv 热替换外置音轨，画面不断、进度不丢
  if (useMpv && patch.audioKey !== undefined && patch.qn === undefined && r.videoUrl && cur.videoUrl && cur.audioUrl && r.audioUrl && r.videoUrl === cur.videoUrl) {
    const sw = await window.idy.mpv.swapAudio(r.audioUrl, '在线音轨').catch(() => ({ ok: false }));
    if (my !== onlineSwitchSeq || !playerWork || playerWork.id !== cur.id) return;
    if (sw && sw.ok) {
      Object.assign(cur, r, { media: cur.media, audioUrl: r.audioUrl });
      renderPlayerInfo(cur);
      updateOnlineControls(cur);
      toast('已切换音质：' + (cur.audioLabel || ''));
      return;
    }
  }
  const media = useMpv ? (r.videoUrl || r.progressiveUrl) : (r.progressiveUrl || r.videoUrl);
  if (!media) return toast('没有可用的播放地址');
  const hadDm = !!cur.dmFile;
  Object.assign(cur, r, { media, audioUrl: useMpv && r.videoUrl ? (r.audioUrl || '') : '' });
  cur._resumeMs = Math.round(prevPos * 1000);
  cur._dmLoad = (cur._dmLoad || 0) + 1;
  cur.dmLoaded = false;
  // mpv 重载时会把已有弹幕随 pendingSub 一起挂上，标记为已挂避免重复添加
  if (hadDm) cur._dmAttached = cur._dmLoad;
  renderPlayerInfo(cur);
  updateOnlineControls(cur);
  vid.src = media;
  const seekNative = () => {
    if (!playerWork || playerWork.id !== cur.id) return;
    try { vid.currentTime = prevPos; } catch { }
  };
  const onMeta = () => {
    if (!playerWork || playerWork.id !== cur.id) return;
    cur.dmLoaded = true;
    if (useMpv) mpvAttachDanmaku(cur);
    else {
      if (wasPaused) vid.pause(); else vid.play().catch(() => { });
    }
  };
  if (useMpv) {
    if (wasPaused) { try { vid.pause(); } catch { } }
    else { try { vid.play().catch(() => { }); } catch { } }
    // 重载后保持弹幕开关状态（mpv 的 sub-visibility 属性一般会保留，但重载后显式同步一次更稳）
    try { window.idy.mpv.subVisible(dmOn).catch(() => { }); } catch { }
    // mpv 的 startMs 会在 file-loaded 后精确跳转；元数据就绪后再兜底恢复弹幕挂载
    vid.addEventListener('loadedmetadata', onMeta, { once: true });
  } else {
    vid.addEventListener('loadedmetadata', () => { seekNative(); onMeta(); }, { once: true });
    setTimeout(() => { seekNative(); }, 250);
  }
  loadOnlineDanmaku(cur);
  toast('已切换：' + [cur.qualityLabel || '', cur.audioLabel || ''].filter(Boolean).join(' · '));
}

// 在线首页卡片：先换取流地址（DASH 视频+音频 / progressive 回退），再按普通播放流程打开
async function resolveOnlineWork(w, keepPos = false) {
  const seq = ++playerOpenSeq;
  toast('正在获取在线播放地址…');
  let prefQn = 0, prefAudio = '';
  try { prefQn = Number(localStorage.getItem('idy-online-qn') || 0) || 0; } catch { }
  try { prefAudio = localStorage.getItem('idy-online-audio') || ''; } catch { }
  const r = await window.idy.onlineStream(w.bvid, w.cid, { qn: prefQn, audioKey: prefAudio }).catch((e) => ({ ok: false, error: e.message }));
  if (seq !== playerOpenSeq) return;
  if (!r || !r.ok) {
    toast('在线播放失败：' + ((r && r.error) || '未知错误'));
    return;
  }
  const useMpv = typeof mpvOn !== 'undefined' && !!mpvOn;
  const media = useMpv ? (r.videoUrl || r.progressiveUrl) : (r.progressiveUrl || r.videoUrl);
  if (!media) { toast('没有可用的在线播放地址'); return; }
  const resolved = {
    ...w, ...r, remote: true, kind: 'video', online: true, dyId: w.bvid,
    media, audioUrl: useMpv && r.videoUrl ? (r.audioUrl || '') : '',
    durationMs: r.durationMs || w.durationMs || 0,
  };
  return openPlayer(resolved, keepPos, true);
}
function openPlayer(w, keepPos = false, refetched = false) {
  if (w && w.online && !w.media) return resolveOnlineWork(w, keepPos);
  const seq = ++playerOpenSeq;
  if (typeof stopHoverPreview === 'function') stopHoverPreview();
  if (playerWork && playerWork.id !== w.id) saveProgress(true);
  closeMore();
  closeVpStreamMenu();
  playerWork = w;
  if (!keepPos) playerQueue = playerQueue.length ? playerQueue : [w];
  $('#player').classList.remove('hidden');
  document.body.classList.add('playing');
  try { window.idy.playerWindow(true).catch(() => {}); } catch { }
  $('#queuePanel').classList.add('hidden');
  $('#dyJumpBtn').classList.toggle('hidden', !w.dyId);
  // 在线播放（点赞/收藏里还没下载的视频）没有本地文件，截帧/GIF/小窗都用不了
  $('#gifBtn').classList.toggle('hidden', !!w.remote);
  $('#shotBtn').classList.toggle('hidden', !!w.remote);
  for (const sel of ['#colBtn']) $(sel).classList.toggle('hidden', !!w.remote);
  $('#vid').playbackRate = 1;
  if ($('#speedBtn')) $('#speedBtn').textContent = '倍速';
  renderQueue();
  renderPlayerInfo(w);
  $('#player').scrollTop = 0;
  // 旧下载记录没存音轨编码：播放时探测一次本地文件并回显音质（AAC / 杜比 / Hi-Res）
  if (!w.remote && !w.audioCodec && w.id && window.idy.probeAudio) {
    window.idy.probeAudio(w.id).then((r) => {
      if (!r || !r.codec || !playerWork || playerWork.id !== w.id) return;
      playerWork.audioCodec = r.codec;
      playerWork.audioLabel = r.label;
      updatePlayerQuality(playerWork);
    }).catch(() => { });
  }
  $('#likeBtn').classList.remove('on');
  if (!w.remote) window.idy.isLiked(w.id).then((v) => { if (playerWork && playerWork.id === w.id) $('#likeBtn').classList.toggle('on', v); }).catch(() => {});
  $('#favBtn').classList.toggle('on', false);
  $('#coinBtn').classList.remove('on');
  $('#vid').classList.remove('hidden');
  $('#miniBtn').classList.toggle('hidden', !!w.remote);
  $('.p-controls').style.display = 'flex';

  if (w.online) {
    w._dmLoad = (w._dmLoad || 0) + 1;
    w.dmLoaded = false;
  }
  $('#vid').src = w.media;
  if (w.online) {
    const dmReady = () => {
      if (!playerWork || playerWork.id !== w.id) return;
      w.dmLoaded = true;
      mpvAttachDanmaku(w);
    };
    $('#vid').addEventListener('loadedmetadata', dmReady, { once: true });
    loadOnlineDanmaku(w);
  }
  $('#vid').currentTime = 0;
  if ($('#seek')) $('#seek').value = '0';
  if (typeof vpUpdateProgress === 'function') vpUpdateProgress(0);
  if ($('#curTime')) $('#curTime').textContent = '00:00';
  if ($('#durTime')) $('#durTime').textContent = '00:00';
  const startMuted = savedMuted();
  setVolume(savedVolume(), true);
  $('#vid').muted = startMuted;
  $('#muteBtn').textContent = startMuted ? '🔇' : '🔊';
  if (!w.remote) window.idy.watch(w.id).then((st) => {
    if (!st || !st.pos_ms || st.finished) return;
    if (!playerWork || playerWork.id !== w.id) return;
    const seekResume = () => {
      if (!playerWork || playerWork.id !== w.id) return;
      try { $('#vid').currentTime = st.pos_ms / 1000; } catch { }
    };
    if ($('#vid').readyState >= 1) seekResume();
    else $('#vid').addEventListener('loadedmetadata', seekResume, { once: true });
    toast('已恢复上次进度 ' + fmtTime(st.pos_ms / 1000));
  }).catch(() => {});
  $('#vid').play().catch(() => {
    if (playerWork && playerWork.id === w.id && !$('#player').classList.contains('hidden')) toast('点击播放开始');
  });
  // 播完自动下一条，尊重设置里的自动连播开关
  $('#vid').onended = () => {
    saveProgress(true);
    if (AUTOPLAY) switchWork(1);
  };
  $('#vid').onerror = async () => {
    if (!playerWork || playerWork.kind !== 'video' || transcoding) return;
    // 在线播放（B站直链）失败：链接过期或防盗链，直接丢给浏览器
    if (playerWork.remote) {
      window.idy.openExternal('https://www.bilibili.com/' + (playerWork.dyId ? 'video/' + playerWork.dyId : ''));
      return toast('这条在线地址播不了，已用浏览器打开');
    }
    const w = playerWork;
    transcoding = true;
    toast('该编码内置播放器不支持，正在用 ffmpeg 转码…');
    const r = await window.idy.transcode(w.id).catch((e) => ({ error: e.message }));
    transcoding = false;
    if (!r || !r.url) return toast('转码失败：' + ((r && r.error) || '未找到 ffmpeg'));
    if (!playerWork || playerWork.id !== w.id) return;
    const v = $('#vid');
    const pos = v.currentTime || 0;
    v.src = r.url;
    v.addEventListener('loadedmetadata', () => { try { v.currentTime = pos; } catch { } }, { once: true });
    v.play().catch(() => { });
    toast('已转码为 H.264，可正常播放');
  };
  if (!w.remote) window.idy.isFav(w.id).then((v) => { if (playerWork && playerWork.id === w.id) $('#favBtn').classList.toggle('on', v); }).catch(() => {});
}

function closePlayer() {
  playerOpenSeq++;
  onlineSwitchSeq++;
  dmToken++;
  closeVpStreamMenu();
  saveQueueLS();
  // mpv 原生画面/浮层是独立窗口，关闭播放器时必须显式隐藏，否则残留的 mpv-ov 状态会把后续右键菜单送到已关闭的浮层
  try { if (typeof closeCtx === 'function') closeCtx(); } catch { }
  try { if (typeof mpvOverlayMode === 'function') mpvOverlayMode(false); } catch { }
  try { if (typeof mpvHide === 'function') mpvHide(true); } catch { }
  const v = $('#vid');
  v.pause();
  if (playerWork && playerWork.kind === 'video') saveProgress(true);
  $('#player').classList.add('hidden');
  $('#player').scrollTop = 0;
  $('#queuePanel').classList.add('hidden');
  document.body.classList.remove('playing', 'mpv-ov');
  try { window.idy.playerWindow(false).catch(() => {}); } catch { }
  playerWork = null;
  playerQueue = [];
  $('#vid').removeAttribute('src');
  $('#vid').load();
}

if ($('#qualityBtn')) $('#qualityBtn').onclick = () => pickOnlineQuality();
if ($('#onlineAudioBtn')) $('#onlineAudioBtn').onclick = () => pickOnlineAudio();
if ($('#dmBtn')) $('#dmBtn').onclick = () => {
  dmOn = !dmOn;
  try { localStorage.setItem('idy-dm-on', dmOn ? '1' : '0'); } catch { }
  if (playerWork) updateOnlineControls(playerWork);
  if (typeof mpvOn !== 'undefined' && mpvOn) {
    window.idy.mpv.subVisible(dmOn).catch(() => { });
    toast(dmOn ? '已开启弹幕' : '已关闭弹幕');
  } else {
    toast('当前播放模式不支持弹幕');
  }
};
if ($('#dmRule')) $('#dmRule').onclick = () => window.idy.openExternal('https://www.bilibili.com/blackboard/danmaku-rule.html');
if ($('#dmInput')) $('#dmInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#dmSend')?.click(); } });
if ($('#dmSend')) $('#dmSend').onclick = () => {
  const inp = $('#dmInput');
  const txt = String((inp && inp.value) || '').trim();
  if (!txt) { toast('先写点弹幕内容吧'); if (inp) inp.focus(); return; }
  if (inp) inp.value = '';
  toast('当前仅支持展示B站弹幕，发送请前往B站');
};
if ($('#dmSetBtn')) $('#dmSetBtn').onclick = async () => {
  const i = await pickModal('弹幕设置', [
    { title: '关闭弹幕' + (dmOn ? '（当前开）' : ''), sub: '切换弹幕显示开关' },
    { title: '开启弹幕' + (!dmOn ? '（当前关）' : ''), sub: '切换弹幕显示开关' },
    { title: 'B站弹幕礼仪', sub: '在浏览器打开弹幕礼仪说明' },
  ]);
  if (i === 0) { if (dmOn && $('#dmBtn')) $('#dmBtn').click(); }
  else if (i === 1) { if (!dmOn && $('#dmBtn')) $('#dmBtn').click(); }
  else if (i === 2) window.idy.openExternal('https://www.bilibili.com/blackboard/danmaku-rule.html');
};
if ($('#vpHonor')) $('#vpHonor').onclick = () => {
  const h = ($('#vpHonor').dataset.honor || '').trim();
  if (!h) return;
  if (/排行/.test(h)) window.idy.openExternal('https://www.bilibili.com/v/popular/rank/all');
  else toast(h);
};
const vpLinkOpen = (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[data-href]') : null;
  if (!a) return;
  e.preventDefault();
  window.idy.openExternal(a.dataset.href);
};
if ($('#vpDescText')) $('#vpDescText').onclick = vpLinkOpen;
if ($('#vpExtra')) $('#vpExtra').onclick = vpLinkOpen;
if ($('#nextBtn')) $('#nextBtn').onclick = () => switchWork(1);
if ($('#settingsBtn')) $('#settingsBtn').onclick = () => $('#moreBtn')?.click();
if ($('#wideBtn')) $('#wideBtn').onclick = () => {
  const p = $('#player');
  if (!p) return;
  const on = p.classList.toggle('vp-wide');
  toast(on ? '已切换宽屏模式' : '已退出宽屏模式');
};
if ($('#reportBtn')) $('#reportBtn').onclick = () => {
  if (!playerWork) return;
  const bv = biliBvOf(playerWork);
  if (!bv) return toast('仅B站稿件支持举报');
  window.idy.openExternal('https://www.bilibili.com/video/' + bv);
  toast('已打开B站原视频，请使用页面内举报入口');
};
if ($('#noteBtn')) $('#noteBtn').onclick = async () => {
  if (!playerWork) return;
  const key = 'idy-note-' + (biliBvOf(playerWork) || playerWork.id);
  let old = '';
  try { old = localStorage.getItem(key) || ''; } catch { }
  const val = await askText('记笔记', { multiline: true, value: old, placeholder: '记录这一条的重点、时间点或灵感…', hint: '保存在本机 · Ctrl+Enter 保存' });
  if (val === null) return;
  try { if (val) localStorage.setItem(key, val); else localStorage.removeItem(key); } catch { }
  $('#noteBtn')?.classList.toggle('on', !!val);
  toast(val ? '笔记已保存' : '笔记已清空');
};
if ($('#coinBtn')) $('#coinBtn').onclick = () => {
  const btn = $('#coinBtn');
  if (!btn || !playerWork) return;
  const on = btn.classList.toggle('on');
  const b = playerWork._bili || {};
  const base = Number((b.stat && b.stat.coin !== undefined) ? b.stat.coin : (playerWork.coins || 0));
  vpSetStat('#coinCount', base + (on ? 1 : 0));
  toast(on ? '已投币（本机标记）' : '已取消投币');
};

// 进度不再每秒写库：内存里攒着，5 秒或切条/暂停/退出时落一次
let pendingWatch = null;
let watchTimer = 0;
function flushWatch() {
  clearTimeout(watchTimer);
  watchTimer = 0;
  const p = pendingWatch;
  pendingWatch = null;
  if (!p) return;
  window.idy.saveWatch(p.id, p.pos, p.dur, p.done).catch(() => { });
}
function saveProgress(force = false) {
  if (!playerWork || playerWork.remote || playerWork.kind !== 'video') return;
  const v = $('#vid');
  if (!v.duration) return;
  const now = Date.now();
  if (!force && now - saveAt < 1000) return;
  saveAt = now;
  pendingWatch = { id: playerWork.id, pos: v.currentTime * 1000, dur: v.duration * 1000, done: !!v.ended };
  if (force) flushWatch();
  else if (!watchTimer) watchTimer = setTimeout(flushWatch, 5000);
}
window.addEventListener('beforeunload', flushWatch);

