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
    const t = Math.max(0, Math.min((v.duration || 0) - 0.05, ms / 1000));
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
  if (!w || w.kind === 'album') return;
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
  let url = '';
  try {
    await seekTo(v, ms);
    url = await grabFrame(v);
  } catch (e) {
    // canvas 被污染（理论上加了 CORS 就不会）：退回主进程 ffmpeg 抽帧
    const r = await window.idy.framePreview(token.id, ms).catch(() => null);
    if (r && r.dataUrl) url = r.dataUrl;
    else if (seq === tlPreviewSeq) $('#tlEmpty').textContent = (r && r.error === 'no-ffmpeg') ? '没检测到 ffmpeg：预览不可用，但仍可按时间保存' : '预览不可用';
  }
  if (seq !== tlPreviewSeq || tl !== token) return;   // 已切时间/关闭/换作品，旧帧不能覆盖
  if (url) {
    $('#tlImg').src = url;
    $('#tlImg').classList.remove('hidden');
    $('#tlEmpty').classList.add('hidden');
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
  tl.start = Math.max(min, Math.min(Number($('#tlStart').value), tl.end - 200));
  $('#tlStart').value = String(tl.start);
  paintTimeline();
  queuePreview();
};
$('#tlEnd').oninput = () => {
  if (!tl) return;
  tl.end = Math.max(Number($('#tlEnd').value), tl.start + 200);
  tl.end = Math.min(tl.end, tl.start + 30000);
  $('#tlEnd').value = String(tl.end);
  paintTimeline();
};
const tlStep = (dir) => {
  if (!tl) return;
  if (tl.mode === 'gif') {
    if (dir < 0) { tl.start = Math.max(0, tl.start - 40); tl.end = Math.max(tl.start + 200, tl.end - 40); }
    else { tl.end = Math.min(tl.dur, tl.start + 30000, tl.end + 40); }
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
    if (tl !== token) return;   // 期间关了或换了别的作品，别误关新弹窗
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
    saved = await window.idy.saveFrame(`${id}-${pos}ms`, await grabFrame(v, 'image/png'));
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

function renderPlayerInfo(w) {
  $('#pInfoName').textContent = w.author || '';
  $('#pInfoDate').textContent = w.createdAt ? '发布于 ' + fmtDate(w.createdAt) : '';
  $('#pInfoName').classList.toggle('clickable', !!w.authorId);
  const cleanDesc = (w.desc || w.title || '').replace(/#[\u4e00-\u9fa5A-Za-z0-9_]+/g, ' ').replace(/\s+/g, ' ').trim();
  $('#pInfoDesc').textContent = cleanDesc || (w.desc || w.title || '');
  const text = (w.desc || w.title || '') + ' ' + (w.title || '');
  const tags = [...new Set((text.match(/#[\u4e00-\u9fa5A-Za-z0-9_]+/g) || []).map((t) => t.slice(1)))];
  $('#pInfoTags').innerHTML = tags.slice(0, 6).map((t) => `<span class="pi-tag" data-tag="${esc(t)}">#${esc(t)}</span>`).join('');
  $$('#pInfoTags .pi-tag').forEach((el) => el.onclick = () => {
    const q = el.dataset.tag;
    closePlayer();
    location.hash = '#/search?q=' + encodeURIComponent(q);
  });
  // 头像和「进主页」都去掉了，名字本身就是入口
  $('#pInfoName').onclick = () => {
    const aid = (playerWork && playerWork.authorId) || w.authorId;
    if (!aid) return toast('这条没有作者信息');
    closePlayer();
    location.hash = '#/author/' + aid;
  };
  // 互动数据行已去掉：评论入口收进「更多」，链接走右键菜单
  $('#commentBtn').classList.toggle('hidden', !w.id || w.remote);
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
function openPlayer(w, keepPos = false, refetched = false) {
  const seq = ++playerOpenSeq;
  if (w.kind === 'album' && !(w.images || []).length && !refetched) {
    return window.idy.work(w.id).then((full) => {
      if (seq !== playerOpenSeq) return;   // 等待期间已切换/关闭，别再弹回来
      if (full) openPlayer(full, keepPos, true);
      else toast('图集数据缺失');
    }).catch(() => { if (seq === playerOpenSeq) toast('图集数据读取失败'); });
  }
  if (playerWork && playerWork.id !== w.id) saveProgress(true);
  stopBgm();
  closeMore();
  playerWork = w;
  if (!keepPos) playerQueue = playerQueue.length ? playerQueue : [w];
  $('#player').classList.remove('hidden');
  document.body.classList.add('playing');
  $('#queuePanel').classList.add('hidden');
  $('#dyJumpBtn').classList.toggle('hidden', !w.dyId);
  // 在线播放（点赞/收藏里还没下载的作品）没有本地文件，截帧/GIF/小窗都用不了
  $('#gifBtn').classList.toggle('hidden', w.kind === 'album' || !!w.remote);
  $('#shotBtn').classList.toggle('hidden', !!w.remote);
  for (const sel of ['#favBtn', '#likeBtn', '#shareBtn', '#colBtn']) $(sel).classList.toggle('hidden', !!w.remote);
  $('#vid').playbackRate = 1;
  if ($('#speedBtn')) $('#speedBtn').textContent = '1x';
  renderQueue();
  renderPlayerInfo(w);
  $('#pAuthorName').textContent = w.author;
  $('#pAvatar').innerHTML = w.author ? `<img src="idy://avatar/${w.authorId}" onerror="this.textContent='${esc(w.author[0] || 'A')}'">` : 'A';
  $('#pAvatar').onclick = () => { if (!w.authorId) return toast('这条没有作者信息'); closePlayer(); location.hash = '#/author/' + w.authorId; };
  $('#likeCount').textContent = '--';
  $('#likeBtn').classList.remove('on');
  if (!w.remote) window.idy.isLiked(w.id).then((v) => { if (playerWork && playerWork.id === w.id) $('#likeBtn').classList.toggle('on', v); }).catch(() => {});
  $('#favBtn').classList.toggle('on', false);
  $('#albumImg').classList.add('hidden');
  $('#vid').classList.remove('hidden');
  $('#miniBtn').classList.toggle('hidden', w.kind === 'album' || !!w.remote);
  $('#nextBtn').classList.toggle('hidden', w.kind !== 'album');
  $('.p-controls').style.display = w.kind === 'album' ? 'none' : 'flex';
  $('#likeCount').textContent = w.likes ? fmtCount(w.likes) : '--';

  if (w.kind === 'album') {
    albumIndex = Math.min(Number(localStorage.getItem('idy-alb-' + w.id) || 0) || 0, Math.max(0, (w.images || []).length - 1));
    setAlbumPaused(false);
    $('#vid').pause();
    $('#vid').removeAttribute('src');
    $('#vid').load();
    $('#albumImg').classList.remove('hidden');
    showAlbumImage();
    playAlbumBgm(w);
    startAlbumAuto();
  } else {
    setAlbumPaused(false);
    $('#vid').src = w.media;
    $('#vid').currentTime = 0;
    setVolume(savedVolume());
    const startMuted = savedMuted();
    $('#vid').muted = startMuted;
    $('#muteBtn').textContent = startMuted ? '🔇' : '🔊';
    if (!w.remote) window.idy.watch(w.id).then((st) => {
      if (!st || !st.pos_ms || st.finished) return;
      if (!playerWork || playerWork.id !== w.id) return;   // 已切到别的作品，别把旧进度盖到新视频上
      const seekResume = () => {
        if (!playerWork || playerWork.id !== w.id) return;
        try { $('#vid').currentTime = st.pos_ms / 1000; } catch { }
      };
      // watch IPC 返回时元数据可能已经就绪，再监听 loadedmetadata 会永远等不到
      if ($('#vid').readyState >= 1) seekResume();
      else $('#vid').addEventListener('loadedmetadata', seekResume, { once: true });
      toast('已恢复上次进度 ' + fmtTime(st.pos_ms / 1000));
    }).catch(() => {});
    $('#vid').play().catch(() => toast('点击播放开始'));
  }
  // 播完自动下一条，尊重设置里的自动连播开关
  $('#vid').onended = () => {
    saveProgress(true);
    if (AUTOPLAY) switchWork(1);
  };
  const descEl = $('#pInfoDesc');
  if (descEl) {
    descEl.style.cursor = 'pointer';
    descEl.title = '点击复制文案';
    descEl.onclick = () => copyText(playerWork.desc || playerWork.title || '', '已复制文案');
  }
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

function showAlbumImage() {
  if (!playerWork || playerWork.kind !== 'album') return;
  const imgs = playerWork.images || [];
  const img = $('#albumImg');
  if (imgs.length) {
    img.src = `idy://image/${playerWork.id}?i=${albumIndex}`;
    try { localStorage.setItem('idy-alb-' + playerWork.id, String(albumIndex)); } catch { }
    $('#pInfoDesc').textContent = `${playerWork.title || ''} · ${albumIndex + 1}/${imgs.length}`;
  } else {
    img.src = '';
    $('#pInfoDesc').textContent = '图集为空';
  }
}

function closePlayer() {
  playerOpenSeq++;
  stopBgm();
  saveQueueLS();
  // mpv 原生画面/浮层是独立窗口，关闭播放器时必须显式隐藏，否则残留的 mpv-ov 状态会把后续右键菜单送到已关闭的浮层
  try { if (typeof closeCtx === 'function') closeCtx(); } catch { }
  try { if (typeof mpvOverlayMode === 'function') mpvOverlayMode(false); } catch { }
  try { if (typeof mpvHide === 'function') mpvHide(); } catch { }
  const v = $('#vid');
  v.pause();
  if (playerWork && playerWork.kind === 'video') saveProgress(true);
  $('#player').classList.add('hidden');
  $('#queuePanel').classList.add('hidden');
  document.body.classList.remove('playing', 'mpv-ov');
  playerWork = null;
  playerQueue = [];
  $('#vid').removeAttribute('src');
  $('#vid').load();
}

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

