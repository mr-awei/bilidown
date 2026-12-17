'use strict';

// 播放器核心：打开 / 切换、队列、背景音乐
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- player ---------- */
const VOL_KEY = 'idy-volume';
const MUTE_KEY = 'idy-muted';
function savedVolume() {
  const raw = localStorage.getItem(VOL_KEY);
  const v = Number(raw);
  if (raw === null || !Number.isFinite(v)) return 0.3;
  return Math.min(1, Math.max(0, v));
}
function savedMuted() {
  try { return localStorage.getItem(MUTE_KEY) === '1'; } catch { return false; }
}
function setVolume(v) {
  const n = Math.min(1, Math.max(0, Number(v) || 0));
  localStorage.setItem(VOL_KEY, String(n));
  const vid = $('#vid');
  if (vid) {
    vid.volume = n;
    if (n > 0 && vid.muted) {
      vid.muted = false;
      try { localStorage.removeItem(MUTE_KEY); } catch { }
    }
  }
  const bgm = $('#bgm');
  if (bgm) bgm.volume = n;
  const slider = $('#vol');
  if (slider) slider.value = n;
  const mb = $('#muteBtn');
  if (mb) mb.textContent = n === 0 ? '🔇' : '🔊';
}

function openWork(id) {
  stopHoverPreview();
  if (feed && feed.items.length && feed.items.some((x) => x.id === id)) playerQueue = feed.items;
  else if (pageQueue.some((x) => x.id === id)) playerQueue = pageQueue.slice();
  else playerQueue = [];
  const w = playerQueue.find((x) => x.id === id);
  if (w) return openPlayer(w);
  window.idy.work(id).then(async (full) => {
    if (!full) return toast('作品不存在或已移入回收站');
    if (!playerQueue.length) await restoreQueue(id);
    openPlayer(full);
  }).catch((e) => toast('打开失败：' + ((e && e.message) || '未知错误')));
}

function saveQueueLS() {
  try { localStorage.setItem('idy-queue', JSON.stringify(playerQueue.slice(0, 100).map((x) => x.id))); } catch { }
}
async function restoreQueue(keepId) {
  try {
    const ids = JSON.parse(localStorage.getItem('idy-queue') || '[]');
    if (!ids.length || !ids.includes(keepId)) return;
    const rows = await Promise.all(ids.map((i) => window.idy.work(i).catch(() => null)));
    playerQueue = rows.filter(Boolean);
  } catch { }
}

async function switchWork(dir) {
  if (!playerWork) return;
  if (feed && feed.items.length) playerQueue = feed.items;
  const i = playerQueue.findIndex((x) => x.id === playerWork.id);
  if (i >= 0 && playerQueue[i + dir]) { bumpStage(dir); return openPlayer(playerQueue[i + dir], true); }
  if (dir > 0) {
    if (feed && !feed.done) {
      await feed.loadMore();
      playerQueue = feed.items;
      const j = playerQueue.findIndex((x) => x.id === playerWork.id);
      if (playerQueue[j + 1]) { bumpStage(1); return openPlayer(playerQueue[j + 1], true); }
    }
    // 队列到头：同作者其他作品优先，再退到抖音相关推荐，保证连播不断
    const cur = playerWork;
    const list = await window.idy.playerSuggest(cur.id, 12).catch(() => []);
    const extra = (list || []).filter((x) => x.id !== cur.id && !playerQueue.some((q) => q.id === x.id));
    if (extra.length) {
      playerQueue = playerQueue.concat(extra);
      bumpStage(1);
      return openPlayer(extra[0], true);
    }
  }
  toast(dir > 0 ? '没有更多可以连播的作品了' : '已经是第一条了');
}

function bumpStage(dir) {
  const st = $('#stage');
  if (!st) return;
  st.classList.remove('sw-up', 'sw-down');
  void st.offsetWidth;
  st.classList.add(dir > 0 ? 'sw-up' : 'sw-down');
  setTimeout(() => st.classList.remove('sw-up', 'sw-down'), 280);
}

/* 图集背景音乐 */
let bgmOn = true;
let albumTimer = 0;
let albumPaused = false;
let transcoding = false;
function stopAlbumAuto() {
  if (albumTimer) { clearInterval(albumTimer); albumTimer = 0; }
}
function setAlbumPaused(v) {
  albumPaused = v;
}
function toggleAlbumPause() {
  if (!playerWork || playerWork.kind !== 'album') return;
  const a = $('#bgm');
  if (albumPaused) {
    setAlbumPaused(false);
    startAlbumAuto();
    if (bgmOn && a && a.src) a.play().catch(() => { });
    toast('继续播放');
  } else {
    setAlbumPaused(true);
    stopAlbumAuto();
    if (a) a.pause();
    toast('已暂停');
  }
}
function startAlbumAuto() {
  stopAlbumAuto();
  if (albumPaused) return;
  albumTimer = setInterval(() => {
    const imgs = (playerWork && playerWork.images) || [];
    if (playerWork && playerWork.kind === 'album' && imgs.length > 1) {
      // 一轮看到最后一张 → 记「看完」，这类图集在首页会被降权
      if (albumIndex >= imgs.length - 1) window.idy.saveWatch(playerWork.id, imgs.length, imgs.length, true);
      albumIndex = (albumIndex + 1) % imgs.length;
      showAlbumImage();
    }
  }, 4000);
}
function stopBgm() {
  stopAlbumAuto();
  const a = $('#bgm');
  if (!a) return;
  a.pause();
  a.removeAttribute('src');
  a.load();
  $('#bgmBtn').classList.add('hidden');
}
let bgmMissing = false;
async function playAlbumBgm(w) {
  const a = $('#bgm');
  const btn = $('#bgmBtn');
  bgmMissing = false;
  const m = await window.idy.albumMusic(w.id).catch(() => null);
  if (!m || !playerWork || playerWork.id !== w.id) {
    // 没音乐也把按钮显示出来：点一下可以手动选本地音频
    bgmMissing = true;
    btn.classList.remove('hidden', 'on');
    btn.title = '这条图集没有背景音乐，点击手动选择本地音频';
    $('#bgmName').textContent = '无BGM';
    return;
  }
  a.src = m.url;
  a.volume = savedVolume();
  a.muted = !bgmOn;
  btn.classList.remove('hidden');
  btn.classList.toggle('on', bgmOn);
  btn.title = [m.title || '原声', m.author].filter(Boolean).join(' · ');
  $('#bgmName').textContent = m.title ? (m.title.length > 10 ? m.title.slice(0, 10) + '…' : m.title) : '原声';
  a.play().catch(() => { });
}
$('#albumImg').onclick = () => toggleAlbumPause();
$('#bgmBtn').onclick = async () => {
  if (bgmMissing && playerWork) {
    const r = await window.idy.pickMusic(playerWork.id).catch(() => null);
    if (!r || !r.url) return;
    bgmMissing = false;
    const a = $('#bgm');
    a.src = r.url;
    a.muted = !bgmOn;
    a.play().catch(() => { });
    $('#bgmBtn').classList.add('on');
    $('#bgmName').textContent = (r.title || '本地音频').slice(0, 10);
    toast('已换上本地背景音乐');
    return;
  }
  bgmOn = !bgmOn;
  const a = $('#bgm');
  a.muted = !bgmOn;
  $('#bgmBtn').classList.toggle('on', bgmOn);
  if (bgmOn) a.play().catch(() => { });
};

/* 队列可视化 */
function renderQueue() {
  const list = $('#pqList');
  if (!list) return;
  const q = playerQueue || [];
  $('#pqCount').textContent = q.length ? `第 ${q.findIndex((x) => x.id === playerWork?.id) + 1} / ${q.length}` : '空';
  // 不再截断 120 条；支持拖拽排序与单条移除
  list.innerHTML = q.map((x, i) => `<div class="pq-item ${playerWork && x.id === playerWork.id ? 'on' : ''}" data-qi="${x.id}" data-idx="${i}" draggable="true">
    <img src="idy://thumb/${x.id}" loading="lazy" onerror="this.style.visibility='hidden'">
    <span>${esc(x.desc || x.title || x.filename || '无文案')}</span>
    <button class="pq-del" data-qdel="${i}" title="从队列移除">✕</button></div>`).join('')
    || '<div class="muted" style="padding:14px">队列是空的</div>';
  list.querySelectorAll('[data-qi]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('[data-qdel]')) return;
      const it = playerQueue.find((x) => x.id === el.dataset.qi);
      if (it) openPlayer(it, true);
    };
    el.ondragstart = (e) => { dragFrom = Number(el.dataset.idx); e.dataTransfer.effectAllowed = 'move'; };
    el.ondragover = (e) => { e.preventDefault(); el.classList.add('drop'); };
    el.ondragleave = () => el.classList.remove('drop');
    el.ondrop = (e) => {
      e.preventDefault();
      el.classList.remove('drop');
      const to = Number(el.dataset.idx);
      if (dragFrom < 0 || dragFrom === to) return;
      const [moved] = playerQueue.splice(dragFrom, 1);
      playerQueue.splice(to, 0, moved);
      dragFrom = -1;
      renderQueue();
      toast('队列已调整');
    };
  });
  list.querySelectorAll('[data-qdel]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const i = Number(b.dataset.qdel);
    if (i === playerQueue.findIndex((x) => x.id === playerWork?.id)) return toast('不能移除正在播放的这条');
    playerQueue.splice(i, 1);
    renderQueue();
  });
}
let dragFrom = -1;
$('#queueBtn').onclick = () => {
  const qp = $('#queuePanel');
  qp.classList.toggle('hidden');
  if (!qp.classList.contains('hidden')) renderQueue();
};
document.addEventListener('pointerdown', (e) => {
  const qp = $('#queuePanel');
  if (!qp || qp.classList.contains('hidden')) return;
  if (e.target && e.target.closest && (e.target.closest('#queuePanel') || e.target.closest('#queueBtn'))) return;
  qp.classList.add('hidden');
}, true);
$('#colBtn').onclick = () => { closeMore(); playerWork && openCollectionPicker(playerWork.id); };
$('#commentBtn').onclick = () => { closeMore(); if (playerWork && !playerWork.remote) showComments(playerWork.id); };
$('#dyJumpBtn').onclick = () => {
  closeMore();
  if (!playerWork) return;
  if (!playerWork.dyId) return toast('这条没有作品 ID');
  window.idy.openExternal('https://www.douyin.com/' + (playerWork.kind === 'album' ? 'note/' : 'video/') + playerWork.dyId);
};
// 右侧只留「收藏 / 截帧 / GIF」，其余收进「更多」
function closeMore() {
  const p = $('#pMore');
  if (p) p.classList.add('hidden');
  const b = $('#moreBtn');
  if (b) b.classList.remove('more-on');
}
$('#moreBtn').onclick = (e) => {
  e.stopPropagation();
  const p = $('#pMore');
  p.classList.toggle('hidden');
  $('#moreBtn').classList.toggle('more-on', !p.classList.contains('hidden'));
};
document.addEventListener('pointerdown', (e) => {
  if (e.target && e.target.closest && !e.target.closest('#pMore') && !e.target.closest('#moreBtn')) closeMore();
});
$$('#pMore .rail-act').forEach((b) => b.addEventListener('click', () => setTimeout(closeMore, 10)));
$('#shotBtn').onclick = async () => {
  if (!playerWork) return;
  if (playerWork.kind === 'album') {
    const r = await window.idy.saveAlbumImage(playerWork.id, albumIndex);
    return toast(!r ? '已取消' : (r.path ? '已保存原图：' + r.path : '保存失败'));
  }
  if (!$('#vid').videoWidth) return toast('画面还没就绪');
  openTimeline('frame');
};
$('#gifBtn').onclick = () => {
  if (!playerWork || playerWork.kind === 'album') return;
  openTimeline('gif');
};

