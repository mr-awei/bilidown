'use strict';

// 播放器核心：打开 / 切换、队列、在线播放
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- player ---------- */
const VOL_KEY = 'idy-volume';
const MUTE_KEY = 'idy-muted';
let transcoding = false;
function savedVolume() {
  const raw = localStorage.getItem(VOL_KEY);
  const v = Number(raw);
  if (raw === null || !Number.isFinite(v)) return 0.3;
  return Math.min(1, Math.max(0, v));
}
function savedMuted() {
  try { return localStorage.getItem(MUTE_KEY) === '1'; } catch { return false; }
}
function setVolume(v, keepMute = false) {
  const n = Math.min(1, Math.max(0, Number(v) || 0));
  localStorage.setItem(VOL_KEY, String(n));
  const vid = $('#vid');
  if (vid) {
    vid.volume = n;
    if (n > 0 && vid.muted && !keepMute) {
      vid.muted = false;
      try { localStorage.removeItem(MUTE_KEY); } catch { }
    }
  }
  const slider = $('#vol');
  if (slider) slider.value = n;
  const mb = $('#muteBtn');
  if (mb) mb.textContent = (vid && vid.muted) || n === 0 ? '🔇' : '🔊';
}

function openWork(id) {
  stopHoverPreview();
  if (feed && feed.items.length && feed.items.some((x) => x.id === id)) playerQueue = feed.items;
  else if (pageQueue.some((x) => x.id === id)) playerQueue = pageQueue.slice();
  else playerQueue = [];
  const w = playerQueue.find((x) => x.id === id);
  if (w) return openPlayer(w);
  window.idy.work(id).then(async (full) => {
    if (!full) return toast('视频不存在或已移入回收站');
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
  // 保留当前队列（含拖拽后的顺序 / 已追加的推荐），只有当前条目不在队列里才回退到信息流
  if (feed && feed.items.length && !playerQueue.some((x) => x.id === playerWork.id)) playerQueue = feed.items;
  const i = playerQueue.findIndex((x) => x.id === playerWork.id);
  if (i >= 0 && playerQueue[i + dir]) { bumpStage(dir); return openPlayer(playerQueue[i + dir], true); }
  if (dir > 0) {
    if (feed && !feed.done) {
      await feed.loadMore();
      // 合并新加载的条目，别把用户拖拽排序和已追加的推荐整段覆盖掉
      const seen = new Set(playerQueue.map((x) => x.id));
      for (const it of feed.items) if (it && !seen.has(it.id)) { playerQueue.push(it); seen.add(it.id); }
      const j = playerQueue.findIndex((x) => x.id === playerWork.id);
      if (playerQueue[j + 1]) { bumpStage(1); return openPlayer(playerQueue[j + 1], true); }
    }
    // 队列到头：同UP主其他视频优先，再退到B站相关推荐，保证连播不断
    const cur = playerWork;
    const list = await window.idy.playerSuggest(cur.id, 12).catch(() => []);
    const extra = (list || []).filter((x) => x.id !== cur.id && !playerQueue.some((q) => q.id === x.id));
    if (extra.length) {
      playerQueue = playerQueue.concat(extra);
      bumpStage(1);
      return openPlayer(extra[0], true);
    }
  }
  toast(dir > 0 ? '没有更多可以连播的视频了' : '已经是第一条了');
}

function bumpStage(dir) {
  const st = $('#stage');
  if (!st) return;
  st.classList.remove('sw-up', 'sw-down');
  void st.offsetWidth;
  st.classList.add(dir > 0 ? 'sw-up' : 'sw-down');
  setTimeout(() => st.classList.remove('sw-up', 'sw-down'), 280);
}

/* 队列可视化 */
function renderQueue() {
  const list = $('#pqList');
  if (!list) return;
  const q = playerQueue || [];
  $('#pqCount').textContent = q.length ? `第 ${q.findIndex((x) => x.id === playerWork?.id) + 1} / ${q.length}` : '空';
  // 不再截断 120 条；支持拖拽排序与单条移除
  list.innerHTML = q.map((x, i) => `<div class="pq-item ${playerWork && x.id === playerWork.id ? 'on' : ''}" data-qi="${x.id}" data-idx="${i}" draggable="true">
    <img src="${/^https?:\/\//i.test(String(x.cover || '')) ? esc(x.cover) : 'idy://thumb/' + x.id}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">
    <span>${esc(x.desc || x.title || x.filename || '无标题')}</span>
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
      saveQueueLS();
      renderQueue();
      toast('队列已调整');
    };
  });
  list.querySelectorAll('[data-qdel]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const i = Number(b.dataset.qdel);
    if (i === playerQueue.findIndex((x) => x.id === playerWork?.id)) return toast('不能移除正在播放的这条');
    playerQueue.splice(i, 1);
    saveQueueLS();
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
// 拼 B站官网作品页地址：本地库和在线列表的字段不统一（dyId / bvid），统一在这里兜底
function biliWorkUrl(w) {
  const raw = String((w && (w.bvid || w.dyId)) || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = 'https://www.bilibili.com/video/' + (/^\d+$/.test(raw) ? 'av' + raw : raw);
  const pn = Number(workPartNo(w)) || 0;
  return base + (pn > 1 ? '?p=' + pn : '');
}
$('#dyJumpBtn').onclick = () => {
  closeMore();
  if (!playerWork) return;
  const url = biliWorkUrl(playerWork);
  if (!url) return toast('这条没有B站视频 ID');
  window.idy.openExternal(url);
};
$('#vpSiteBtn').onclick = () => {
  if (!playerWork) return;
  const url = biliWorkUrl(playerWork);
  if (!url) return toast('这条没有B站视频 ID');
  window.idy.openExternal(url);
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
  if (!$('#vid').videoWidth) return toast('画面还没就绪');
  openTimeline('frame');
};
$('#gifBtn').onclick = () => {
  if (!playerWork) return;
  openTimeline('gif');
};

