'use strict';

// mpv 播放适配器
// ---------------------------------------------------------------------------
// 目标：播放内核换成 libmpv，而 timeline.js / ui.js / keys.js 里那 35 处
// `$('#vid').currentTime / duration / play() / pause() / ontimeupdate ...` 一行都不用改。
//
// 做法：`#vid` 仍是那个真实的 <video> 元素（布局、classList、onclick 全照旧），
// 只是把它的媒体属性/方法换成由 mpv 驱动的实现，并合成原本由浏览器抛出的
// loadedmetadata / timeupdate / play / pause / seeked / ended 事件。
//
// 找不到 mpv.exe 时完全不接管：`mpvOn` 保持 false，原生 <video> 照常工作。

let mpvOn = false;
let mpvSt = {
  id: '', loaded: false, playing: false, paused: true, ended: false,
  timePos: 0, duration: 0, videoW: 0, videoH: 0, speed: 1, volume: 0.3, muted: false, error: '',
};
let mpvSrcUrl = '';      // 当前渲染层要求的地址
let mpvBypass = '';      // 这一条改走浏览器原生解码（mpv 打不开时）
let mpvMetaFor = '';     // loadedmetadata 已经发过的视频 id
let mpvBox = null;       // 画面矩形（CSS px，视口坐标）
let mpvOvBox = null;     // 浮层窗口矩形（整个画面区）
let mpvViewKey = '';     // 主窗口可见裁剪区指纹（滚动时变化）
let mpvOvViewKey = '';
let mpvOverlayOn = false; // 画面窗口是否正在承载中间浮层
let mpvOvHash = '';      // 浮层 HTML 指纹，变了才推送
let mpvOvAt = 0;         // 上次推送浮层的时间
let mpvStAt = 0;         // 上次推送进度状态的时间
let mpvRangeAt = 0;      // 最近一次滑块操作时间（拖动中不能重建浮层 DOM）
let mpvShown = false;
let mpvTickAt = 0;
let mpvTickRaf = 0;
let mpvNativeSrc = null;

// ---------------- 启动与接管 ----------------

async function mpvInit() {
  if (!window.idy || !window.idy.mpv) return;
  let info = null;
  // 先用同步探测，保证脚本加载完立刻接管：旧实现异步 info() 返回前点开视频会走原生 <video>，
  // 随后 mpv 接管把 muted/进度等属性盖掉（刚点开就变成没静音/没加载）
  try { info = window.idy.mpv.infoSync(); } catch { info = null; }
  if (!info || !info.available) {
    try { info = await window.idy.mpv.info(); } catch { info = null; }
  }
  if (!info || !info.available) {
    if (info && info.error) console.warn('[mpv] 不可用，继续用内置 <video>：' + info.error);
    return;
  }
  mpvOn = true;
  document.body.classList.add('mpv-engine');
  mpvPatchVid();
  window.idy.mpv.volume(Math.min(1, Math.max(0, Number(mpvSt.volume) || 0)));
  window.idy.mpv.mute(!!mpvSt.muted);
  window.idy.mpv.onState(mpvOnState);
  window.idy.mpv.onInput(mpvOnInput);
  // 浮层窗口刚加载完时，之前推过去的浮层 HTML 可能还没被接收，这里强制重发一次
  window.idy.mpv.onReady(() => {
    mpvOvHash = '';
    mpvPushOverlay();
    mpvPushState();
  });
  window.idy.mpv.onFatal((msg) => {
    toast('播放内核异常，已回退内置播放器：' + msg);
    mpvShutdown();
  });
  // 只在作品页打开期间跑同步循环，列表等其它页面不再常驻 60fps rAF 抢渲染资源
  mpvKick();
  console.log('[mpv] 播放内核就绪：' + (info.bin || 'mpv'));
}

function mpvShutdown() {
  mpvOn = false;
  document.body.classList.remove('mpv-engine', 'mpv-on');
  mpvOverlayMode(false);
  mpvHide();
  // 内核挂掉要把 <video> 还原成浏览器原生实现，否则页面会卡在一个死的适配器上
  const vid = $('#vid');
  if (vid) {
    for (const n of ['currentTime', 'duration', 'paused', 'ended', 'videoWidth', 'videoHeight',
      'playbackRate', 'volume', 'muted', 'buffered', 'src', 'play', 'pause', 'load', 'addEventListener']) {
      try { delete vid[n]; } catch { }
    }
    if (mpvNativeSrc && mpvSrcUrl) {
      try { mpvNativeSrc.set.call(vid, mpvSrcUrl); } catch { }
    }
  }
}

// ---------------- 把 <video> 的媒体接口接到 mpv 上 ----------------

function mpvPatchVid() {
  const vid = $('#vid');
  if (!vid) return;
  const proto = HTMLMediaElement.prototype;
  mpvNativeSrc = Object.getOwnPropertyDescriptor(proto, 'src');
  // 接管前已经设置过的原生音量/静音不能丢（例如启动后立即点开视频）
  mpvSt.volume = Math.min(1, Math.max(0, Number(vid.volume) || 0));
  mpvSt.muted = !!vid.muted;

  const def = (name, get, set) => {
    Object.defineProperty(vid, name, { configurable: true, enumerable: true, get, set });
  };

  def('currentTime',
    () => mpvSt.timePos,
    (v) => {
      const t = Math.max(0, Number(v) || 0);
      mpvSt.timePos = t;
      window.idy.mpv.seek(Math.round(t * 1000));
    });
  def('duration', () => mpvSt.duration);
  def('paused', () => mpvSt.paused);
  def('ended', () => mpvSt.ended);
  def('videoWidth', () => mpvSt.videoW);
  def('videoHeight', () => mpvSt.videoH);
  def('playbackRate',
    () => mpvSt.speed,
    (v) => { mpvSt.speed = Number(v) || 1; window.idy.mpv.speed(mpvSt.speed); });
  def('volume',
    () => mpvSt.volume,
    (v) => { mpvSt.volume = Math.min(1, Math.max(0, Number(v) || 0)); window.idy.mpv.volume(mpvSt.volume); });
  def('muted',
    () => mpvSt.muted,
    (v) => { mpvSt.muted = !!v; window.idy.mpv.mute(mpvSt.muted); });
  def('buffered', () => ({ length: 1, start: () => 0, end: () => mpvSt.duration }));
  def('src',
    () => mpvSrcUrl,
    (v) => mpvSetSrc(v));

  // 不要在这里先改 mpvSt.paused：状态必须等 mpv 回传，否则 play/pause 事件不会触发，
  // 播放按钮和空格键状态就对不上真实播放状态。
  vid.play = () => { window.idy.mpv.play(); return Promise.resolve(); };
  vid.pause = () => { window.idy.mpv.pause(); };
  // closePlayer 切换/关闭视频时会 removeAttribute('src') + load()：等价于 stop
  vid.load = () => { window.idy.mpv.stop(); mpvSrcUrl = ''; };

  // loadedmetadata 只在文件就绪时发一次，而 openPlayer 里"恢复上次进度"是异步挂监听，
  // 可能挂晚了。这里补一手：已经发过且监听才挂上，就下一轮补发给他。
  const nativeAdd = vid.addEventListener.bind(vid);
  vid.addEventListener = function (type, fn, opts) {
    if (type === 'loadedmetadata' && typeof fn === 'function' && mpvMetaFor && mpvMetaFor === mpvSt.id) {
      setTimeout(() => { try { fn.call(vid, new Event('loadedmetadata')); } catch { } }, 0);
      if (opts && opts.once) return;
    }
    return nativeAdd(type, fn, opts);
  };
}

// 切源/关闭/回退时先把上一首的画面和声音收干净，否则原生 surface 会留下残影
function mpvStopLocal() {
  try { window.idy.mpv.stop().catch(() => { }); } catch { }
  mpvSt = { ...mpvSt, id: '', loaded: false, playing: false, paused: true, ended: false, timePos: 0, duration: 0, error: '' };
  mpvMetaFor = '';
  mpvHide(true);
  mpvBox = null;
}

function mpvSetSrc(url) {
  mpvSrcUrl = url || '';
  if (!mpvSrcUrl) { mpvStopLocal(); return; }
  if (mpvSrcUrl === mpvBypass) { mpvNativeSrc.set.call($('#vid'), mpvSrcUrl); return; }
  // 本地路径走 id:，B站点赞/收藏里未落盘的在线地址直接交给 mpv（比内置播放器稳）
  const online = /^https?:\/\//i.test(mpvSrcUrl);
  const id = online ? '' : mpvIdFromUrl(mpvSrcUrl);
  if (!online && !id) { mpvStopLocal(); mpvNativeSrc.set.call($('#vid'), mpvSrcUrl); return; }
  mpvStopLocal();
  mpvFire('loadstart');
  const cur = (typeof playerWork !== 'undefined' && playerWork) ? playerWork : null;
  const dashAudio = (online && cur && cur.remote && cur.online && cur.audioUrl) ? cur.audioUrl : '';
  const subFile = (online && cur && cur.online && cur.dmFile) ? cur.dmFile : '';
  const startMs = Math.max(0, Math.round(Number(cur && cur._resumeMs) || 0));
  if (cur && cur._resumeMs) cur._resumeMs = 0;
  const task = online
    ? (dashAudio && window.idy.mpv.loadDash ? window.idy.mpv.loadDash(mpvSrcUrl, dashAudio, startMs, subFile) : window.idy.mpv.loadUrl(mpvSrcUrl, startMs, subFile))
    : window.idy.mpv.load(id, startMs);
  task.then((r) => {
    if (r && r.error && mpvSrcUrl === url) mpvFallback(r.error);
  }).catch(() => { });
}

function mpvIdFromUrl(url) {
  const m = /^idy:\/\/(media|cache)\/(.+)$/.exec(String(url));
  if (!m) return '';
  const name = decodeURIComponent(m[2]);
  return m[1] === 'cache' ? 'cache/' + name : name;
}

// mpv 打不开（编码/文件问题）：这条改回原生 <video>，让原有的 ffmpeg 转码兜底接手
function mpvFallback(reason) {
  if (!mpvSrcUrl || !mpvNativeSrc) return;
  // 在线 DASH 的视频流是纯画面 m4s，直接回退 <video> 会没声音；优先回退到带音轨的 progressive
  let fallbackUrl = mpvSrcUrl;
  const cur = (typeof playerWork !== 'undefined' && playerWork) ? playerWork : null;
  if (cur && cur.online && /^https?:\/\//i.test(String(cur.progressiveUrl || ''))) {
    fallbackUrl = cur.progressiveUrl;
    cur.media = fallbackUrl;
    cur.audioUrl = '';
  }
  mpvBypass = fallbackUrl;
  mpvStopLocal();
  console.warn('[mpv] 回退到内置播放器：' + reason);
  mpvNativeSrc.set.call($('#vid'), fallbackUrl);
}

// ---------------- 状态镜像与事件合成 ----------------

function mpvOnState(s) {
  const prev = mpvSt;
  mpvSt = { ...mpvSt, ...s };
  const vid = $('#vid');
  if (!vid) return;
  if (!mpvSt.loaded && mpvShown) mpvHide();

  if (mpvSt.error && mpvSt.error !== prev.error) {
    mpvFallback(mpvSt.error);
    return;
  }
  if (mpvSt.id !== prev.id) mpvMetaFor = '';
  // 分辨率就绪后补一次画质标识（老库条目本身没有存 width/height/quality_id）
  if ((mpvSt.videoW !== prev.videoW || mpvSt.videoH !== prev.videoH) && mpvSt.videoW > 0 && typeof updatePlayerQuality === 'function' && typeof playerWork !== 'undefined' && playerWork) {
    try { updatePlayerQuality(playerWork); } catch { }
  }
  if (mpvSt.loaded && !prev.loaded && typeof playerWork !== 'undefined' && playerWork && playerWork.online) {
    if (typeof mpvAttachDanmaku === 'function') { try { mpvAttachDanmaku(playerWork); } catch { } }
    if (typeof mpvAttachCC === 'function') { try { mpvAttachCC(playerWork); } catch { } }
  }
  if (mpvSt.duration > 0 && mpvMetaFor !== mpvSt.id) {
    mpvMetaFor = mpvSt.id;
    mpvFire('durationchange');
    mpvFire('loadedmetadata');
    mpvFire('loadeddata');
    mpvFire('canplay');
  }
  if (mpvSt.paused !== prev.paused) mpvFire(mpvSt.paused ? 'pause' : 'play');
  if (!mpvSt.paused && !prev.playing) mpvFire('playing');
  if (prev.seeking !== undefined && !mpvSt.seeking && prev.seeking) mpvFire('seeked');
  if (mpvSt.ended && !prev.ended) mpvFire('ended');
  if (mpvSt.timePos !== prev.timePos) mpvFire('timeupdate');
}

function mpvFire(name) {
  try { $('#vid').dispatchEvent(new Event(name)); } catch { }
}

// ---------------- 鼠标事件回传 ----------------

// 浮层上的点击/拖动由画面窗口直接回传（act/range），
// mpv 转发过来的点击要先判断是否落在浮层控件上，避免点收藏却变成暂停。
let mpvSuppressClickUntil = 0;

function mpvHitOverlay(x, y) {
  const ov = $('#pOv');
  if (!ov) return null;
  // 只认真正可点的控件；否则大块标题区域会把画面点击一起吞掉。
  // 注意：mpv 接管时主窗口里的 #pOv 整体是 visibility:hidden（属性会继承到子元素），
  // 所以这里在 mpv-ov 模式下必然返回 null —— 这是对的：
  // 画面上的点击应该交给浮层窗口自己判断，主窗口里这些原件不能被当成命中目标。
  const els = ov.querySelectorAll('button,input');
  for (const el of els) {
    let vis = '';
    try { vis = getComputedStyle(el).visibility; } catch { }
    if (vis === 'hidden' || vis === 'collapse') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return el;
  }
  return null;
}

function mpvDoClick(x, y) {
  const hit = mpvHitOverlay(x, y);
  if (hit) { try { hit.click(); } catch { } return; }
  // 右下角菜单开着时，点画面外只收起菜单，不触发暂停/播放（和 B 站一致）
  const menu = $('#vpStreamMenu');
  if (menu && !menu.classList.contains('hidden') && typeof closeVpStreamMenu === 'function') {
    closeVpStreamMenu();
    return;
  }
  const vid = $('#vid');
  if (vid) vid.click();
}

function mpvOnInput(e) {
  if (!e || !mpvOn) return;
  // 浮层窗口里的右键菜单
  if (e.type === 'ctx-act') {
    const items = (typeof ctxModel !== 'undefined' && ctxModel) ? ctxModel : null;
    const it = items && items[Number(e.i)];
    closeCtx();
    if (it && it.run) { try { it.run(); } catch { } }
    return;
  }
  if (e.type === 'ctx-close') {
    if (typeof closeCtx === 'function') closeCtx();
    return;
  }
  // 浮层窗口里鼠标在进度条上移动：换算时间/缩略图预览
  if (e.type === 'ov-move') {
    if (typeof vpHoverRatio === 'function') vpHoverRatio(e.inside ? Number(e.ratio) || 0 : -1);
    return;
  }
  // 画面窗口里的浮层控件：按 id 回放给主窗口的原件
  if (e.type === 'act') {
    mpvSuppressClickUntil = Date.now() + 350;
    const el = document.getElementById(e.id);
    // 滑块类控件由 range 事件处理，click() 会把滑块值重置掉
    if (el && el.tagName !== 'INPUT') { try { el.click(); } catch { } }
    return;
  }
  if (e.type === 'range') {
    mpvSuppressClickUntil = Date.now() + 350;
    mpvRangeAt = Date.now();
    const el = document.getElementById(e.id);
    if (el) {
      try {
        el.value = e.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } catch { }
    }
    return;
  }
  // 浮层窗口铺满整个画面区，它的坐标以画面区为基准
  if (e.type === 'ov-click' || e.type === 'ov-wheel' || e.type === 'ov-context') {
    const st = mpvOverlayRect();
    if (!st) return;
    const x = st.x + (e.x || 0);
    const y = st.y + (e.y || 0);
    const player = $('#player');
    if (e.type === 'ov-click') {
      if (Date.now() < mpvSuppressClickUntil) return;
      mpvSuppressClickUntil = Date.now() + 250;
      mpvDoClick(x, y);
    } else if (e.type === 'ov-wheel') {
      player.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaY: e.deltaY || 0, clientX: x, clientY: y,
      }));
    } else if (e.type === 'ov-context') {
      player.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: x, clientY: y }));
    }
    return;
  }
  if (!mpvBox) return;
  const vid = $('#vid');
  const player = $('#player');
  const x = mpvBox.x + (e.x || 0);
  const y = mpvBox.y + (e.y || 0);
  if (e.type === 'click') {
    // 画面窗口和 mpv 可能同时报一次点击，250ms 内只认第一次，避免"暂停又立刻播放"
    if (Date.now() < mpvSuppressClickUntil) return;
    mpvSuppressClickUntil = Date.now() + 250;
    mpvDoClick(x, y);
  } else if (e.type === 'wheel' || e.type === 'wheelup' || e.type === 'wheeldown') {
    // mpv 的滚轮事件经 input.conf 转发过来；原来的 wheelAcc 阈值是 70，一格给 120
    const deltaY = e.type === 'wheel' ? (e.deltaY || 0) : (e.type === 'wheelup' ? -120 : 120);
    player.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaY, ctrlKey: !!e.ctrlKey, clientX: x, clientY: y,
    }));
  } else if (e.type === 'contextmenu') {
    player.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: x, clientY: y }));
  }
}

// ---------------- 画面矩形：贴着视频内容走 ----------------

function mpvKick() {
  if (!mpvOn) return;
  const p = $('#player');
  if (!p || p.classList.contains('hidden')) return;
  if (!mpvTickRaf) mpvTickRaf = requestAnimationFrame(mpvTick);
}
function mpvTick(ts) {
  mpvTickRaf = 0;
  if (!mpvOn) return;
  const player = $('#player');
  if (!player || player.classList.contains('hidden')) return;
  // 每帧（~16ms）跟一次画面矩形：切换全屏/比例时视频窗口贴着新布局走，不再隔 60ms 才追一帧造成跳变
  if (!mpvTickAt || ts - mpvTickAt >= 16) {
    mpvTickAt = ts;
    mpvSyncBox();
    if (mpvOverlayOn) {
      if (ts - mpvOvAt > 400) { mpvOvAt = ts; mpvPushOverlay(); }
      if (ts - mpvStAt > 250) { mpvStAt = ts; mpvPushState(); }
    }
  }
  mpvTickRaf = requestAnimationFrame(mpvTick);
}

// ---------------- 浮层同步：中间组件画在画面窗口里（画面之上） ----------------

function mpvHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h);
}

// 浮层里"每次 timeupdate 都会变"的文本不进指纹，统一走 state 通道同步。
// 否则浮层 HTML 每秒重建几十次，<input id="seek" value="0"> 被反复重建，
// 进度条就会先跳回开头，点击/拖动也会被新节点顶掉。
const MPV_VOLATILE_IDS = ['curTime', 'durTime', 'playBtn', 'speedBtn', 'muteBtn'];

function mpvOverlayHTML() {
  const ov = $('#pOv');
  if (!ov) return '';
  const c = ov.cloneNode(true);
  for (const id of MPV_VOLATILE_IDS) {
    const el = c.querySelector('#' + id);
    if (el) el.textContent = '';
  }
  // 进度条悬停预览由 surface:preview 通道单独驱动，这里固定成初始态，
  // 避免悬停改主窗口 DOM 导致浮层 HTML 指纹变化、整层反复重建
  const pv = c.querySelector('#vpProgPreview');
  if (pv) {
    pv.className = 'vp-prog-preview hidden';
    pv.removeAttribute('style');
    const th = pv.querySelector('#vpProgThumb');
    if (th) { th.className = 'vp-prog-thumb'; th.removeAttribute('style'); }
    const tm = pv.querySelector('#vpProgTime');
    if (tm) tm.textContent = '00:00';
  }
  return c.innerHTML;
}

function mpvPushOverlay() {
  const html = mpvOverlayHTML();
  const hash = mpvHash(html);
  if (hash === mpvOvHash) return;
  // 用户正在拖滑块时不能重建 DOM，否则拖动会被打断，下一轮再推
  if (Date.now() - mpvRangeAt < 600) return;
  mpvOvHash = hash;
  window.idy.mpv.overlay(html);
  if (typeof vpPreviewPush === 'function') vpPreviewPush(true);
}

function mpvPushState() {
  const seek = $('#seek'), cur = $('#curTime'), dur = $('#durTime'), play = $('#playBtn');
  const speed = $('#speedBtn'), vol = $('#vol'), mute = $('#muteBtn');
  window.idy.mpv.state({
    seek: seek ? seek.value : undefined,
    seekPct: seek ? Number(seek.value) / 10 : undefined,
    cur: cur ? cur.textContent : undefined,
    dur: dur ? dur.textContent : undefined,
    play: play ? play.textContent : undefined,
    speed: speed ? speed.textContent : undefined,
    vol: vol ? vol.value : undefined,
    muted: mute ? mute.textContent : undefined,
  });
}

function mpvStageRect() {
  const vid = $('#vid');
  if (!vid) return null;
  const r = vid.getBoundingClientRect();
  if (r.width < 5 || r.height < 5) return null;
  return r;
}

// 浮层窗口的矩形：浮层事件坐标是相对它来的，换算回主窗口要用它，
// 不能用 #vid 的矩形（两者现在恰好一样，但 #vid 一旦不是 100% 就会错位）
function mpvOverlayRect() {
  if (mpvOvBox) return mpvOvBox;
  const st = mpvStageRect();
  if (!st) return null;
  return { x: st.x, y: st.y, width: st.width, height: st.height };
}

function mpvSyncBox() {
  const player = $('#player');
  const vid = $('#vid');
  if (!player || !vid) return;
  // 先判断要不要显示，再读布局矩形：播放器关闭后 #vid 宽高为 0，
  // 之前先 mpvStageRect() 为 null 直接 return，导致收不到隐藏指令、画面残留在列表页上
  const want = !player.classList.contains('hidden')
    && !vid.classList.contains('hidden')
    && mpvSt.loaded
    && !mpvBlocked();
  if (!want) { mpvHide(); mpvBox = null; mpvOverlayMode(false); return; }
  const stage = mpvStageRect();
  if (!stage || stage.width <= 40 || stage.height <= 30) { mpvHide(); mpvBox = null; return; }
  // 页面滚动时原生画面会跟着 #vid 滚出窗口，必须按 #player 的可见区域裁剪，不能画到主窗口外面
  const pr = player.getBoundingClientRect();
  const view = { x: pr.left, y: pr.top, width: pr.width, height: pr.height };
  const hitL = Math.max(stage.x, pr.left), hitT = Math.max(stage.y, pr.top);
  const hitR = Math.min(stage.x + stage.width, pr.right), hitB = Math.min(stage.y + stage.height, pr.bottom);
  if (hitR - hitL < 2 || hitB - hitT < 2) { mpvHide(); mpvBox = null; mpvOvBox = null; mpvOverlayMode(false); return; }

  // 两块窗口：
  //   · 画面窗口 = 视频实际显示区域（按比例 contain，竖屏视频占满整列高度）
  //   · 浮层窗口 = 整个画面区，压在画面之上，自己接收鼠标
  const aspect = (mpvSt.videoW > 0 && mpvSt.videoH > 0) ? mpvSt.videoW / mpvSt.videoH : 0;
  const pic = mpvFitRect(stage, aspect);
  const next = {
    x: Math.round(pic.x), y: Math.round(pic.y),
    width: Math.round(pic.width), height: Math.round(pic.height),
  };
  const vk = Math.round(view.x) + ',' + Math.round(view.y) + ',' + Math.round(view.width) + ',' + Math.round(view.height);
  const moved = !mpvBox || Math.abs(next.x - mpvBox.x) > 1 || Math.abs(next.y - mpvBox.y) > 1
    || Math.abs(next.width - mpvBox.width) > 1 || Math.abs(next.height - mpvBox.height) > 1 || vk !== mpvViewKey;
  if (moved) {
    mpvBox = next;
    mpvViewKey = vk;
    window.idy.mpv.rect({ ...next, view });
  }
  const ov = {
    x: Math.round(stage.x), y: Math.round(stage.y),
    width: Math.round(stage.width), height: Math.round(stage.height),
  };
  if (!mpvOvBox || ov.x !== mpvOvBox.x || ov.y !== mpvOvBox.y
    || ov.width !== mpvOvBox.width || ov.height !== mpvOvBox.height || vk !== mpvOvViewKey) {
    mpvOvBox = ov;
    mpvOvViewKey = vk;
    window.idy.mpv.overlayRect({ ...ov, view });
  }
  if (!mpvShown) {
    mpvShown = true;
    window.idy.mpv.visible(true);
  }
  mpvOverlayMode(true);
}

// 在 stage 里按比例塞进 aspect 的画面（等价于 object-fit: contain）
function mpvFitRect(box, aspect) {
  if (!aspect) return { x: box.x, y: box.y, width: box.width, height: box.height };
  let w = box.width;
  let h = w / aspect;
  if (h > box.height) { h = box.height; w = h * aspect; }
  return { x: box.x + (box.width - w) / 2, y: box.y + (box.height - h) / 2, width: w, height: h };
}

// 主窗口里的浮层原件在 mpv 接管时要让位（visibility:hidden 保留布局盒，方便命中测试）
function mpvOverlayMode(on) {
  if (mpvOverlayOn === !!on) return;
  mpvOverlayOn = !!on;
  // 浮层窗口刚起来时页面可能还没加载完，下一轮强制重发一次
  if (mpvOverlayOn) mpvOvHash = '';
  document.body.classList.toggle('mpv-ov', mpvOverlayOn);
}

function mpvHide(force = false) {
  if (!mpvShown && !force) return;
  mpvShown = false;
  window.idy.mpv.visible(false);
}

// 真正铺满屏幕的弹窗/队列面板/抽屉会盖住画面，先把原生画面收起来；
// 右键菜单是小浮层，不收画面（否则会误以为视频消失）。
// 注意：原生画面窗口和浮层窗口都在主窗口之上，主窗口里的浮层一律被压在下面点不到，
// 所以凡是"打开后需要用户操作"的浮层都要列进来。
function mpvBlocked() {
  if (document.querySelector('#queuePanel:not(.hidden)')) return true;
  // 全部模态框（帮助/选帧/评论/输入/候选），之前只列了 3 个，输入框和候选框会点不到
  if (document.querySelector('.modal:not(.hidden)')) return true;
  // 任务中心抽屉：播放器开着时从顶栏打开，右半边正好压在画面上
  if (document.querySelector('#taskDrawer:not(.hidden)')) return true;
  // 搜索历史下拉：在顶部居中，会落到画面区域里，点历史项会变成切换播放
  if (document.querySelector('#histPop:not(.hidden)')) return true;
  return false;
}

// ---------------- 截帧：画面不在 canvas 里，改问 mpv 要 ----------------

// 返回 Promise<dataURL>；未接管时返回 null，调用方继续走原来的 canvas 路径
function mpvShotFrame() {
  if (!mpvOn) return null;
  return window.idy.mpv.shot().then((r) => (r && r.dataUrl) || '').catch(() => '');
}

mpvInit();
