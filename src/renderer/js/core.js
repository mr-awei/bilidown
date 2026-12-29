'use strict';

// 全局状态、格式化工具、卡片模板、列表页悬停预览
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// B 站标题可能夹带 \b / \r 等 C0 控制字符，直接进 innerHTML 会渲染成 □ 或干扰排版；
// 列表标题只作单行展示，统一替换为空格并压掉连续空白
function cleanTitleText(s) {
  return String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
}
// 多P稿件聚合后只显示主标题：去掉文件名里的 _P{n} 与标题里的 " P{n} 分P名" 后缀
function stripPartSuffix(s) {
  return String(s ?? '')
    .replace(/\s*_\s*P\d+\s*$/i, '')
    .replace(/\s+P\d+(?:\s+.*)?$/i, '')
    .trim();
}
// 多选批量操作展开到同一稿件的所有本地分P，避免只处理代表分P
function expandPartIds(ids) {
  const out = new Set();
  for (const id of (Array.isArray(ids) ? ids : [])) {
    out.add(id);
    const el = document.querySelector(`.card[data-work="${String(id).replace(/["\\]/g, '')}"]`);
    const more = el && el.dataset.partIds;
    if (more) for (const p of String(more).split(',')) if (p) out.add(p);
  }
  return [...out];
}

let STATE = { stats: {}, scanning: false, sourceRoot: '', dataDir: '', autoplay: true };
let AUTOPLAY = true;
let renderSeq = 0;
let ROUTE_EPOCH = 0;
const routeAlive = (epoch) => epoch === ROUTE_EPOCH;
let feed = null;
let paged = null;      // 收藏/历史/搜索/UP主用到的分批列表，换页要销毁
let playerWork = null;
let playerQueue = [];
let pageQueue = [];   // 当前页面渲染出的视频顺序，搜索/收藏页没有 feed 时靠它连播
let saveAt = 0;
let autoScan = false;
let searchHistOpen = false;
const TASKS = new Map();

// 全局平滑滚轮：所有页面/弹层共用一个 rAF 缓动，避免滚轮一格一格硬跳
const SMOOTH_SCROLL = new WeakMap();
function findScrollHost(target) {
  let el = target && target.nodeType === 1 ? target : (target && target.parentElement);
  while (el && el !== document.body && el !== document.documentElement) {
    const cs = getComputedStyle(el);
    const oy = cs.overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1) return el;
    el = el.parentElement;
  }
  return null;
}
function smoothScrollBy(el, delta) {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  let st = SMOOTH_SCROLL.get(el);
  if (!st) { st = { target: el.scrollTop, raf: 0, last: el.scrollTop }; SMOOTH_SCROLL.set(el, st); }
  if (!st.raf) { st.target = el.scrollTop; st.last = el.scrollTop; }
  st.target = Math.max(0, Math.min(max, st.target + delta));
  if (st.raf) return;
  const step = () => {
    // 外部改了滚动位置（切页、键盘、拖滚动条）就立刻停手，避免把页面又拽回去
    if (Math.abs(el.scrollTop - st.last) > 2) { st.raf = 0; SMOOTH_SCROLL.delete(el); return; }
    const diff = st.target - el.scrollTop;
    if (Math.abs(diff) < 0.6) { el.scrollTop = st.target; st.raf = 0; st.last = el.scrollTop; return; }
    const move = diff * 0.28;
    el.scrollTop += Math.abs(move) < 1 ? Math.sign(diff) : move;
    st.last = el.scrollTop;
    st.raf = requestAnimationFrame(step);
  };
  st.raf = requestAnimationFrame(step);
}
window.addEventListener('wheel', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.shiftKey) return;
  if (document.fullscreenElement) return; // 全屏播放器滚轮是调音量，由播放页自己处理
  const t = e.target;
  if (t && t.closest && t.closest('input,textarea,select,[contenteditable="true"]')) return;
  let dy = Number(e.deltaY) || 0;
  if (e.deltaMode === 1) dy *= 40;
  else if (e.deltaMode === 2) dy *= 800;
  // 触控板细步长交给原生滚动；鼠标滚轮（一格约 100）走缓动
  if (Math.abs(dy) < 30 || Math.abs(e.deltaX || 0) > Math.abs(dy)) return;
  const host = findScrollHost(t);
  if (!host) return;
  const max = host.scrollHeight - host.clientHeight;
  if ((dy > 0 && host.scrollTop >= max - 1) || (dy < 0 && host.scrollTop <= 1)) return;
  e.preventDefault();
  smoothScrollBy(host, dy);
}, { passive: false });

// 换页清理：页面自己注册的事件退订 / 定时器 / 全局监听，离开路由时统一执行一次
const LEAVE_CLEANUPS = [];
function onLeave(fn) { if (typeof fn === 'function') LEAVE_CLEANUPS.push(fn); }
function runLeaveCleanups() {
  while (LEAVE_CLEANUPS.length) {
    try { LEAVE_CLEANUPS.pop()(); } catch { /* 单项清理失败不影响其它 */ }
  }
}

// 全局状态的唯一刷新入口：页面改完数据只调这里，不要再各写一遍 window.idy.state()
async function refreshState() {
  try { STATE = await window.idy.state(); } catch { /* 取不到就沿用旧状态 */ }
  return STATE;
}

const DENSITY_KEY = 'idy-density';
function density() { return localStorage.getItem(DENSITY_KEY) || 'std'; }
function setDensity(v) { localStorage.setItem(DENSITY_KEY, v); }
function setDensityUI() {
  $$('[data-density]').forEach((b) => b.classList.toggle('on', b.dataset.density === density()));
}
// v2：默认横版 16:9（旧 key 是默认竖版时期留下的，直接弃用）
const CARD_SHAPE_KEY = 'idy-card-shape-v2';
function cardShape() { return localStorage.getItem(CARD_SHAPE_KEY) === 'portrait' ? 'portrait' : 'landscape'; }
function applyCardShape() {
  const shape = cardShape();
  document.documentElement.dataset.cardShape = shape;
  const b = $('#cardShapeBtn');
  if (b) b.title = shape === 'landscape' ? '列表卡片：横版 16:9（点击切竖版）' : '列表卡片：竖版 3:4（点击切横版）';
  return shape;
}
function toggleCardShape() {
  const next = cardShape() === 'landscape' ? 'portrait' : 'landscape';
  localStorage.setItem(CARD_SHAPE_KEY, next);
  applyCardShape();
  if (typeof feed !== 'undefined' && feed) feed.layout();
  toast(next === 'landscape' ? '列表卡片已切为横版 16:9' : '列表卡片已切为竖版 3:4');
}

function fmtCount(n) {
  n = Number(n || 0);
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
function fmtDur(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function fmtTime(sec) {
  if (!Number.isFinite(sec)) return '00:00';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function fmtBytes(b) {
  b = Number(b || 0);
  if (b >= 1e12) return (b / 1e12).toFixed(2) + ' TB';
  if (b >= 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(0) + ' MB';
  return (b / 1e3).toFixed(0) + ' KB';
}
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtYmd(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2400);
}
function copyText(t, okMsg = '已复制') {
  const text = String(t || '');
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    document.body.removeChild(ta);
    toast(ok ? okMsg : '复制失败，请手动复制');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast(okMsg)).catch(fallback);
  } else fallback();
}
function avatarHTML(name, cls = '', id = '') {
  const ch = esc((name || '?').slice(0, 1));
  return `<div class="avatar ${cls}">${id ? `<img src="idy://avatar/${esc(id)}" onerror="this.remove()">` : ch}</div>`;
}
function authorAvatar(authorId) {
  return authorId ? `idy://avatar/${authorId}` : '';
}

// 二级页面（UP主主页 / B站列表 / 搜索 / 回收站…）返回按钮统一走这里：
// 有上一页就原路退回，没有就回落到所属父级，避免点「返回」直接把应用退掉
const ROUTE_PARENT = {
  '#/author': '#/authors', '#/collect-author': '#/collect', '#/mix': '#/collections', '#/col': '#/collections',
  '#/search': '#/home', '#/dy': '#/me', '#/trash': '#/settings',
  '#/repair': '#/me', '#/storage': '#/settings', '#/source': '#/settings',
  '#/logs': '#/health', '#/dashboard': '#/health',
};
function parentRoute(hash = location.hash || '#/home') {
  const head = hash.split('?')[0].split('/').slice(0, 2).join('/');
  return ROUTE_PARENT[head] || '#/home';
}
// 内部路由返回栈：不依赖 history.length（Electron 初始历史会让 history.back 退到未预期页面）
const NAV_TRAIL = [];
let lastNavHash = '';
let navSkipPush = false;
function noteRouteHash() {
  const cur = location.hash || '#/home';
  if (!navSkipPush && lastNavHash && lastNavHash !== cur) {
    if (NAV_TRAIL[NAV_TRAIL.length - 1] !== lastNavHash) NAV_TRAIL.push(lastNavHash);
    if (NAV_TRAIL.length > 60) NAV_TRAIL.shift();
  }
  navSkipPush = false;
  lastNavHash = cur;
}
function goBack() {
  const cur = location.hash || '#/home';
  while (NAV_TRAIL.length && NAV_TRAIL[NAV_TRAIL.length - 1] === cur) NAV_TRAIL.pop();
  const prev = NAV_TRAIL.pop();
  const target = (prev && prev !== cur) ? prev : parentRoute();
  if (target && target !== cur) {
    navSkipPush = true;
    location.hash = target;
  }
}

let HY = '';
function hy(s) {
  const e = esc(s);
  if (!HY) return e;
  const q = esc(HY).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return e.replace(new RegExp(q, 'gi'), (m) => `<mark class="hl">${m}</mark>`);
}
function cardHTML(w) {
  const multiParts = Number(w.partCount) > 1 && Array.isArray(w.partIds) && w.partIds.length > 1;
  const badge = (w.mixId ? '<span class="badge mix">合集</span>' : '')
    + (multiParts ? `<span class="badge part">${w.partIds.length} 分P</span>` : '')
    + (w.staged ? `<span class="badge ${w.localId ? 'local' : 'staged'}">${w.localId ? '已下载' : '未下载'}</span>` : '')
    + (w.staged && w.skipped && !w.localId ? '<span class="badge part">主动跳过</span>' : '');
  const pin = w.pinned ? '<span class="badge pin">置顶</span>' : '';
  const rawText = cleanTitleText(w.desc || w.title);
  // _P{n} 是本地文件后缀，任何卡片都不该显示；多P聚合时再去掉 " P{n} 分P名"
  const baseText = multiParts ? stripPartSuffix(rawText) : rawText.replace(/\s*_\s*P\d+\s*$/i, '');
  const text = cleanTitleText(baseText) || '无标题';
  const plays = w.plays > 0 ? `<span class="cstat"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7L8 5Z"/></svg>${fmtCount(w.plays)}</span>` : '';
  const likes = w.likes > 0 ? `<span class="cstat lk"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M12 20s-7-4.4-7-9.3c0-2.5 2-4.4 4.3-4.4 1.4 0 2.4.7 2.7 1.5.3-.8 1.3-1.5 2.7-1.5 2.3 0 4.3 1.9 4.3 4.4 0 4.9-7 9.3-7 9.3Z"/></svg>${fmtCount(w.likes)}</span>` : '';
  const coverSrc = /^https?:\/\//i.test(String(w.cover || '')) ? w.cover : (/^idy:/.test(String(w.cover || '')) ? w.cover : 'idy://thumb/' + w.id);
  const authorEl = (w.online || w.biliMid)
    ? `<span class="up-author" data-bili-mid="${w.biliMid || ''}">${hy(w.author || '未知UP主')}</span>`
    : `<span class="up-author" data-author="${w.authorId}">${hy(w.author)}</span>`;
  const durEl = w.durationMs > 0 ? `<span class="dur">${fmtDur(w.durationMs)}</span>` : '';
  return `<div class="card" data-work="${w.id}" data-kind="${w.kind || 'video'}" data-dy="${w.dyId || w.bvid || ''}"${multiParts ? ` data-part-ids="${esc(w.partIds.join(','))}"` : ''}${w.staged ? ` data-staged="1" data-bvid="${esc(w.bvid || '')}" data-cid="${Number(w.cid) || 0}" data-local-id="${esc(w.localId || '')}"` : ''}>
    <div class="cover">
      <div class="ph">▶</div>
      <img src="${esc(coverSrc)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onload="this.previousElementSibling.style.display='none'" onerror="this.style.display='none'">
      <div class="cov-top">${badge}${pin}</div>
      <div class="cov-bot">${plays}${likes}${durEl}</div>
      <button class="card-check" type="button" title="选择" aria-label="选择"></button>
    </div>
    <div class="card-info">
      <div class="card-desc" data-text="${esc(text)}">${hy(text)}</div>
      <div class="card-author"><span class="up">UP</span>${authorEl}<span class="date">· ${fmtDate(w.createdAt)}</span></div>
    </div>
  </div>`;
}

/* ---------- 列表页悬停无声预览 ---------- */
// 鼠标停 400ms 才起播，同一时刻只留一个预览，滚走/移开/换页立刻销毁
const HOVER = { timer: 0, el: null, card: null, seq: 0 };
function stopHoverPreview() {
  clearTimeout(HOVER.timer);
  HOVER.timer = 0;
  HOVER.seq++;
  if (HOVER.el) {
    try { HOVER.el.pause(); } catch { }
    HOVER.el.removeAttribute('src');
    HOVER.el.remove();
  }
  HOVER.el = null;
  if (HOVER.card) HOVER.card.classList.remove('hovering');
  HOVER.card = null;
}
function startHoverPreview(card) {
  if (HOVER.card === card) return;
  stopHoverPreview();
  const id = card.dataset.work;
  if (!id || card.dataset.kind !== 'video') return;
  HOVER.card = card;
  HOVER.timer = setTimeout(async () => {
    HOVER.timer = 0;
    if (HOVER.card !== card || !card.isConnected) return;
    const cover = card.querySelector('.cover');
    if (!cover) return;
    const localId = String(card.dataset.localId || '');
    const staged = card.dataset.staged === '1';
    const seq = ++HOVER.seq;
    let src = localId ? 'idy://media/' + localId : 'idy://media/' + id;
    if (staged && !localId) {
      const bvid = String(card.dataset.bvid || ''), cid = Number(card.dataset.cid) || 0;
      if (!bvid || !window.idy || !window.idy.onlineStream) return;
      const r = await window.idy.onlineStream(bvid, cid, { qn: 32 }).catch(() => null);
      if (seq !== HOVER.seq || HOVER.card !== card || !card.isConnected) return;
      src = (r && r.ok && (r.progressiveUrl || r.videoUrl)) || '';
      if (!src) return;
    }
    if (seq !== HOVER.seq || HOVER.card !== card || !card.isConnected) return;
    const v = document.createElement('video');
    v.className = 'card-preview';
    v.muted = true;
    v.defaultMuted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = src;
    cover.appendChild(v);
    HOVER.el = v;
    card.classList.add('hovering');
    v.play().catch(() => { });
  }, 400);
}
document.addEventListener('mouseover', (e) => {
  const card = e.target && e.target.closest ? e.target.closest('.card[data-work]') : null;
  if (card) startHoverPreview(card);
});
document.addEventListener('mouseout', (e) => {
  const card = e.target && e.target.closest ? e.target.closest('.card[data-work]') : null;
  if (!card || HOVER.card !== card) return;
  const to = e.relatedTarget;
  if (to && card.contains(to)) return;
  stopHoverPreview();
});
window.addEventListener('scroll', stopHoverPreview, true);

async function loadWorksPage(opt, offset, limit) {
  if (opt.mode === 'featured') return window.idy.featured(limit, offset);
  // isSelected 是渲染层回调，不能透传进 IPC：函数无法跨进程结构化克隆，会直接抛
  // "An object could not be cloned."，导致整个作者页/合集页信息流加载失败
  const { isSelected, ...params } = opt || {};
  return window.idy.works({ ...params, offset, limit });
}

