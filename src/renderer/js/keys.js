'use strict';

// 快捷键定义与分发、帮助面板
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
const KEY_DEFS = [
  { id: 'help', label: '快捷键面板', def: '?' },
  { id: 'play', label: '播放 / 暂停', def: ' ' },
  { id: 'seekBack', label: '后退 5 秒', def: 'ArrowLeft' },
  { id: 'seekFwd', label: '前进 5 秒', def: 'ArrowRight' },
  { id: 'speedDown', label: '减速 0.1x', def: 'z' },
  { id: 'speedReset', label: '正常速度 1.0x', def: 'x' },
  { id: 'speedUp', label: '加速 0.1x', def: 'c' },
  { id: 'frameBack', label: '上一帧', def: 'd' },
  { id: 'frameFwd', label: '下一帧', def: 'f' },
  { id: 'volUp', label: '音量 +5%', def: 'ArrowUp' },
  { id: 'volDown', label: '音量 -5%', def: 'ArrowDown' },
  { id: 'mute', label: '静音切换', def: 'm' },
  { id: 'speed', label: '循环倍速', def: 's' },
  { id: 'full', label: '全屏', def: 'Enter' },
  { id: 'collect', label: '加入合集 / 标签', def: 'b' },
  { id: 'nextWork', label: '下一条', def: 'PageDown' },
  { id: 'prevWork', label: '上一条', def: 'PageUp' },
  { id: 'focusSearch', label: '聚焦搜索框', def: '/' },
  { id: 'jumpNext', label: '下一条（备用键）', def: 'j' },
  { id: 'jumpPrev', label: '上一条（备用键）', def: 'k' },
  { id: 'close', label: '关闭播放器 / 弹层', def: 'Escape' },
];
function keyStore() { try { return JSON.parse(localStorage.getItem('idy-keys') || '{}') || {}; } catch { return {}; } }
function keyBind(id) {
  const m = keyStore();
  const d = KEY_DEFS.find((x) => x.id === id);
  return m[id] !== undefined ? m[id] : (d ? d.def : '');
}
function keySet(id, key) {
  const m = keyStore();
  m[id] = key;
  try { localStorage.setItem('idy-keys', JSON.stringify(m)); } catch { }
}
function keyLabel(k) {
  return ({ ' ': '空格', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc' })[k] || k;
}
const KEY_ACTIONS = {
  help: () => showHelp(),
  play: () => { if (playerWork) $('#playBtn').click(); },
  seekBack: () => { if (playerWork) $('#vid').currentTime -= 5; },
  seekFwd: () => { if (playerWork) $('#vid').currentTime += 5; },
  speedDown: () => nudgeSpeed(-0.1),
  speedReset: () => setPlaybackRate(1),
  speedUp: () => nudgeSpeed(0.1),
  frameBack: () => (tl ? tlStep(-1) : stepFrame(-1)),
  frameFwd: () => (tl ? tlStep(1) : stepFrame(1)),
  volUp: () => setVolume(savedVolume() + 0.05),
  volDown: () => setVolume(savedVolume() - 0.05),
  mute: () => $('#muteBtn').click(),
  speed: () => cycleSpeed(),
  full: () => $('#fullBtn').click(),
  collect: () => playerWork && openCollectionPicker(playerWork.id),
  nextWork: () => switchWork(1),
  prevWork: () => switchWork(-1),
  focusSearch: () => { const i = $('#searchInput'); if (i) { i.focus(); i.select(); } },
  jumpNext: () => switchWork(1),
  jumpPrev: () => switchWork(-1),
  close: () => closePlayer(),
};
// Esc 分层关闭：先关最上层弹层，没有弹层再关播放器
function closeTopLayer() {
  // 采集总结弹窗必须由用户手动确认，Esc 不关闭也不穿透到播放器
  if ($('#collectDoneModal') && !$('#collectDoneModal').classList.contains('hidden')) return true;
  for (const sel of ['#inputModal', '#tlModal', '#commentModal', '#pickModal', '#helpModal', '#taskDrawer']) {
    const el = $(sel);
    if (el && !el.classList.contains('hidden')) {
      if (sel === '#tlModal') { closeTimeline(); return true; }
      if (sel === '#commentModal') { const b = $('#cmClose'); if (b) b.click(); else el.classList.add('hidden'); return true; }
      if (sel === '#pickModal') { const b = $('#pickClose'); if (b) b.click(); else el.classList.add('hidden'); return true; }
      if (sel === '#inputModal') { const b = $('#inputCancel'); if (b) b.click(); else el.classList.add('hidden'); return true; }
      el.classList.add('hidden');
      return true;
    }
  }
  return false;
}
function modalOpen() {
  // 弹窗/抽屉打开时快捷键不能穿透到后面的播放器；采集总结必须手动确认
  for (const sel of ['#collectDoneModal', '#inputModal', '#tlModal', '#commentModal', '#pickModal', '#helpModal']) {
    const el = $(sel);
    if (el && !el.classList.contains('hidden')) return true;
  }
  return false;
}
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = !!(t && t.matches && t.matches('input,textarea,select,[contenteditable]'));
  if (e.key === 'Escape') {
    if (closeTopLayer()) { e.preventDefault(); return; }
    if (typing) { if (t.blur) t.blur(); return; }
    if (playerWork) { e.preventDefault(); closePlayer(); }
    return;
  }
  if (typing || modalOpen()) return;
  const hit = KEY_DEFS.find((d) => keyBind(d.id) === e.key);
  if (!hit) return;
  if (hit.id !== 'help' && hit.id !== 'focusSearch' && !playerWork) return;
  e.preventDefault();
  const fn = KEY_ACTIONS[hit.id];
  if (fn) fn();
});

/* 逐帧：mpv 内核走精确的 frame-step / frame-back-step；原生 <video> 退回按 30fps 估算步进 */
async function stepFrame(n) {
  if (!playerWork) return;
  const v = $('#vid');
  v.pause();
  if (typeof mpvOn !== 'undefined' && mpvOn && window.idy.mpv.frame) {
    const r = await window.idy.mpv.frame(n).catch(() => null);
    if (r && r.ok) return;
  }
  const step = 1 / 30;
  v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + n * step));
  const ms = Math.round(v.currentTime * 1000);
  $('#curTime').textContent = fmtTime(v.currentTime) + '.' + String(ms % 1000).padStart(3, '0');
}

/* 快捷键面板：按键可点击重绑 */
let cancelRebind = null;
function showHelp() {
  const list = $('#keyList');
  if (!list) return;
  list.innerHTML = KEY_DEFS.map((d) => `<div class="key-row"><span>${esc(d.label)}</span><kbd data-keyid="${d.id}" title="点击修改">${esc(keyLabel(keyBind(d.id)))}</kbd></div>`).join('');
  $$('[data-keyid]', list).forEach((el) => el.onclick = () => rebindKey(el));
  $('#helpModal').classList.remove('hidden');
}
function rebindKey(el) {
  if (cancelRebind) cancelRebind();
  const id = el.dataset.keyid;
  el.classList.add('editing');
  el.textContent = '按键…';
  let finished = false;
  const restore = () => {
    el.classList.remove('editing');
    el.textContent = keyLabel(keyBind(id));
  };
  const cleanup = () => {
    window.removeEventListener('keydown', once, true);
    window.removeEventListener('pointerdown', onDown, true);
    if (cancelRebind === cancel) cancelRebind = null;
  };
  const cancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
    restore();
  };
  const onDown = (e) => {
    if (el.contains(e.target)) return;
    cancel();   // 点了别处：取消重绑，不把下一次按键偷偷绑掉
  };
  const once = (e) => {
    e.preventDefault();
    e.stopPropagation();
    finished = true;
    cleanup();
    if (e.key === 'Escape' && id !== 'close') { showHelp(); return; }
    const dup = KEY_DEFS.find((d) => d.id !== id && keyBind(d.id) === e.key);
    if (dup) { toast(`「${keyLabel(e.key)}」已被「${dup.label}」占用`); showHelp(); return; }
    keySet(id, e.key);
    toast(`已绑定：${keyLabel(e.key)}`);
    showHelp();
  };
  cancelRebind = cancel;
  window.addEventListener('keydown', once, true);
  window.addEventListener('pointerdown', onDown, true);
}
$('#helpClose').onclick = () => { if (cancelRebind) cancelRebind(); $('#helpModal').classList.add('hidden'); };
if ($('#helpBtn')) $('#helpBtn').onclick = () => { if (cancelRebind) cancelRebind(); showHelp(); };
$('#helpModal').onclick = (e) => { if (e.target.id === 'helpModal') { if (cancelRebind) cancelRebind(); $('#helpModal').classList.add('hidden'); } };

// 换页一律关掉播放层：原生 mpv surface 不属于 DOM，漏关就会在别的页面留下残影
window.addEventListener('hashchange', () => {
  if (playerWork) closePlayer();
  renderRoute();
});
window.addEventListener('resize', () => {
  // 播放页是不透明整屏浮层：进/出播放页时的窗口缩放没必要重排背后看不见的列表，关掉播放再排
  const player = document.getElementById('player');
  if (feed && (!player || player.classList.contains('hidden'))) feed.layout();
});
window.idy.onDyLogin((p) => {
  paintLoginBtn(p && p.user, !!(p && p.loggedIn));
  if (location.hash === '#/me' || location.hash.startsWith('#/dy/') || location.hash === '#/settings') renderRoute();
});
// 启动就把左下角账号头像刷成真实登录态
window.idy.dyMine().then((m) => {
  if (m && m.loggedIn) paintLoginBtn(m.user, true);
  else paintLoginBtn(null, false);
}).catch(() => { });

// 扫描进度条：一直浮在底部，带百分比和取消，扫描不再是「无感黑盒」
