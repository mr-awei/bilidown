'use strict';

const { app, BrowserWindow, ipcMain, protocol, shell, session, Tray, Menu, nativeImage, powerSaveBlocker, powerMonitor } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { Library, computeSlimPlan } = require('./library');
const { Config } = require('./config');
const { init: initLog, logError, logActivity, readRecent, stats: logStats, clear: logClear } = require('./log');
const dy = require('./bilibili').default;
const { MpvEngine } = require('./mpv');
const { ComponentManager } = require('./components');
let config = null;

app.setName('bilidown');
// 后台/被遮挡/最小化时禁止 Chromium 节流渲染层计时器与网络回调，避免下载/进度更新被降速
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('enable-smooth-scrolling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess');
// 下载/采集主进程提权，避免窗口被遮挡或后台时被 Windows 降级调度
try { os.setPriority(process.pid, os.constants.priority.PRIORITY_HIGH); } catch { }
const isDev = !app.isPackaged;
// 数据目录迁移后，新位置记在 userData/location.json，下次启动从这里读
const LOCATION_FILE = path.join(app.getPath('userData'), 'location.json');
function dataDirOverride() {
  try {
    const j = JSON.parse(fs.readFileSync(LOCATION_FILE, 'utf8'));
    if (j && typeof j.dataDir === 'string' && j.dataDir) return j.dataDir;
  } catch { }
  return '';
}
// 数据/缓存统一放应用 userData（Windows 默认 %APPDATA%\bilidown\data），与源码目录位置解耦；项目挪盘不迁移缓存
const DATA_DIR = process.env.BILIDOWN_DATA_DIR || dataDirOverride() || path.join(app.getPath('userData'), 'data');
// 自动修复的组件放在可写数据目录；mpv 启动候选路径会读这个变量。
process.env.BILIDOWN_COMPONENT_DIR = path.join(DATA_DIR, 'components');

let win = null;
let miniWin = null;
let tray = null;
let isQuitting = false;
let lib = null;
let components = null;
let scanning = false;
let syncing = false;
let thumbWarming = false;
let autoScanTimer = 0;
let autoBackupTimer = 0;
let syncStop = false;
let dupStop = false;
let nearDupStop = false;
let thumbStop = false;
let pinsRunning = false;
let downloading = false;
let downloadStop = false;
let catchUpStop = false;
let profileRunning = false;
let profileStop = false;
let profileState = { running: false, done: 0, total: 0, current: '', startedAt: 0, finishedAt: 0, result: null };
let archiveStop = false;
let coverStop = false;
let coverRunning = false;
let previewJob = null;   // 进度条悬停预览：新请求取消上一次 ffmpeg，避免连续移动时堆积卡顿
let watcher = null;
let watchTimer = 0;
let watchLastRun = 0;
let reconciling = false;
let lastAutoReconcileAt = 0;
let focusReconcileTimer = 0;

// 单实例：两个进程同时写同一个 SQLite 会互相锁死，B站窗口也会互相打断
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    try {
      if (win && !win.isDestroyed()) {
        // 必须走 showMainWindow：否则从托盘隐藏后再次双击图标，hostMinimized 一直为 true，
        // 画面窗口永远不显示，表现为有声无画
        showMainWindow();
      } else if (lib) {
        // 上一次启动可能中途挂了、留下一个没有窗口的进程：这时补一个窗口，而不是装死
        createWindow();
      }
    } catch { }
  });
}

// ---------- 任务中心 ----------
// 所有长任务（扫描/同步/置顶/下载/预热/查重/备份）统一登记，前端只认这一份状态
const tasks = new Map();
let taskSeq = 0;

// IPC 注册统一入口：通道名重复时只记错并跳过，而不是让 Electron 抛错、
// 把后面几百行注册全部中断（之前「启动后一半功能消失」就是这么来的）
const ipcChannels = new Set();
function rpc(channel, fn) {
  if (ipcChannels.has(channel)) {
    logError('ipc', new Error(`通道重复注册，已忽略：${channel}`));
    return;
  }
  ipcChannels.add(channel);
  ipcMain.handle(channel, fn);
}

function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    try { w.webContents.send(channel, payload); } catch { }
  }
}

function taskStart(type, title, extra = {}) {
  const t = { id: 't' + (++taskSeq), type, title, status: 'running', percent: 0, note: '', startedAt: Date.now(), cancelable: true, ...extra };
  tasks.set(t.id, t);
  // 只保留最近 30 条已结束任务，避免任务中心无限膨胀
  const done = [...tasks.values()].filter((x) => x.status !== 'running');
  for (const x of done.slice(0, Math.max(0, done.length - 30))) tasks.delete(x.id);
  broadcast('task:update', t);
  return t;
}

function taskUpdate(t, patch) {
  if (!t) return;
  Object.assign(t, patch);
  if (t.percent !== undefined) t.percent = Math.max(0, Math.min(100, Math.round(Number(t.percent) || 0)));
  broadcast('task:update', t);
}

function taskFinish(t, status = 'done', note = '') {
  if (!t) return;
  t.status = status;
  t.note = note || t.note || '';
  if (status === 'done') t.percent = 100;
  t.endedAt = Date.now();
  broadcast('task:update', t);
}

function taskList() { return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt); }

function ffmpegPath() {
  const cands = ['ffmpeg', 'D:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\ffmpeg\\bin\\ffmpeg.exe'];
  for (const c of cands) {
    if (c === 'ffmpeg') {
      const p = process.env.PATH || '';
      if (p.toLowerCase().includes('ffmpeg')) return 'ffmpeg';
      continue;
    }
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// 定时增量重扫（默认关，设置页开关）
function armAutoScan() {
  if (autoScanTimer) { clearInterval(autoScanTimer); autoScanTimer = 0; }
  if (!lib || lib.meta('autoscan') !== '1') return;
  autoScanTimer = setInterval(() => {
    if (scanning || !win || win.isDestroyed()) return;
    lib.meta('autoscan_at', Date.now());
    startScan(win.webContents, 'incremental');
  }, 30 * 60 * 1000);
}

// 自动备份策略：间隔与保留份数可配，只在本机空闲（没有长任务）时跑
function armAutoBackup() {
  if (autoBackupTimer) { clearInterval(autoBackupTimer); autoBackupTimer = 0; }
  if (!lib || config.get('autoBackup', true) === false) return;
  const hours = Math.max(1, Number(config.get('autoBackupHours', 24)) || 24);
  const keep = Math.max(1, Number(config.get('autoBackupKeep', 10)) || 10);
  const tick = () => {
    try {
      if (!lib || scanning || syncing) return;
      if (lib.backingUp) return;
      const last = Number(lib.meta('last_backup_at') || 0);
      if (last && Date.now() - last < hours * 3600 * 1000) return;
      const task = taskStart('backupAuto', '自动备份数据库', { cancelable: false });
      lib.backupCreate('auto').then((r) => {
        lib.pruneBackups(keep);
        taskFinish(task, 'done', r.name);
      }).catch((e) => { logError('autoBackup', e); taskFinish(task, 'error', e.message); });
    } catch (e) { logError('autoBackup', e); }
  };
  autoBackupTimer = setInterval(tick, Math.min(hours, 6) * 3600 * 1000);
  setTimeout(tick, 90 * 1000);
}

protocol.registerSchemesAsPrivileged([
  // corsEnabled 必须开：渲染层要把视频画到 canvas 导出截帧，跨域会被判定污染
  { scheme: 'idy', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true } }
]);

// 主进程异常只写日志，不弹 Electron 默认的「A JavaScript error occurred」窗口
process.on('uncaughtException', (e) => {
  try { fs.appendFileSync(path.join(DATA_DIR, 'error.log'), `${new Date().toISOString()} ${e && e.stack || e}\n`); } catch (_) { }
});
process.on('unhandledRejection', (e) => { logError('unhandledRejection', e); });

function createMini(workId) {
  if (miniWin && !miniWin.isDestroyed()) {
    // 小窗已经开着：让它换片（以前只聚焦，点了另一条还是播旧的）
    try { miniWin.webContents.send('mini:play', workId); } catch { }
    if (miniWin.isMinimized()) miniWin.restore();
    miniWin.show();
    miniWin.focus();
    return;
  }
  miniWin = new BrowserWindow({
    width: 360, height: 640, minWidth: 240, minHeight: 420,
    frame: false, alwaysOnTop: true, resizable: true, backgroundColor: '#000',
    webPreferences: { preload: path.join(__dirname, '..', 'mini-preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  miniWin.loadFile(path.join(__dirname, '..', 'renderer', 'mini.html'), { query: { id: workId } });
  miniWin.on('closed', () => { miniWin = null; });
}

// 统一重启入口：必须先放开单实例锁再 relaunch，否则新进程抢不到锁直接退出（表现就是「重启后没了」）
function relaunchApp() {
  try { app.releaseSingleInstanceLock(); } catch { }
  try { app.relaunch({ args: process.argv.slice(1) }); } catch { }
  app.exit(0);
}

// ---------- 开发模式热重载 ----------
// 以前改完代码必须手动停掉再 npm start，这里加个零依赖的监听：
// 改 src/main 下的进程代码 → 自动重启；改 src/renderer / preload → 自动刷新窗口
function setupDevReload() {
  if (app.isPackaged || !isDev) return;
  const root = path.join(__dirname, '..');
  let timer = null;
  let mainDirty = false;
  let relaunching = false;
  const fire = () => {
    if (relaunching) return;
    if (!app.isReady() || !BrowserWindow.getAllWindows().some((x) => !x.isDestroyed())) return;
    if (mainDirty) {
      relaunching = true;
      console.log('[dev] 主进程代码已更新，正在重启…');
      relaunchApp();
      return;
    }
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && !x.getParentWindow());
    if (w) {
      console.log('[dev] 界面代码已更新，正在刷新窗口…');
      try { w.webContents.reloadIgnoringCache(); } catch { }
    }
  };
  try {
    fs.watch(root, { recursive: true }, (_evt, file) => {
      if (!file) return;
      const rel = String(file).replace(/\\/g, '/');
      if (!/\.(js|css|html)$/i.test(rel)) return;
      if (/^(node_modules|dist|release|data)\//.test(rel)) return;
      // 主进程 / preload 改动只能靠重启生效，渲染层刷新即可
      if (rel.startsWith('main/') || rel === 'preload.js') mainDirty = true;
      clearTimeout(timer);
      timer = setTimeout(fire, 500);
    });
    console.log('[dev] 热重载已开启：改 src/main → 自动重启，改 src/renderer → 自动刷新');
  } catch (e) {
    logError('devWatch', e);
  }
}

// ---------- 播放内核：libmpv ----------
let mpv = null;
let mpvCssRect = null;   // 渲染层传来的视频矩形（CSS px，相对视口）
let mpvOverlayRect = null; // 渲染层传来的浮层窗口矩形（整个画面区）

function mpvEngine() {
  if (mpv) return mpv;
  // libplacebo 的 HLSL→DXBC 着色器编译一次要 0.5~0.7s；不给缓存目录时每次新格式/尺寸都重编，
  // 表现为从列表进播放页黑屏卡 1~2 秒才出第一帧。固定一个持久缓存目录，编过一次后续直接读缓存
  const shaderCache = path.join(DATA_DIR, 'mpv-shader-cache');
  try { fs.mkdirSync(shaderCache, { recursive: true }); } catch { }
  mpv = new MpvEngine({
    getWindow: () => win,
    extraArgs: [`--gpu-shader-cache-dir=${shaderCache}`],
    // 画面窗口（只放 mpv 原生画面）与浮层窗口（压在画面之上、接收鼠标）分开
    surfaceHtml: path.join(__dirname, '..', 'renderer', 'mpv-video.html'),
    overlayHtml: path.join(__dirname, '..', 'renderer', 'mpv-surface.html'),
    resolveFile: (id) => {
      try {
        const s = String(id);
        // 转码产物走 idy://cache/<文件名>，映射回 data/transcode
        if (s.startsWith('cache/')) {
          const f = path.join(DATA_DIR, 'transcode', s.slice(6).replace(/[^\w.-]/g, ''));
          return fs.existsSync(f) ? f : '';
        }
        const row = lib.db.prepare('SELECT abs_path FROM work WHERE id=?').get(s);
        if (!row || !row.abs_path) return '';
        if (!allowedPath(row.abs_path)) return '';
        return fs.existsSync(row.abs_path) ? row.abs_path : '';
      } catch {
        return '';
      }
    },
  });
  mpv.on('state', (s) => { if (win && !win.isDestroyed()) win.webContents.send('mpv:state', s); });
  mpv.on('fatal', (msg) => { if (win && !win.isDestroyed()) win.webContents.send('mpv:fatal', msg); });
  mpv.on('log', (m) => { if (isDev) console.log('[mpv]', m); });
  // mpv 子窗口吞掉的鼠标事件由它自己的 input.conf 经 IPC 转回来
  mpv.on('input', (payload) => {
    if (win && !win.isDestroyed()) win.webContents.send('mpv:input', payload);
  });
  return mpv;
}

// CSS px（视口坐标）→ 屏幕坐标，画面窗口按这个矩形贴上去。
// 全屏/拖拽窗口时 resize 事件 1 帧能来好几次，逐次同步两个透明子窗口会把 DWM 拖爆，合并到下一帧只应用最新值。
let mpvRectTimer = 0;
function applyMpvRect() {
  if (mpvRectTimer) return;
  mpvRectTimer = setTimeout(() => {
    mpvRectTimer = 0;
    if (!mpv || !win || win.isDestroyed()) return;
    const cb = win.getContentBounds();
    const toScreen = (r) => (r && r.view ? { x: cb.x + r.view.x, y: cb.y + r.view.y, width: r.view.width, height: r.view.height } : null);
    if (mpvCssRect) {
      mpv.setSurfaceRect({
        x: cb.x + mpvCssRect.x,
        y: cb.y + mpvCssRect.y,
        width: mpvCssRect.width,
        height: mpvCssRect.height,
      }, toScreen(mpvCssRect));
    }
    if (mpvOverlayRect) {
      mpv.setOverlayRect({
        x: cb.x + mpvOverlayRect.x,
        y: cb.y + mpvOverlayRect.y,
        width: mpvOverlayRect.width,
        height: mpvOverlayRect.height,
      }, toScreen(mpvOverlayRect));
    }
  }, 16);
}

// 播放页不再强制缩放主窗口：来回进播放/返回列表时窗口反复 unmaximize/setBounds 会造成明显卡顿和跳动
function setPlayerWindow(on) {
  if (!win || win.isDestroyed()) return { ok: false };
  return { ok: true, on: !!on };
}

// 托盘常驻：关闭/最小化可隐藏到托盘，后台采集与下载不中断
function createTray() {
  if (tray) return;
  try {
    const ico = path.join(__dirname, '..', '..', 'build', 'icon.ico');
    const png = path.join(__dirname, '..', '..', 'build', 'icon.png');
    let icon = fs.existsSync(ico) ? nativeImage.createFromPath(ico) : null;
    if (!icon || icon.isEmpty()) {
      icon = fs.existsSync(png) ? nativeImage.createFromPath(png) : null;
      if (icon && !icon.isEmpty()) icon = icon.resize({ width: 32, height: 32 });
    }
    if (!icon || icon.isEmpty()) return;
    tray = new Tray(icon);
    tray.setToolTip('bilidown · 哔哩本地版');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: () => showMainWindow() },
      { type: 'separator' },
      { label: '采集列表', click: () => { showMainWindow(); try { if (win && !win.isDestroyed()) win.webContents.send('tray:nav', '#/collect'); } catch { } } },
      { label: 'UP主管理', click: () => { showMainWindow(); try { if (win && !win.isDestroyed()) win.webContents.send('tray:nav', '#/projects'); } catch { } } },
      { label: '设置', click: () => { showMainWindow(); try { if (win && !win.isDestroyed()) win.webContents.send('tray:nav', '#/settings'); } catch { } } },
      { type: 'separator' },
      { label: '隐藏到托盘', click: () => hideMainToTray() },
      { label: '退出 bilidown', click: () => { isQuitting = true; app.quit(); } }
    ]));
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch (e) { logError('tray', e); }
}
function hideMainToTray() {
  if (!win || win.isDestroyed()) return;
  try { if (mpv) mpv.setHostMinimized(true); } catch { }
  try { win.hide(); } catch { }
  try { if (miniWin && !miniWin.isDestroyed()) miniWin.hide(); } catch { }
  if (tray) { try { tray.setToolTip('bilidown · 哔哩本地版（已隐藏到托盘，单击恢复）'); } catch { } }
}
function showMainWindow() {
  if (!win || win.isDestroyed()) {
    if (lib) createWindow();
    return;
  }
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (mpv) { mpv.setHostMinimized(false); applyMpvRect(); }
  } catch { }
  if (tray) { try { tray.setToolTip('bilidown · 哔哩本地版'); } catch { } }
}

function createWindow() {
  const saved = config ? config.get('windowBounds') : null;
  const opts = {
    width: 1440, height: 900, minWidth: 1080, minHeight: 680,
    show: false, frame: false, backgroundColor: '#161823', title: 'bilidown',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  };
  if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
    opts.width = Math.max(1080, Math.round(saved.width));
    opts.height = Math.max(680, Math.round(saved.height));
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) { opts.x = Math.round(saved.x); opts.y = Math.round(saved.y); }
  }
  win = new BrowserWindow(opts);
  try { win.webContents.setBackgroundThrottling(false); } catch { }
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (process.env.BILIDOWN_HIDDEN === '1') return; win.show(); });
  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));
  // 画面窗口是独立的原生窗口，主窗口一移动/缩放就得跟着挪，否则视频会错位
  for (const ev of ['move', 'resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) {
    win.on(ev, () => applyMpvRect());
  }
  // 主窗口被激活时，系统会把从属窗口按创建顺序抬起来，画面窗口可能盖住浮层窗口，
  // 这里立刻把浮层重新压到最上层，否则第二次进播放器就没法点画面了
  win.on('focus', () => {
    if (mpv) mpv.raiseOverlay();
    scheduleFocusReconcile();
  });
  // 主窗口最小化时，画面窗口和浮层窗口要跟着收起来：
  // 它们是从属窗口，正常会被系统一起隐藏，但浮层是透明窗口，
  // 一旦留在屏幕上就会挡住整块区域、还一直吞鼠标。恢复时再放回去。
  win.on('minimize', () => { if (mpv) mpv.setHostMinimized(true); });
  win.on('restore', () => { if (mpv) { mpv.setHostMinimized(false); applyMpvRect(); } });
  let boundsTimer = 0;
  const saveBounds = () => {
    if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      try { if (config) config.set('windowBounds', win.getBounds()); } catch { }
    }, 400);
  };
  win.on('moved', saveBounds);
  win.on('resized', saveBounds);
  // 关闭按钮：默认隐藏到托盘继续后台运行；从托盘「退出 bilidown」或系统退出时真正关闭
  win.on('close', (e) => {
    if (isQuitting) return;
    let toTray = true;
    try { toTray = config ? config.get('trayOnClose', true) !== false : true; } catch { toTray = true; }
    if (toTray) { e.preventDefault(); hideMainToTray(); }
  });
  win.on('closed', () => {
    win = null;
    if (mpv) { try { mpv.destroy(); } catch { } mpv = null; }
    dy.destroy();
    if (process.platform !== 'darwin') app.quit();
  });
}

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return ({
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac'
  })[ext] || 'application/octet-stream';
}

// 允许读取的本地目录：素材根（只读）与数据目录（缩略图/音频/转码产物）
function allowedPath(p) {
  if (!p) return false;
  return isInside(lib.sourceRoot, p) || isInside(DATA_DIR, p) || (lib.dataDir && isInside(lib.dataDir, p));
}

function serveFile(file, rangeHeader) {
  const stat = fs.statSync(file);
  const size = stat.size;
  let start = 0, end = size - 1, status = 200;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (m) {
      if (m[1]) start = parseInt(m[1], 10);
      if (m[2]) end = parseInt(m[2], 10);
      if (Number.isNaN(start)) start = 0;
      if (Number.isNaN(end) || end >= size) end = size - 1;
      if (start >= size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
      status = 206;
    }
  }
  const stream = fs.createReadStream(file, { start, end });
  return new Response(Readable.toWeb(stream), {
    status,
    headers: {
      'Content-Type': mimeOf(file),
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      // 允许 canvas 读取像素（截帧 / GIF 预览）
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
    }
  });
}

function isInside(root, file) {
  const r = path.resolve(root).toLowerCase();
  const f = path.resolve(file).toLowerCase();
  return f.startsWith(r + path.sep) || f === r;
}

async function startScan(sender, mode = 'full') {
  if (scanning) return { started: false, reason: '扫描已在进行中' };
  scanning = true;
  const task = taskStart('scan', mode === 'incremental' ? '增量扫描素材目录' : '全量重建索引', { mode });
  const worksBefore = lib.stats().works;
  try {
    await lib.scan((p) => {
      if (sender && !sender.isDestroyed()) sender.send('scan:progress', p);
      const label = p.phase === 'write' ? '写入索引' : p.phase === 'skip' ? '跳过' : p.phase === 'start' ? '准备' : '扫描';
      taskUpdate(task, { percent: p.percent || 0, note: `${label} ${p.current || ''} ${p.done || 0}/${p.total || 0}`.replace(/\s+/g, ' ') });
    }, { incremental: mode === 'incremental' });
    // 回填UP主资料最多等 60 秒：个别文件读不出来（网盘占位符等）时不能把整个扫描任务挂死
    const n = await Promise.race([
      lib.backfillAuthors().catch((e) => { logError('backfillAuthors', e); return 0; }),
      new Promise((r) => setTimeout(() => r(0), 60000)),
    ]);
    if (n) {
      if (sender && !sender.isDestroyed()) sender.send('scan:progress', { phase: 'backfill', authors: n });
      taskUpdate(task, { note: `回填UP主资料 ${n} 位` });
    }
    taskFinish(task, 'done');
    // 扫描补齐了磁盘上漏索引的文件：让页面立刻重载，不然搜索页还显示旧条数
    if (lib.stats().works !== worksBefore) broadcast('library:reloaded', { at: Date.now(), reason: 'scan' });
    return { started: true };
  } catch (e) {
    logError('scan', e);
    if (sender && !sender.isDestroyed()) sender.send('scan:progress', { phase: 'error', message: e.message });
    taskFinish(task, 'error', e.message);
    return { started: true, error: e.message };
  } finally {
    scanning = false;
  }
}

async function runReconcile({ auto = false } = {}) {
  if (reconciling || scanning || !lib) {
    return { ok: false, skipped: true, reason: scanning ? '扫描进行中' : '校对进行中' };
  }
  if (!lib.sourceRoot || !fs.existsSync(lib.sourceRoot)) {
    return { ok: false, error: '素材根目录不存在或磁盘未连接，未标记缺失' };
  }
  reconciling = true;
  try {
    const r = await lib.reconcileFiles();
    if (r.ok && (r.missing || r.restored)) {
      broadcast('library:reloaded', { at: Date.now(), reason: 'reconcile', auto, ...r });
    }
    return r;
  } finally {
    reconciling = false;
  }
}

function scheduleFocusReconcile() {
  if (!lib || lib.meta('auto_reconcile') === '0') return;
  clearTimeout(focusReconcileTimer);
  focusReconcileTimer = setTimeout(() => {
    const now = Date.now();
    if (now - lastAutoReconcileAt < 30 * 1000) return;
    lastAutoReconcileAt = now;
    runReconcile({ auto: true }).catch((e) => logError('reconcile', e));
  }, 1200);
}

async function syncAll(sender) {
  if (syncing) return { started: false, reason: '同步已在进行中' };
  syncing = true;
  syncStop = false;
  const authors = lib.authorsForSync();
  const sum = { authors: 0, works: 0 };
  const send = (p) => { if (sender && !sender.isDestroyed()) sender.send('dy:progress', p); };
  const task = taskStart('dySync', '同步B 站稿件数据', { total: authors.length });
  try {
    send({ phase: 'start', total: authors.length, done: 0 });
    for (let i = 0; i < authors.length; i++) {
      const a = authors[i];
      try {
        const r = await lib.syncAuthor(a.id, dy, 2);
        sum.authors += r.author || 0;
        sum.works += r.works || 0;
      } catch (e) { send({ phase: 'item-error', name: a.name, message: e.message }); }
      if (syncStop) {
        send({ phase: 'done', stopped: true, ...sum });
        taskFinish(task, 'cancelled', `已同步 ${sum.authors} 位UP主`);
        return { started: true, stopped: true };
      }
      send({ phase: 'progress', total: authors.length, done: i + 1, current: a.name, works: sum.works });
      taskUpdate(task, { percent: (i + 1) / Math.max(1, authors.length) * 100, note: `${a.name} · 已回填 ${sum.works} 条` });
    }
    lib.meta('dy_synced_at', Date.now());
    send({ phase: 'done', ...sum });
    taskFinish(task, 'done', `${sum.authors} 位UP主 / ${sum.works} 条视频`);
    return { started: true };
  } catch (e) {
    send({ phase: 'error', message: e.message });
    taskFinish(task, 'error', e.message);
    return { started: true, error: e.message };
  } finally {
    syncing = false;
  }
}

const BLOCK_LOG = path.join(DATA_DIR, 'nav-block.log');
const OK_SCHEME = /^(https?|file|idy|data|blob|about|devtools|chrome-extension):/i;
let blockCount = 0;
app.on('web-contents-created', (_e, wc) => {
  const deny = (url, kind) => {
    if (!url || OK_SCHEME.test(url)) return false;
    if (blockCount++ < 400) { try { fs.appendFileSync(BLOCK_LOG, `${new Date().toISOString()} ${kind} ${url} from ${wc.getURL().slice(0, 120)}\n`); } catch (e) { } }
    return true;
  };
  wc.on('will-navigate', (e, url) => { if (deny(url, 'will-navigate')) e.preventDefault(); });
  wc.on('will-redirect', (e, url) => { if (deny(url, 'will-redirect')) e.preventDefault(); });
  wc.on('will-frame-navigate', (e) => { if (deny(e.url, 'will-frame-navigate')) e.preventDefault(); });
  // B站页面会主动跳自家 App 的自定义协议（bilibili:// …），
  // 只要有一条漏网，Windows 就会弹「获取打开此链接的应用」。这里兜底全拦。
  wc.setWindowOpenHandler(({ url }) => (deny(url, 'window-open') ? { action: 'deny' } : { action: 'allow' }));
});

app.setAppUserModelId('com.bilidown.app');
app.whenReady().then(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  initLog(DATA_DIR);
  config = new Config(DATA_DIR);
  lib = new Library(DATA_DIR, { sourceRoot: config.get('sourceRoot', '') });
  components = new ComponentManager({
    dataDir: DATA_DIR,
    resourcesPath: process.resourcesPath,
    appRoot: path.join(__dirname, '..', '..'),
    log: logError,
  });
  components.on('progress', (p) => broadcast('components:progress', p));
  components.on('state', (p) => broadcast('components:state', p));
  // 老库里UP主/合集条数可能是 0（增量扫描只重算扫到的部分），启动自愈一次
  try { lib.refreshCounts(); } catch (e) { logError('refreshCounts', e); }

  // B 站登录态：cookie 额外备份一份，session 被清/升级后自动回灌
  const COOKIE_FILE = path.join(DATA_DIR, 'bili-cookies.json');
  const ACCOUNT_FILE = path.join(DATA_DIR, 'bili-accounts.json');
  const readAccounts = () => { try { const j = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };
  const writeAccounts = (a) => { try { fs.writeFileSync(ACCOUNT_FILE, JSON.stringify(a, null, 2)); } catch { } };
  // 抓取实际跑在 persist:bili 分区，备份/回灌必须对准同一个分区，否则登录态根本没被保存
  const saveCookies = async (nickname = '') => {
    try {
      const cs = await dy.ses.cookies.get({ domain: '.bilibili.com' });
      const list = cs.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, expirationDate: c.expirationDate }));
      fs.writeFileSync(COOKIE_FILE, JSON.stringify(list));
      // 自动快照当前账号，供多账号切换；带上网名，切换时不再只显示一串 UID
      const uidC = cs.find((c) => c.name === 'DedeUserID');
      if (uidC && uidC.value) {
        const accs = readAccounts();
        const uid = String(uidC.value);
        const prev = accs[uid] || {};
        accs[uid] = { uid, nickname: String(nickname || prev.nickname || ''), cookies: list, updatedAt: Date.now() };
        writeAccounts(accs);
      }
    } catch { }
  };
  const restoreCookies = async () => {
    try {
      if (!fs.existsSync(COOKIE_FILE)) return;
      const list = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
      for (const c of list) {
        await dy.restoreCookies([c]);
      }
    } catch { }
  };
  await restoreCookies();
  // 应用已保存的代理/限速设置（定义见 collectSettings 之后）
  setTimeout(() => { try { applyNetSettings(collectSettings()); } catch { } }, 300);
  // 后台预热指纹与 WBI 密钥，不阻塞建窗
  dy.ensure().catch(() => { });
  global.__idySaveCookies = saveCookies;
  global.__idyClearCookies = () => { try { fs.unlinkSync(COOKIE_FILE); } catch { } };

  // 把页面可能触发的自定义协议直接接管成空响应，避免漏网跳转交给 Windows 弹应用选择框
  for (const s of [session.defaultSession, session.fromPartition('persist:bili')]) {
    for (const sch of ['bilibili']) {
      try { s.protocol.handle(sch, () => new Response('', { status: 204 })); } catch (e) { }
    }
  }

  // B 站图片（头像/封面）与视频 CDN 在自家页面之外会被防盗链挡掉，补个 Referer 就能直连
  session.defaultSession.webRequest.onBeforeSendHeaders((details, cb) => {
    if (/bilibili\.com|hdslb\.com|bilivideo\.com|bilivideo\.cn|akamai\.net/i.test(details.url)) {
      details.requestHeaders.Referer = 'https://www.bilibili.com/';
    }
    cb({ requestHeaders: details.requestHeaders });
  });

  protocol.handle('idy', async (request) => {
    try {
      const u = new URL(request.url);
      const id = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
      if (u.host === 'media') {
        const row = lib.db.prepare('SELECT abs_path FROM work WHERE id=?').get(id);
        if (!row || !fs.existsSync(row.abs_path)) return new Response('not found', { status: 404 });
        if (!allowedPath(row.abs_path)) return new Response('forbidden', { status: 403 });
        return serveFile(row.abs_path, request.headers.get('range'));
      }
      if (u.host === 'thumb') {
        const file = await lib.ensureThumb(id);
        if (!file || !fs.existsSync(file)) return new Response('not found', { status: 404 });
        return serveFile(file, request.headers.get('range'));
      }
      if (u.host === 'avatar') {
        const file = await lib.ensureAvatar(id);
        if (!file || !fs.existsSync(file)) return new Response('not found', { status: 404 });
        return serveFile(file, request.headers.get('range'));
      }
      if (u.host === 'cache') {
        // 只放行 data/transcode 里的文件（HEVC/AV1 转码产物）
        const file = path.join(DATA_DIR, 'transcode', id.replace(/[^\w.-]/g, ''));
        if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
        return serveFile(file, request.headers.get('range'));
      }
      return new Response('bad request', { status: 400 });
    } catch (e) {
      return new Response('error: ' + e.message, { status: 500 });
    }
  });

  // ---------- 组件完整性 / 国内镜像修复 ----------
  rpc('components:status', async () => {
    const results = await components.checkAll({ autoFix: false });
    return { appVersion: app.getVersion(), ...components.status(), results };
  });
  rpc('components:check', async () => {
    const results = await components.checkAll({ autoFix: false });
    return { appVersion: app.getVersion(), ...components.status(), results };
  });
  rpc('components:repair', async (_e, id) => {
    if (id) await components.repair(id);
    else await components.checkAll({ autoFix: true });
    return { appVersion: app.getVersion(), ...components.status() };
  });

  // ---------- 播放内核：libmpv ----------
  // 渲染层只跟适配器打交道；找不到 mpv.exe 时 available=false，整条链路回退到 <video>
  rpc('mpv:info', () => mpvEngine().info);
  rpc('mpv:load', (_e, id, startMs) => mpvEngine().load(String(id), Math.max(0, Math.round(startMs || 0))));
  rpc('mpv:loadUrl', (_e, url, startMs, subFile) => mpvEngine().loadUrl(String(url || ''), Math.max(0, Math.round(startMs || 0)), String(subFile || '')));
  rpc('mpv:loadDash', (_e, videoUrl, audioUrl, startMs, subFile) => mpvEngine().loadDash(String(videoUrl || ''), String(audioUrl || ''), Math.max(0, Math.round(startMs || 0)), String(subFile || '')));
  rpc('mpv:addSub', (_e, file, title) => mpvEngine().addSub(String(file || ''), String(title || 'B站弹幕')));
  rpc('mpv:swapAudio', (_e, url, title) => mpvEngine().swapAudio(String(url || ''), String(title || '在线音轨')));
  rpc('mpv:addSecondarySub', (_e, file, title) => mpvEngine().addSecondarySub(String(file || ''), String(title || 'CC字幕')));
  rpc('mpv:clearSecondarySub', () => mpvEngine().clearSecondarySub());
  rpc('mpv:subVisible', (_e, on) => mpvEngine().setSubVisible(!!on));
  rpc('mpv:play', () => { mpvEngine().play(); return true; });
  rpc('mpv:pause', () => { mpvEngine().pause(); return true; });
  rpc('mpv:seek', (_e, ms) => { mpvEngine().seek(Math.max(0, Math.round(ms || 0))); return true; });
  rpc('mpv:speed', (_e, n) => { mpvEngine().setSpeed(n); return true; });
  rpc('mpv:frame', async (_e, n) => mpvEngine().frameStep(Number(n) < 0 ? -1 : 1));
  rpc('mpv:volume', (_e, n) => { mpvEngine().setVolume(n); return true; });
  rpc('mpv:mute', (_e, on) => { mpvEngine().setMute(!!on); return true; });
  rpc('mpv:stop', () => { mpvEngine().stop(); return true; });
  rpc('mpv:tracks', () => mpvEngine().tracks());
  rpc('mpv:setTrack', (_e, kind, id) => mpvEngine().setTrack(String(kind || 'sub'), id));
  // 截帧：mpv 截完顺手读成 dataURL，渲染层拿去当 canvas 的替代品
  rpc('mpv:shot', async () => {
    const r = await mpvEngine().screenshot();
    if (!r || !r.path) return r || { error: '截图失败' };
    try {
      const buf = fs.readFileSync(r.path);
      return { path: r.path, dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
    } catch (e) {
      return { error: e.message };
    }
  });

  // 画面窗口跟随 #vid 的实际位置，用 send 而不是 invoke：拖动窗口时每帧都在更新
  ipcMain.on('mpv:rect', (_e, r) => {
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.width)) return;
    mpvCssRect = r;
    applyMpvRect();
  });
  // 浮层窗口铺满整个画面区（比视频窗口大），压在画面之上并接收鼠标
  ipcMain.on('mpv:orect', (_e, r) => {
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.width)) return;
    mpvOverlayRect = r;
    applyMpvRect();
  });
  // 渲染层在脚本加载期就要知道能不能用 mpv（异步会与首次播放抢跑）
  ipcMain.on('mpv:info-sync', (e) => { e.returnValue = mpvEngine().info; });
  ipcMain.on('mpv:visible', (_e, on) => { if (mpv) mpv.setSurfaceVisible(!!on); });
  // 中间浮层画到画面窗口里（原生画面之上），进度/时间这类状态单独走轻量通道
  ipcMain.on('mpv:overlay', (_e, html) => { if (mpv) mpv.sendOverlay(html); });
  ipcMain.on('mpv:state', (_e, st) => { if (mpv) mpv.sendState(st); });
  ipcMain.on('mpv:preview', (_e, p) => { if (mpv) mpv.sendPreview(p); });
  ipcMain.on('mpv:ctx', (_e, menu) => { if (mpv) mpv.sendCtx(menu); });
  // 浮层窗口页面就绪：让渲染层把浮层 HTML/状态重发一次（否则刚创建时会推空）
  ipcMain.on('mpv:ready', () => { if (win && !win.isDestroyed()) win.webContents.send('mpv:ready'); });
  // surface 窗口盖在画面上，鼠标事件要回传给渲染层，才能继续走原来那套点击/滚轮逻辑
  ipcMain.on('mpv:input', (_e, payload) => {
    if (win && !win.isDestroyed()) win.webContents.send('mpv:input', payload);
  });

  rpc('app:state', () => ({ stats: lib.stats(), scanning, isDev, dataDir: DATA_DIR, sourceRoot: lib.sourceRoot, autoplay: config.get('autoplay', true) }));
  rpc('works:list', (_e, opt) => lib.listWorks(opt || {}));
  rpc('works:featured', (_e, limit, offset) => lib.listFeatured(limit || 40, offset || 0));
  rpc('authors:list', (_e, opt) => lib.listAuthors(opt || {}));
  rpc('authors:get', (_e, id) => lib.getAuthor(id));
  rpc('works:get', (_e, id) => lib.getWork(id));
  rpc('works:parts', (_e, bvid) => lib.workParts(bvid));
  rpc('work:audio', (_e, id) => lib.probeAudio(id));
  rpc('works:search', (_e, text, opt) => lib.search(text, opt || {}));
  rpc('feed:start', (_e, opt) => lib.startFeed(opt || {}));
  rpc('feed:page', (_e, feedId, offset, limit) => lib.feedPage(feedId, offset, limit));

  // ---------- 在线首页（B站推荐流，直接在线播放，不下载） ----------
  rpc('online:home', async (_e, freshIdx = 1) => {
    const list = await dy.recommendHome(freshIdx, 12).catch(() => []);
    return list.map((it) => {
      const owner = it.owner || {};
      return {
        id: 'online:' + it.bvid, online: true, bvid: it.bvid, cid: Number(it.cid) || 0, kind: 'online',
        title: it.title || '', desc: it.desc || '',
        author: owner.name || '', authorId: '', biliMid: owner.mid || 0,
        cover: String(it.pic || '').replace(/^http:\/\//, 'https://'),
        durationMs: (Number(it.duration) || 0) * 1000,
        plays: (it.stat && it.stat.view) || 0, likes: (it.stat && it.stat.like) || 0,
        createdAt: (Number(it.pubdate) || 0) * 1000, media: '',
      };
    });
  });
  const onlineProgCache = new Map();
  const onlineDmCache = new Map();
  const onlineCodecRank = (c) => {
    const s = String(c || '').toLowerCase();
    if (/^avc/.test(s)) return 0;
    if (/^(hev|hvc)/.test(s)) return 1;
    if (/^av01/.test(s)) return 2;
    return 3;
  };
  const onlineAudioMeta = (a) => {
    const codecs = String((a && a.codecs) || '');
    const s = codecs.toLowerCase();
    const kbps = a && a.bandwidth > 0 ? Math.round(a.bandwidth / 1000) : 0;
    let base = '';
    if (/flac|alac|lpcm/.test(s)) base = 'Hi-Res 无损';
    else if (/ec-3|eac3|ac-3/.test(s)) base = '杜比全景声';
    else if (/mp4a|aac/.test(s)) base = 'AAC';
    else if (s) base = s.split('.')[0].toUpperCase();
    else base = '音轨';
    return { key: `${Number(a && a.id) || 0}|${codecs}`, id: Number(a && a.id) || 0, codec: codecs, bandwidth: Number(a && a.bandwidth) || 0, label: base + (kbps ? ' ' + kbps + 'K' : '') };
  };
  rpc('online:stream', async (_e, bvid, cid, opt) => {
    try {
      const bv = String(bvid || '');
      if (!/^BV[0-9A-Za-z]+$/.test(bv)) return { ok: false, error: '无效的视频编号' };
      const o = opt && typeof opt === 'object' ? opt : {};
      const prefQn = Number(o.qn) || 0;
      const prefAudioKey = String(o.audioKey || '');
      let c = Number(cid) || 0;
      let d = null;
      // 卡片已带 cid 时不再多请求一次 detail；换画质/音质也就不会额外打接口
      if (!c) {
        d = await dy.detail(bv).catch(() => null);
        if (!d) return { ok: false, error: '获取视频信息失败' };
        c = Number(d.cid) || 0;
      }
      if (!c) return { ok: false, error: '缺少分P信息' };
      const pk = bv + '|' + c;
      const loadProg = async () => {
        let pe = onlineProgCache.get(pk);
        if (pe && !o.fresh && Date.now() - pe.at <= 5 * 60 * 1000) return pe;
        try {
          const pd = await dy.http('/x/player/playurl', { bvid: bv, cid: c, qn: 80, fnval: 1, fnver: 0, fourk: 1 });
          pe = { at: Date.now(), url: (pd && pd.durl && pd.durl[0] && pd.durl[0].url) || '', q: (pd && pd.quality) || 0 };
        } catch {
          pe = { at: Date.now() - 4 * 60 * 1000, url: (pe && pe.url) || '', q: (pe && pe.q) || 0 };
        }
        onlineProgCache.set(pk, pe);
        if (onlineProgCache.size > 60) onlineProgCache.delete(onlineProgCache.keys().next().value);
        return pe;
      };
      // DASH 与 progressive 回退并行取，直播开始不再串行等两次 playurl 接口
      const [play, pe] = await Promise.all([
        dy.playUrl(bv, c, 127, {}).catch(() => null),
        loadProg(),
      ]);
      const vAll = ((play && play.videos) || []).filter((x) => x && x.url);
      // 同一画质可能有 AVC/HEVC/AV1 多路，选一路兼容性最好的做代表
      const qMap = new Map();
      for (const x of vAll) {
        const id = Number(x.id) || 0;
        const prev = qMap.get(id);
        const rank = onlineCodecRank(x.codecs);
        if (!prev || rank < prev.rank || (rank === prev.rank && (Number(x.bandwidth) || 0) > (Number(prev.stream.bandwidth) || 0))) {
          qMap.set(id, { id, label: Library.qualityLabel(id, x.width, x.height) || (x.height ? x.height + 'P' : '默认画质'), width: Number(x.width) || 0, height: Number(x.height) || 0, codec: String(x.codecs || ''), bandwidth: Number(x.bandwidth) || 0, rank, stream: x });
        }
      }
      const qEntries = [...qMap.values()].sort((a, b) => (b.id - a.id) || (b.bandwidth - a.bandwidth));
      const qualities = qEntries.map(({ rank, stream, ...q }) => q);
      let pickedQ = null;
      if (prefQn && qMap.has(prefQn)) pickedQ = qMap.get(prefQn);
      else if (qEntries.length) pickedQ = qEntries[0];
      const v = pickedQ ? pickedQ.stream : null;
      // 音轨候选：AAC 多码率 / Hi-Res / 杜比
      const aMap = new Map();
      for (const x of ((play && play.audios) || [])) {
        if (!x || !x.url) continue;
        const m = onlineAudioMeta(x);
        if (!aMap.has(m.key)) aMap.set(m.key, { ...m, stream: x });
      }
      const audios = [...aMap.values()].sort((a, b) => b.bandwidth - a.bandwidth).map(({ stream, ...a }) => a);
      let pickedA = prefAudioKey ? [...aMap.values()].find((a) => a.key === prefAudioKey) : null;
      if (!pickedA) pickedA = [...aMap.values()].sort((a, b) => b.bandwidth - a.bandwidth)[0] || null;
      const a = pickedA ? pickedA.stream : null;
      const prog = (pe && pe.url) || '';
      const progQ = (pe && pe.q) || 0;
      if ((!v || !v.url) && !prog) return { ok: false, error: '没有拿到在线播放地址（可能需要登录或视频受限）' };
      const qid = v ? Number(v.id) || 0 : Number(progQ) || 0;
      const width = v ? Number(v.width) || 0 : 0;
      const height = v ? Number(v.height) || 0 : 0;
      const ac = String((a && a.codecs) || '');
      const aMeta = pickedA ? { ...pickedA } : { key: '', id: 0, codec: '', bandwidth: 0, label: '' };
      delete aMeta.stream;
      return {
        ok: true, bvid: bv, cid: c,
        videoUrl: v ? v.url : '', videoBackup: v ? v.backupUrl : '',
        audioUrl: a ? a.url : '', audioBackup: a ? a.backupUrl : '',
        progressiveUrl: prog,
        qualities, audios,
        qualityId: qid,
        qualityLabel: Library.qualityLabel(qid, width, height) || (height ? height + 'P' : ''),
        qualityCodec: v ? String(v.codecs || '') : '',
        width, height,
        audioKey: aMeta.key, audioCodec: ac, audioLabel: aMeta.label || '',
        durationMs: d ? (Number(d.duration) || 0) * 1000 : 0,
      };
    } catch (e) { return { ok: false, error: e.message || '获取播放地址失败' }; }
  });
  // 在线视频进度条预览：B站官方 storyboard 拼图 + 每帧时间表
  const onlineShotCache = new Map();
  rpc('online:videoshot', async (_e, bvid, cid) => {
    try {
      const bv = String(bvid || '').trim();
      if (!/^BV[0-9A-Za-z]+$/.test(bv)) return { ok: false };
      let c = Number(cid) || 0;
      if (!c) {
        const d = await dy.detail(bv).catch(() => null);
        c = Number(d && d.cid) || 0;
      }
      if (!c) return { ok: false };
      const key = bv + '|' + c;
      const hit = onlineShotCache.get(key);
      if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.data;
      const d = await dy.http('/x/player/videoshot', { bvid: bv, cid: c, index: 1 }).catch(() => null);
      const images = Array.isArray(d && d.image) ? d.image.map((u) => { const s = String(u || ''); return s.startsWith('//') ? 'https:' + s : s; }).filter(Boolean) : [];
      const index = Array.isArray(d && d.index) ? d.index.map((n) => Number(n) || 0) : [];
      const xlen = Number(d && d.img_x_len) || 0, ylen = Number(d && d.img_y_len) || 0;
      if (!images.length || index.length < 2 || !xlen || !ylen) return { ok: false };
      const data = { ok: true, images, index, xlen, ylen, xs: Number(d.img_x_size) || 160, ys: Number(d.img_y_size) || 90 };
      // B站 CDN 对 file:// 来源的 Referer 会 403，由主进程带正确 Referer 拉成 dataURL 再交给界面
      const fetchShot = async (u) => {
        try {
          const r = await fetch(u, {
            headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': dy.userAgent || 'Mozilla/5.0' },
            signal: AbortSignal.timeout(12000),
          });
          if (!r.ok) return '';
          const b = Buffer.from(await r.arrayBuffer());
          if (!b.length) return '';
          const ct = String(r.headers.get('content-type') || 'image/jpeg').split(';')[0] || 'image/jpeg';
          return `data:${ct};base64,` + b.toString('base64');
        } catch { return ''; }
      };
      const shots = await Promise.all(images.map(fetchShot));
      if (!shots.some(Boolean)) return { ok: false };
      data.images = shots;
      onlineShotCache.set(key, { at: Date.now(), data });
      if (onlineShotCache.size > 12) onlineShotCache.delete(onlineShotCache.keys().next().value);
      return data;
    } catch { return { ok: false }; }
  });
  // 在线首页弹幕：拉 XML 转 ASS 写缓存，播放内核按 file-loaded 时机挂载
  rpc('online:danmaku', async (_e, cid) => {
    try {
      const c = Number(cid) || 0;
      if (!c) return { ok: false, error: '缺少分P信息', empty: true };
      const key = String(c);
      const hit = onlineDmCache.get(key);
      if (hit && Date.now() - hit.at < 30 * 60 * 1000 && fs.existsSync(hit.file) && fs.statSync(hit.file).size > 0) {
        return { ok: true, file: hit.file, count: hit.count, cached: true };
      }
      const list = await dy.danmaku(c).catch(() => []);
      if (!Array.isArray(list) || !list.length) return { ok: false, error: '该视频暂无弹幕', empty: true };
      const st = collectSettings();
      const dir = path.join(DATA_DIR, 'cache', 'danmaku');
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, c + '.ass');
      const text = Library.danmakuText(list, 'ass', { fontSize: st.dmFontSize, opacity: st.dmOpacity, color: st.dmColor, font: st.dmFont, area: st.dmArea });
      await fs.promises.writeFile(file, text, 'utf8');
      if (!fs.existsSync(file) || !fs.statSync(file).size) return { ok: false, error: '弹幕文件生成失败' };
      onlineDmCache.set(key, { at: Date.now(), file, count: list.length });
      if (onlineDmCache.size > 80) onlineDmCache.delete(onlineDmCache.keys().next().value);
      return { ok: true, file, count: list.length };
    } catch (e) { return { ok: false, error: e.message || '弹幕加载失败' }; }
  });
  // 作品页：完整取回 B 站稿件信息（标题/简介/UP主/互动数据/荣誉/标签/分P/联合投稿/在线人数）
  const onlineInfoCache = new Map();
  rpc('online:videoInfo', async (_e, bvid) => {
    try {
      const bv = String(bvid || '').trim();
      if (!/^BV[0-9A-Za-z]+$/.test(bv)) return { ok: false, error: '无效的B站视频编号' };
      const hit = onlineInfoCache.get(bv);
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
      const v = await dy.http('/x/web-interface/view', { bvid: bv }).catch(() => null);
      if (!v) return { ok: false, error: '获取B站视频信息失败' };
      const [tagsRaw, rel, onlineRaw] = await Promise.all([
        dy.http('/x/tag/archive/tags', { bvid: bv }).catch(() => null),
        (v.owner && v.owner.mid) ? dy.http('/x/relation/stat', { vmid: v.owner.mid }).catch(() => null) : Promise.resolve(null),
        (v.cid && v.aid) ? dy.http('/x/player/online/total', { aid: v.aid, cid: v.cid, bvid: bv }).catch(() => null) : Promise.resolve(null),
      ]);
      const owner = v.owner || {};
      const st = v.stat || {};
      const dim = v.dimension || {};
      const honor = ((v.honor_reply && v.honor_reply.honor) || []).map((h) => String((h && h.desc) || '')).filter(Boolean);
      const pages = (v.pages || []).map((p) => ({
        cid: Number(p.cid) || 0, page: Number(p.page) || 0, part: String(p.part || ''),
        durationMs: (Number(p.duration) || 0) * 1000,
      }));
      const staff = (v.staff || []).map((s) => ({
        mid: String(s.mid || ''), name: String(s.name || ''), role: String(s.title || s.role || ''), face: String(s.face || '').replace(/^http:\/\//, 'https://'),
      }));
      const tags = (Array.isArray(tagsRaw) ? tagsRaw : []).map((t) => String((t && t.tag_name) || '')).filter(Boolean);
      const data = {
        ok: true, bvid: bv, aid: Number(v.aid) || 0, cid: Number(v.cid) || 0,
        title: String(v.title || ''), desc: String(v.desc || ''),
        pubdate: (Number(v.pubdate) || Number(v.ctime) || 0) * 1000,
        durationMs: (Number(v.duration) || 0) * 1000,
        tname: String(v.tname || v.tname_v2 || ''),
        dynamic: String(v.dynamic || ''),
        copyright: Number(v.copyright) || 0,
        noReprint: !!(v.rights && v.rights.no_reprint),
        aiText: String((v.argue_info && v.argue_info.argue_msg) || ''),
        honor, honorAll: honor,
        stat: {
          view: Number(st.view) || 0, danmaku: Number(st.danmaku) || 0, reply: Number(st.reply) || 0,
          like: Number(st.like) || 0, coin: Number(st.coin) || 0, favorite: Number(st.favorite) || 0,
          share: Number(st.share) || 0, hisRank: Number(st.his_rank) || 0,
        },
        owner: {
          mid: String(owner.mid || ''), name: String(owner.name || ''), face: String(owner.face || '').replace(/^http:\/\//, 'https://'),
          fans: Number((rel && rel.follower) || 0),
        },
        dimension: { width: Number(dim.width) || 0, height: Number(dim.height) || 0 },
        pages, staff, tags,
        watching: String((onlineRaw && onlineRaw.total) || ''),
        season: (v.ugc_season && v.ugc_season.title) ? { title: String(v.ugc_season.title), epCount: Number(v.ugc_season.ep_count) || 0 } : null,
      };
      onlineInfoCache.set(bv, { at: Date.now(), data });
      if (onlineInfoCache.size > 80) onlineInfoCache.delete(onlineInfoCache.keys().next().value);
      return data;
    } catch (e) { return { ok: false, error: e.message || '获取B站视频信息失败' }; }
  });

  // ---------- 作品页互动：按 B 站账号真实逻辑 ----------
  const wrapBiliAction = async (fn) => {
    try { await fn(); return { ok: true }; }
    catch (e) {
      const msg = (e && e.message) || '操作失败';
      return { ok: false, error: msg, needLogin: !!(e && e.needLogin) || /未登录|-101/.test(msg) };
    }
  };
  rpc('bili:state', async (_e, bvid, mid) => {
    try { return await dy.archiveState(bvid, mid); }
    catch (e) { return { ok: false, error: e.message || '查询失败', loggedIn: false }; }
  });
  rpc('bili:like', (_e, bvid, on, aid) => wrapBiliAction(() => dy.likeArchive(bvid, !!on, aid)));
  rpc('bili:coin', (_e, bvid, count, aid) => wrapBiliAction(() => dy.coinArchive(bvid, count, true, aid)));
  rpc('bili:fav', (_e, bvid, aid, on) => wrapBiliAction(() => dy.favArchive(bvid, aid, !!on)));
  rpc('bili:follow', (_e, mid, on) => wrapBiliAction(() => dy.followUser(mid, !!on)));
  rpc('bili:danmaku', (_e, bvid, cid, msg, progressMs) => wrapBiliAction(() => dy.sendDanmaku(bvid, cid, msg, progressMs)));

  // ---------- 作品页 CC 字幕（B 站 player/v2 字幕列表，转 SRT 交给 mpv 副字幕轨） ----------
  const onlineSubCache = new Map();
  const getOnlineSubs = async (bvid, cid) => {
    const key = String(bvid) + '|' + Number(cid || 0);
    const hit = onlineSubCache.get(key);
    if (hit && Date.now() - hit.at < (hit.list.length ? 10 * 60 * 1000 : 20 * 1000)) return hit.list;
    let list = [];
    try { list = await dy.subtitle(String(bvid || ''), Number(cid) || 0); } catch { list = []; }
    // 空结果多为 B 站接口波动，只短缓存 20s，避免长时间误判“无字幕”
    if (list.length) {
      onlineSubCache.set(key, { at: Date.now(), list });
      if (onlineSubCache.size > 60) onlineSubCache.delete(onlineSubCache.keys().next().value);
    }
    return list;
  };
  const srtTime = (sec) => {
    const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms % 3600000 / 60000))}:${p(Math.floor(ms % 60000 / 1000))},${p(ms % 1000, 3)}`;
  };
  rpc('online:subtitles', async (_e, bvid, cid) => {
    try {
      const list = await getOnlineSubs(bvid, cid);
      return { ok: true, list: list.map((s) => ({ lan: String(s.lan || ''), lanDoc: String(s.lanDoc || s.lan || '') })).filter((s) => s.lan) };
    } catch (e) { return { ok: false, error: e.message || '字幕列表获取失败', list: [] }; }
  });
  rpc('online:subtitleFile', async (_e, bvid, cid, lan) => {
    try {
      const key = String(lan || '');
      const list = await getOnlineSubs(bvid, cid);
      const hit = list.find((s) => String(s.lan || '') === key);
      if (!hit || !Array.isArray(hit.items) || !hit.items.length) return { ok: false, error: '未找到该字幕' };
      const dir = path.join(DATA_DIR, 'cache', 'subtitle');
      await fs.promises.mkdir(dir, { recursive: true });
      const safe = key.replace(/[^A-Za-z0-9_-]/g, '_');
      const file = path.join(dir, `${Number(cid) || 0}-${safe}.srt`);
      const out = [];
      hit.items.forEach((it, i) => {
        const text = String(it.text || '').replace(/\r/g, '').trim();
        if (!text) return;
        out.push(String(i + 1), `${srtTime(it.from)} --> ${srtTime(it.to)}`, text, '');
      });
      if (!out.length) return { ok: false, error: '字幕内容为空' };
      await fs.promises.writeFile(file, out.join('\n'), 'utf8');
      if (!fs.existsSync(file) || !fs.statSync(file).size) return { ok: false, error: '字幕文件生成失败' };
      return { ok: true, file, lanDoc: hit.lanDoc || key };
    } catch (e) { return { ok: false, error: e.message || '字幕加载失败' }; }
  });

  rpc('fav:toggle', (_e, id) => ({ liked: lib.toggleFav(id) }));
  rpc('fav:list', (_e, offset, limit) => lib.listFavs(offset || 0, limit || 60));
  rpc('fav:is', (_e, id) => lib.isFav(id));
  rpc('like:toggle', (_e, id) => ({ liked: lib.toggleLike(id) }));
  rpc('like:is', (_e, id) => lib.isLiked(id));
  rpc('watch:save', (_e, id, pos, dur, done) => lib.saveWatch(id, pos, dur, done));
  rpc('watch:get', (_e, id) => lib.getWatch(id));
  rpc('history:list', (_e, offset, limit) => lib.listHistory(offset || 0, limit || 60));
  rpc('scan:start', (e, mode) => startScan(e.sender, mode === 'incremental' ? 'incremental' : 'full'));
  rpc('scan:cancel', () => { lib.cancelScan(); return true; });
  rpc('scan:status', () => ({ scanning, progress: lib.scanProgress, stats: lib.stats() }));
  rpc('files:reconcile', () => runReconcile({ auto: false }));

  // ---------- 素材根目录 ----------
  rpc('settings:sourceRoot', () => ({ sourceRoot: lib.sourceRoot, exists: !!(lib.sourceRoot && fs.existsSync(lib.sourceRoot)) }));
  rpc('settings:chooseSourceRoot', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(win, { title: '选择素材根目录（UP主视频文件夹）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    config.set('sourceRoot', dir);
    lib.sourceRoot = dir;
    lib.meta('source_root', dir);
    // 换了根目录，旧的目录指纹全部作废，否则增量会误跳过
    lib.meta('author_mtimes', '{}');
    lib.meta('author_sigs', '{}');
    lib.storageCache = null;
    try { armWatcher(); } catch { }
    return { ok: true, sourceRoot: dir };
  });

  // ---------- 账号修复中心 ----------
  rpc('repair:list', () => lib.repairList());
  rpc('author:candidates', (_e, name) => dy.searchUsers(name).catch((e) => { logError('searchUsers', e); return []; }));
  rpc('author:setSecOnly', async (_e, id, sec) => {
    const r = await bindAuthorSec(id, sec, 'repair-center');
    if (r.ok) broadcast('library:reloaded', { at: Date.now(), reason: 'setSecOnly' });
    return r;
  });
  rpc('repair:fillAvatars', async () => {
    try { return await lib.fillAvatars(); } catch (e) { logError('fillAvatars', e); return { total: 0, ok: 0, error: e.message }; }
  });
  rpc('pins:openVideo', (_e, awemeId) => {
    const id = String(awemeId || '').trim();
    if (!id) return false;
    shell.openExternal('https://www.bilibili.com/video/' + id);
    return true;
  });

  // ---------- 存储分析 ----------
  rpc('storage:stats', (_e, force) => lib.storageStats(!!force));
  // 无损降档核算：拉取 B站 playurl 当前账号真实返回的 DASH 流 bandwidth，按人眼视觉指标（60 ppd）筛选
  // 缓存 7 天；可按观看条件（屏幕英寸 / 观看距离 cm）反复重算，无需重新请求
  let slimRunning = false, slimStop = false;
  const slimSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  rpc('slim:plan', async (e, opt) => {
    if (slimRunning) return { ok: false, error: '已有核算任务在进行中，请稍候' };
    const o = opt && typeof opt === 'object' ? opt : {};
    const screenIn = Number(o.screenIn) || 27, distCm = Number(o.distCm) || 110;
    const doProbe = !!o.probe, force = !!o.force;
    const works = lib.slimCandidates();
    const probes = new Map();
    const TTL = 7 * 86400000;
    const now = Date.now();
    for (const r of lib.db.prepare('SELECT * FROM stream_probe').all()) {
      if (!r.ok || !r.streams || now - (r.at || 0) > TTL) continue;
      try { probes.set(r.work_id, { ok: true, streams: JSON.parse(r.streams), audioBandwidth: Number(r.audio_bw) || 0 }); } catch { }
    }
    const todo = works.filter((w) => !probes.has(w.id) || force);
    let done = 0, failed = 0, canceled = false;
    if (doProbe && todo.length) {
      slimRunning = true; slimStop = false;
      const total = todo.length;
      const send = (extra) => { try { if (e.sender && !e.sender.isDestroyed()) e.sender.send('slim:progress', { done, total, ...extra }); } catch { } };
      send({ phase: 'probe', title: '' });
      try {
        for (const w of todo) {
          if (slimStop) { canceled = true; break; }
          const bvid = String(w.bvid || '');
          let cid = 0, streams = [], audioBw = 0, err = '';
          try {
            const d = await dy.detail(bvid);
            if (!d) throw new Error('无法获取稿件信息（可能需要登录）');
            cid = Number(d.cid) || 0;
            const pn = (() => { const m = /_P(\d+)(?=\D|$)/i.exec(String(w.filename || '')); return m ? Number(m[1]) || 0 : 0; })();
            if (pn > 1 && Array.isArray(d.pages)) {
              const pg = d.pages.find((x) => Number(x.page) === pn);
              if (pg && pg.cid) cid = Number(pg.cid);
            }
            if (!cid) throw new Error('缺少分P信息');
            const play = await dy.playUrl(bvid, cid, 127, {});
            streams = (play.videos || [])
              .filter((x) => x && x.id && x.bandwidth > 0)
              .map((x) => ({ id: Number(x.id) || 0, width: Number(x.width) || 0, height: Number(x.height) || 0, bandwidth: Number(x.bandwidth) || 0, codecs: String(x.codecs || '') }));
            audioBw = Math.max(0, ...(play.audios || []).map((a) => Number(a && a.bandwidth) || 0));
            if (!streams.length) throw new Error('B站未返回可用清晰度（未登录时只给到 720P，4K / 1080P+ 需登录或大会员）');
          } catch (err2) {
            err = (err2 && err2.message) || '获取失败';
            failed++;
          }
          const ok = streams.length > 0;
          try {
            lib.db.prepare(`INSERT INTO stream_probe(work_id,bvid,cid,at,ok,error,streams,audio_bw) VALUES(?,?,?,?,?,?,?,?)
              ON CONFLICT(work_id) DO UPDATE SET bvid=excluded.bvid,cid=excluded.cid,at=excluded.at,ok=excluded.ok,error=excluded.error,streams=excluded.streams,audio_bw=excluded.audio_bw`)
              .run(w.id, bvid, cid, Date.now(), ok ? 1 : 0, err, JSON.stringify(streams), audioBw);
          } catch { }
          if (ok) probes.set(w.id, { ok: true, streams, audioBandwidth: audioBw });
          done++;
          send({ phase: 'probe', title: w.title || '', failed });
          await slimSleep(260 + Math.round(Math.random() * 240));
        }
      } finally { slimRunning = false; }
    }
    const plan = computeSlimPlan(works, probes, { screenIn, distCm });
    const pending = works.filter((w) => !probes.has(w.id)).length;
    return { ok: true, probeRan: doProbe && todo.length > 0, canceled, probeTotal: todo.length, probed: done, failed, pending, candidateTotal: works.length, cached: works.length - pending, ...plan };
  });
  rpc('slim:cancel', () => { slimStop = true; return true; });
  // 查重要跑几万次文件读取，必须登记成任务、给出进度、允许取消，否则界面像卡死
  rpc('storage:duplicates', async (e) => {
    const task = taskStart('dedup', '检测重复文件', { cancelable: true });
    dupStop = false;
    try {
      const groups = await lib.duplicateGroups(
        (p) => {
          const percent = p.total ? Math.round(p.done / p.total * 100) : 0;
          taskUpdate(task, { percent, note: `已比对 ${p.done}/${p.total} 个候选文件` });
          try { if (!e.sender.isDestroyed()) e.sender.send('dedup:progress', { ...p, percent }); } catch { }
        },
        () => dupStop,
      );
      taskFinish(task, dupStop ? 'cancelled' : 'done', `${groups.length} 组重复`);
      return groups;
    } catch (err) {
      taskFinish(task, 'error', err.message);
      return [];
    }
  });
  rpc('storage:dupCancel', () => { dupStop = true; return true; });
  // 深度查重：视频内容指纹（增量缓存 work_fp，可停可续）
  rpc('storage:nearDupStats', () => lib.fpStats());
  rpc('storage:nearDup', async (e) => {
    const task = taskStart('nearDup', '深度查重（视频指纹）', { cancelable: true });
    nearDupStop = false;
    const send = (p) => {
      const percent = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
      const note = p.phase === 'fp' ? `计算视频指纹 ${p.done}/${p.total}` : (p.phase === 'near' ? `比对相似视频 ${p.done}/${p.total}` : '');
      taskUpdate(task, { percent, note });
      try { if (!e.sender.isDestroyed()) e.sender.send('nearDup:progress', { ...p, percent }); } catch { }
    };
    try {
      const r = await lib.nearDuplicateGroups({ onProgress: send, shouldStop: () => nearDupStop });
      const n = r && r.groups ? r.groups.length : 0;
      taskFinish(task, nearDupStop ? 'cancelled' : 'done', nearDupStop ? '已取消（已算的指纹保留，下次接着算）' : `${n} 组疑似重复 · 指纹 ${(r && r.scanned) || 0} 条`);
      return r;
    } catch (err) {
      logError('nearDup', err);
      taskFinish(task, 'error', err.message);
      return { ok: false, error: err.message, groups: [] };
    }
  });
  rpc('storage:nearDupCancel', () => { nearDupStop = true; return true; });

  // ---------- 标题导出 ----------
  rpc('export:desc', async (_e, scope) => {
    const { dialog } = require('electron');
    const rows = lib.exportDescriptions(scope || {});
    const r = await dialog.showSaveDialog(win, { title: '导出标题', defaultPath: 'bilidown-标题.txt', filters: [{ name: '文本', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return null;
    const text = rows.map((x) => [x.author, x.title, x.desc, x.url].filter(Boolean).join(' | ')).join('\n');
    await require('node:fs/promises').writeFile(r.filePath, text, 'utf8');
    return { path: r.filePath, n: rows.length };
  });

  // ---------- 备份 / 恢复 ----------
  rpc('backup:create', async (e) => {
    const task = taskStart('backup', '备份数据库', { cancelable: false });
    try {
      const r = await lib.backupCreate('manual', (p) => {
        taskUpdate(task, { percent: p.percent || 0, note: '正在复制数据库' });
        try { if (!e.sender.isDestroyed()) e.sender.send('backup:progress', p); } catch { }
      });
      taskFinish(task, 'done', r.name);
      return { ok: true, ...r };
    } catch (err) {
      logError('backup', err);
      taskFinish(task, 'error', err.message);
      return { ok: false, error: err.message };
    }
  });
  rpc('backup:list', () => lib.backupList());
  rpc('backup:restore', async (_e, file) => {
    const task = taskStart('restore', '恢复数据库备份', { cancelable: false });
    try {
      const r = await lib.backupRestore(file, (p) => taskUpdate(task, { percent: p.percent || 0, note: p.phase === 'restore' ? '正在覆盖当前库' : '正在快照当前库' }));
      taskFinish(task, 'done', '已恢复');
      // 恢复后所有窗口的页面状态都要失效，否则还在显示旧数据
      broadcast('library:reloaded', { at: Date.now(), snapshot: r && r.snapshot ? r.snapshot.name : '' });
      return { ok: true, snapshot: r && r.snapshot };
    } catch (e) {
      logError('restore', e);
      taskFinish(task, 'error', e.message);
      return { ok: false, error: e.message };
    }
  });
  rpc('backup:policy', (_e, next) => {
    if (next === undefined) {
      return {
        on: config.get('autoBackup', true) !== false,
        hours: Number(config.get('autoBackupHours', 24)) || 24,
        keep: Number(config.get('autoBackupKeep', 10)) || 10,
        last: Number(lib.meta('last_backup_at') || 0),
        list: lib.backupList(),
      };
    }
    if (next.on !== undefined) config.set('autoBackup', !!next.on);
    if (next.hours) config.set('autoBackupHours', Math.max(1, Number(next.hours) || 24));
    if (next.keep) config.set('autoBackupKeep', Math.max(1, Number(next.keep) || 10));
    armAutoBackup();
    return { on: config.get('autoBackup', true) !== false, hours: Number(config.get('autoBackupHours', 24)), keep: Number(config.get('autoBackupKeep', 10)) };
  });

  // ---------- 自动连播 ----------
  rpc('settings:autoplay', (_e, on) => {
    if (on === undefined) return { on: config.get('autoplay', true) };
    config.set('autoplay', !!on);
    return { on: !!on };
  });
  rpc('dy:status', async () => {
    const s = await dy.loginState().catch(() => ({ loggedIn: false }));
    if (s.loggedIn && global.__idySaveCookies) await global.__idySaveCookies();
    return { ...s, syncing, syncedAt: Number(lib.meta('dy_synced_at') || 0), authors: lib.authorsForSync().length };
  });
  rpc('dy:sync', (e) => syncAll(e.sender));
  rpc('dy:syncStop', () => { syncStop = true; return true; });
  let pinsStop = false;
  rpc('author:syncPins', async (e) => {
    // 置顶任务必须防重入：连点两次会同时开两条 8 秒间隔的抓取，直接把账号打进风控
    if (pinsRunning) return { ok: false, error: '置顶补齐已在进行中', running: true };
    pinsRunning = true;
    pinsStop = false;
    const task = taskStart('pins', '补齐UP主置顶', { cancelable: true });
    try {
      const r = await lib.syncPins(dy, {
        delay: 8000,
        onProgress: (p) => {
          try { e.sender.send('pins:progress', p); } catch { }
          const percent = p.total ? Math.round((p.done || 0) / p.total * 100) : 0;
          taskUpdate(task, { percent, note: `${p.name || ''}${p.reason ? ' · ' + p.reason : ''} · 已补 ${p.tops || 0} 条` });
        },
        shouldStop: () => pinsStop,
      });
      taskFinish(task, pinsStop ? 'cancelled' : (r && r.failed ? 'done' : 'done'), `${(r && r.ok) || 0}/${(r && r.total) || 0} 位UP主`);
      return r;
    } catch (err) {
      taskFinish(task, 'error', err.message);
      throw err;
    } finally {
      pinsRunning = false;
    }
  });
  rpc('author:pinsStop', () => { pinsStop = true; return true; });
  rpc('author:setSec', async (e, id, text) => lib.setSecAndSync(dy, id, text));
  rpc('author:setSecBulk', async (e, text) => lib.setSecBulk(dy, text));
  rpc('dy:showWindow', async () => {
    try {
      await dy.ensure();
      if (dy.win && !dy.win.isDestroyed()) { dy.win.show(); dy.win.focus(); return { shown: true, url: dy.win.webContents.getURL() }; }
    } catch (err) { return { shown: false, error: err.message }; }
    return { shown: false };
  });
  rpc('dy:syncAuthor', async (_e, id) => lib.syncAuthor(id, dy, 2));
  rpc('dy:login', async (e) => {
    const r = await dy.login().catch((err) => ({ loggedIn: false, error: err.message }));
    if (r && r.loggedIn) {
      const user = r.user || await dy.self().catch(() => null);
      lib.meta('dy_login_at', String(Date.now()));
      if (global.__idySaveCookies) await global.__idySaveCookies(user && user.nickname);
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('dy:login:done', { loggedIn: true, user });
      return { ...r, user };
    }
    return r;
  });
  rpc('dy:logout', async () => {
    await dy.logout().catch(() => { });
    if (global.__idyClearCookies) global.__idyClearCookies();
    lib.meta('dy_login_at', '0');
    return { loggedIn: false };
  });
    rpc('dy:following', async (_e, offset = 0, count = 20) => dy.following(offset, count).catch(() => null));
  rpc('dy:accountsList', async () => {
    const cs = await dy.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
    const cur = (cs.find((c) => c.name === 'DedeUserID') || {}).value || '';
    const accs = readAccounts();
    return { current: String(cur), accounts: Object.values(accs).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((a) => ({ uid: a.uid, nickname: a.nickname || '', updatedAt: a.updatedAt || 0, cookies: (a.cookies || []).length })) };
  });
  rpc('dy:accountSwitch', async (_e, uid) => {
    const accs = readAccounts();
    const a = accs[String(uid || '')];
    if (!a || !Array.isArray(a.cookies) || !a.cookies.length) return { ok: false, error: '账号快照不存在' };
    try {
      await dy.ses.clearStorageData({ storages: ['cookies'] }).catch(() => { });
      await dy.restoreCookies(a.cookies);
      const user = await dy.self().catch(() => null);
      await saveCookies(user && user.nickname);
      return { ok: true, uid: String(uid), user };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  rpc('dy:accountRemove', async (_e, uid) => {
    const accs = readAccounts();
    if (accs[String(uid || '')]) { delete accs[String(uid || '')]; writeAccounts(accs); }
    return { ok: true };
  });
  rpc('dy:cookieExport', async () => {
    const cs = await dy.ses.cookies.get({ domain: '.bilibili.com' }).catch(() => []);
    const list = cs.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, expirationDate: c.expirationDate }));
    return { ok: true, json: JSON.stringify(list, null, 2), count: list.length };
  });
  rpc('dy:cookieImport', async (_e, text) => {
    try {
      let list = JSON.parse(String(text || '').trim());
      if (list && !Array.isArray(list) && list.cookies) list = list.cookies;
      if (!Array.isArray(list) || !list.length) return { ok: false, error: 'Cookie JSON 为空或格式不对' };
      const valid = list.filter((c) => c && c.name && c.value != null).map((c) => ({
        domain: c.domain || '.bilibili.com', path: c.path || '/', name: c.name, value: String(c.value),
        secure: c.secure !== false, httpOnly: !!c.httpOnly, expirationDate: Number(c.expirationDate) || undefined,
      }));
      if (!valid.length) return { ok: false, error: '没有可导入的 Cookie 字段' };
      await dy.restoreCookies(valid);
      const user = await dy.self().catch(() => null);
      await saveCookies(user && user.nickname);
      const st = await dy.loginState().catch(() => ({ loggedIn: false }));
      return { ok: true, count: valid.length, loggedIn: !!st.loggedIn };
    } catch (e) { return { ok: false, error: '导入失败：' + e.message }; }
  });
  rpc('dy:probe', async () => dy.probe());
  rpc('dy:mine', async () => {
    const st = await dy.loginState().catch(() => ({ loggedIn: false }));
    if (!st.loggedIn) return { loggedIn: false };
    const user = await dy.self().catch(() => null);
    return { loggedIn: true, user };
  });
  rpc('shell:reveal', (_e, p) => {
    if (!p || !fs.existsSync(p)) return false;
    if (fs.statSync(p).isDirectory()) shell.openPath(p); else shell.showItemInFolder(p);
    return true;
  });
  rpc('shell:dirSpace', (_e, dir) => {
    try {
      let p = String(dir || '');
      while (p && !fs.existsSync(p)) { const up = path.dirname(p); if (up === p) break; p = up; }
      if (!p || !fs.existsSync(p)) return null;
      const s = fs.statfsSync(p);
      return { dir: p, free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
    } catch { return null; }
  });
  rpc('shell:openExternal', (_e, url) => {
    if (!/^https?:/i.test(String(url || ''))) return false;
    shell.openExternal(url);
    return true;
  });
  rpc('work:dyRefresh', async (_e, id) => {
    const r = await lib.refreshWorkFromDouyin(id, dy).catch((e) => { logError('dyRefresh', e); return { ok: false, reason: e.message }; });
    if (r && r.ok && win && !win.isDestroyed()) {
      try { win.webContents.send('work:dy', r.work); } catch { }
    }
    return r;
  });
  rpc('library:import', async (_e, paths) => lib.importPaths(Array.isArray(paths) ? paths : []));
  rpc('mini:open', (_e, id) => { createMini(id); return true; });

  // ---------- 合集 / 标签 ----------
  rpc('col:list', () => lib.listCollections());
  rpc('col:save', (_e, name, id, kind) => lib.saveCollection(name, id, kind || 'collection'));
  rpc('col:del', (_e, id) => lib.deleteCollection(id));
  rpc('col:add', (_e, colId, workId) => lib.collectionAdd(colId, workId));
  rpc('col:remove', (_e, colId, workId) => lib.collectionRemove(colId, workId));
  rpc('col:works', (_e, id, offset, limit) => lib.collectionWorks(id, offset || 0, limit || 60));
  rpc('mix:count', (_e, id) => lib.mixItemCount(id));
  rpc('mix:listAll', () => lib.listAllMixes());
  rpc('mix:get', (_e, id) => lib.getMix(id));
  // B站同步合集一键下载：从B站拉取该合集/系列全部BV，交给统一采集队列（已下载自动跳过，分P下全部分集）
  rpc('mix:download', async (_e, id) => {
    if (collectState.running || retryState.running) return { ok: false, error: '已有采集/重试任务在进行中，请先等当前任务结束' };
    const mix = lib.getMix(String(id || ''));
    if (!mix) return { ok: false, error: '合集不存在' };
    if (mix.source !== 'bili') return { ok: false, error: '只有B站同步合集支持一键下载全部视频' };
    const a = lib.db.prepare('SELECT id,name,dir_rel,sec_uid FROM author WHERE id=?').get(mix.authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    if (!a.sec_uid) return { ok: false, error: '该UP主缺少MID，无法拉取B站合集' };
    if (!mix.biliKind || !mix.biliId) return { ok: false, error: '合集信息不完整，请先到UP主主页重新同步B站合集' };
    if (!lib.sourceRoot) return { ok: false, error: '尚未设置素材根目录' };
    let list = [];
    try {
      list = await dy.resource('collection', mix.biliKind + ':' + a.sec_uid + ':' + mix.biliId);
    } catch (e) {
      return { ok: false, error: '拉取B站合集失败：' + ((e && e.message) || '网络错误') };
    }
    const bvids = [...new Set((Array.isArray(list) ? list : [])
      .map((x) => String((x && (x.awemeId || x.bvid)) || '').trim())
      .filter((x) => /^BV[0-9A-Za-z]+$/.test(x)))];
    if (!bvids.length) return { ok: false, error: 'B站合集里没有可下载的视频' };
    const alias = (a.dir_rel && !/[\\/]/.test(a.dir_rel)) ? a.dir_rel : a.name;
    const targets = bvids.map((bvid) => ({ type: 'video', awemeId: bvid, raw: bvid, alias, allParts: true }));
    runCollect(targets, { collectMode: 'download', fullScan: false, incremental: false, skipExisting: true }).catch(() => { });
    return { ok: true, total: bvids.length, started: targets.length };
  });
  rpc('col:ofWork', (_e, workId) => lib.collectionsOfWork(workId));
  rpc('col:syncAuthor', async (_e, id) => {
    try {
      const r = await lib.syncAuthorCollections(id, dy);
      broadcast('library:reloaded', { at: Date.now(), reason: 'collections' });
      return r;
    } catch (e) { return { ok: false, error: e.message || '同步合集失败' }; }
  });
  rpc('col:syncAll', async () => {
    try {
      const r = await lib.syncAllAuthorCollections(dy, { force: true });
      broadcast('library:reloaded', { at: Date.now(), reason: 'collections' });
      return r;
    } catch (e) { return { ok: false, error: e.message || '同步合集失败' }; }
  });
  // 老版本只同步视频不拉合集：升级后自动回填一次本地全体UP主的B站合集并重算视频归属。
  // 采集中让路，等任务空闲后再跑，避免和正在下载抢接口。
  setTimeout(function tryCollectionBackfill() {
    let busy = false;
    try { busy = !!(collectState.running || retryState.running); } catch { busy = true; }
    if (busy) { setTimeout(tryCollectionBackfill, 30000); return; }
    lib.syncAllAuthorCollections(dy).then((r) => {
      if (r && !r.skipped && (r.collections || r.matched)) broadcast('library:reloaded', { at: Date.now(), reason: 'collections' });
    }).catch((e) => logError('collections-backfill', e));
  }, 12000);
  rpc('staged:list', (_e, opt) => lib.stagedList(opt || {}));
  rpc('staged:stats', (_e, authorId) => lib.stagedStats(authorId));
  rpc('staged:download', async (_e, opt = {}) => {
    if (collectState.running) return { ok: false, error: '已有采集任务在进行中，请先等当前任务结束' };
    const authorId = String(opt.authorId || '');
    const ids = Array.isArray(opt.ids) ? opt.ids.map(String).filter(Boolean).slice(0, 2000) : [];
    if (!authorId || !ids.length) return { ok: false, error: '没有选中要下载的视频' };
    const a = lib.db.prepare('SELECT id,name,dir_rel FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    const rows = lib.stagedList({ authorId, ids, limit: 2000 });
    if (!rows.length) return { ok: false, error: '选中的采集项已不存在，请刷新列表' };
    // 勾选的记为“手动跳着下载”，其余未勾选且未下载的记为“主动不下载”（全量补漏可选是否包含）
    const dec = lib.markStagedSelection(authorId, rows.map((r) => r.bvid));
    const targets = rows.map((r) => ({ type: 'video', awemeId: r.bvid, raw: r.bvid, alias: (a.dir_rel && !/[\\/]/.test(a.dir_rel)) ? a.dir_rel : a.name, allParts: true }));
    runCollect(targets, { collectMode: 'download', fullScan: false, incremental: false, skipExisting: true }).catch(() => { });
    return { ok: true, started: targets.length, decision: dec };
  });

  // ---------- 订阅 / 统计 ----------
  rpc('author:sub', (_e, id) => lib.toggleSubscribe(id));
  rpc('author:pin', (_e, id, workId, on) => lib.setAuthorPin(id, workId, on));
  rpc('author:timeline', (_e, id) => lib.timeline(id));
  rpc('author:updates', () => lib.subscribedUpdates());
  rpc('author:updatesClear', () => lib.clearUpdates());


  // ---------- 导出 ----------
  rpc('export:csv', async (_e, kind) => {
    const { dialog } = require('electron');
    const nameMap = { works: '视频列表', authors: 'UP主列表', watch: '观看记录' };
    const r = await dialog.showSaveDialog(win, {
      title: '导出 CSV', defaultPath: `bilidown-${nameMap[kind] || kind}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    });
    if (r.canceled || !r.filePath) return null;
    const rows = lib.exportRows(kind);
    if (!rows.length) return { path: r.filePath, n: 0 };
    const cols = Object.keys(rows[0]);
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const csv = '\ufeff' + cols.join(',') + '\n' + rows.map((row) => cols.map((c) => esc(row[c])).join(',')).join('\n');
    await require('node:fs/promises').writeFile(r.filePath, csv, 'utf8');
    return { path: r.filePath, n: rows.length };
  });

  // ---------- 截帧 / GIF ----------
  rpc('frame:save', async (_e, name, dataUrl) => {
    const { dialog } = require('electron');
    const r = await dialog.showSaveDialog(win, { title: '保存这一帧', defaultPath: name + '.png', filters: [{ name: 'PNG', extensions: ['png'] }] });
    if (r.canceled || !r.filePath) return null;
    const buf = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
    await require('node:fs/promises').writeFile(r.filePath, buf);
    return { path: r.filePath };
  });
  // 时间条预览：按毫秒抽一帧，返回 dataURL（canvas 被污染时的兜底方案）
  rpc('frame:preview', async (_e, id, ms) => {
    const row = lib.db.prepare('SELECT abs_path FROM work WHERE id=?').get(id);
    if (!row || !fs.existsSync(row.abs_path)) return { error: 'no-file' };
    const ff = ffmpegPath();
    if (!ff) return { error: 'no-ffmpeg' };
    // 鼠标连续滑动时只保留最后一次请求，旧进程立刻终止，避免 ffmpeg 堆积导致预览越追越慢
    if (previewJob) {
      try { previewJob.child && previewJob.child.kill(); } catch { }
      previewJob = null;
    }
    const tmp = path.join(os.tmpdir(), 'idy-prev-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.jpg');
    const job = { child: null };
    previewJob = job;
    const child = require('node:child_process').execFile(ff, ['-y', '-v', 'error',
      '-ss', String(Math.max(0, (ms || 0) / 1000)), '-i', row.abs_path,
      '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', tmp],
    { timeout: 20000, windowsHide: true }, () => { });
    job.child = child;
    await new Promise((res) => { child.on('exit', res); child.on('error', res); });
    const cancelled = previewJob !== job;
    if (previewJob === job) previewJob = null;
    try {
      if (cancelled) { try { fs.rmSync(tmp, { force: true }); } catch { } return { error: 'cancelled' }; }
      if (!fs.existsSync(tmp)) return { error: 'failed' };
      const b = fs.readFileSync(tmp);
      fs.rmSync(tmp, { force: true });
      return { dataUrl: 'data:image/jpeg;base64,' + b.toString('base64') };
    } catch (e) { return { error: e.message }; }
  });

  // 按毫秒保存一帧（帧级精确，绕开播放器当前时间的偏差）
  rpc('frame:saveAt', async (_e, id, ms) => {
    const row = lib.db.prepare('SELECT abs_path,douyin_id FROM work WHERE id=?').get(id);
    if (!row || !fs.existsSync(row.abs_path)) return { error: 'no-file' };
    const ff = ffmpegPath();
    if (!ff) return { error: 'no-ffmpeg' };
    const { dialog } = require('electron');
    const sec = (Math.max(0, ms || 0) / 1000).toFixed(2);
    const r = await dialog.showSaveDialog(win, {
      title: '保存这一帧',
      defaultPath: `BILIDOWN_${row.douyin_id || id}_${sec.replace('.', '_')}s.png`,
      filters: [{ name: 'PNG', extensions: ['png'] }]
    });
    if (r.canceled || !r.filePath) return null;
    await new Promise((res) => {
      require('node:child_process').execFile(ff, ['-y', '-v', 'error',
        '-ss', sec, '-i', row.abs_path, '-frames:v', '1', r.filePath],
      { timeout: 30000, windowsHide: true }, () => res());
    });
    return fs.existsSync(r.filePath) ? { path: r.filePath } : { error: 'failed' };
  });

  // 区间 GIF：两遍调色板，画质比直接 -loop 好很多
  rpc('gif:range', async (_e, id, startMs, endMs) => {
    const row = lib.db.prepare('SELECT abs_path,douyin_id FROM work WHERE id=?').get(id);
    if (!row || !fs.existsSync(row.abs_path)) return { error: 'no-file' };
    const ff = ffmpegPath();
    if (!ff) return { error: 'no-ffmpeg' };
    const from = Math.max(0, (startMs || 0) / 1000);
    const span = Math.max(0.2, Math.min(30, ((endMs || 0) - (startMs || 0)) / 1000));
    const { dialog } = require('electron');
    const r = await dialog.showSaveDialog(win, {
      title: '导出 GIF 片段',
      defaultPath: `BILIDOWN_${row.douyin_id || id}_${from.toFixed(1)}-${(from + span).toFixed(1)}s.gif`,
      filters: [{ name: 'GIF', extensions: ['gif'] }]
    });
    if (r.canceled || !r.filePath) return null;
    const palette = path.join(os.tmpdir(), 'idy-pal-' + process.pid + '.png');
    const filter = 'fps=12,scale=480:-2:flags=lanczos';
    const run = (args) => new Promise((res) => {
      require('node:child_process').execFile(ff, args, { timeout: 120000, windowsHide: true }, () => res());
    });
    await run(['-y', '-v', 'error', '-ss', String(from), '-t', String(span), '-i', row.abs_path,
      '-vf', filter + ',palettegen=stats_mode=diff', palette]);
    await run(['-y', '-v', 'error', '-ss', String(from), '-t', String(span), '-i', row.abs_path,
      '-i', palette, '-lavfi', filter + '[x];[x][1:v]paletteuse=dither=bayer',
      '-loop', '0', r.filePath]);
    try { fs.rmSync(palette, { force: true }); } catch { }
    return fs.existsSync(r.filePath) ? { path: r.filePath, from, to: from + span } : { error: 'failed' };
  });

  rpc('gif:make', async (_e, id, fromSec) => {
    const row = lib.db.prepare('SELECT abs_path,title,douyin_id FROM work WHERE id=?').get(id);
    if (!row) return null;
    const { dialog } = require('electron');
    const r = await dialog.showSaveDialog(win, { title: '导出 GIF', defaultPath: `BILIDOWN_${row.douyin_id || id}.gif`, filters: [{ name: 'GIF', extensions: ['gif'] }] });
    if (r.canceled || !r.filePath) return null;
    const ff = ffmpegPath();
    if (!ff) return { error: 'no-ffmpeg' };
    await new Promise((res) => {
      require('node:child_process').execFile(ff, ['-y', '-v', 'error', '-ss', String(Math.max(0, fromSec || 0)), '-t', '2',
        '-i', row.abs_path, '-vf', 'fps=10,scale=480:-1:flags=lanczos', '-loop', '0', r.filePath],
      { timeout: 90000, windowsHide: true }, () => res());
    });
    return fs.existsSync(r.filePath) ? { path: r.filePath } : { error: 'failed' };
  });

  // ---------- HEVC / AV1 转码 ----------
  rpc('video:transcode', async (_e, id) => {
    const row = lib.db.prepare('SELECT abs_path,douyin_id FROM work WHERE id=?').get(id);
    if (!row || !fs.existsSync(row.abs_path)) return null;
    const outDir = path.join(DATA_DIR, 'transcode');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, id + '.mp4');
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return { url: 'idy://cache/' + id + '.mp4' };
    const ff = ffmpegPath();
    if (!ff) return { error: 'no-ffmpeg' };
    await new Promise((res) => {
      require('node:child_process').execFile(ff, ['-y', '-v', 'error', '-i', row.abs_path,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-movflags', '+faststart', out],
      { timeout: 600000, windowsHide: true }, () => res());
    });
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) { try { fs.unlinkSync(out); } catch { } return { error: 'failed' }; }
    return { url: 'idy://cache/' + id + '.mp4' };
  });

  // ---------- 缩略图预热 ----------
  rpc('thumbs:prewarm', async (e) => {
    if (thumbWarming) return { running: true };
    thumbWarming = true;
    thumbStop = false;
    const sender = e.sender;
    const task = taskStart('thumbs', '预热缩略图', { cancelable: true });
    try {
      const pendingAll = lib.db.prepare("SELECT COUNT(*) n FROM work WHERE kind='video' AND (cover_path IS NULL OR cover_path='')").get().n;
      const total = pendingAll;
      let done = 0;
      // 一轮最多跑 8 分钟：库大的时候分几次启动慢慢补齐，不必卡在固定条数上
      const deadline = Date.now() + 8 * 60 * 1000;
      const tried = new Set();
      while (!thumbStop && Date.now() < deadline) {
        const ids = lib.thumbPending(40, tried);
        if (!ids.length) break;
        for (const id of ids) {
          if (thumbStop) break;
          tried.add(id);
          // low 优先级：用户当前看到的卡片永远排在预热前面
          await lib.ensureThumb(id, { low: true }).catch(() => null);
          done++;
          if ((done & 15) === 0) {
            try { if (!sender.isDestroyed()) sender.send('thumbs:progress', { done, total }); } catch { }
          }
        }
        try { if (!sender.isDestroyed()) sender.send('thumbs:progress', { done, total }); } catch { }
        taskUpdate(task, { percent: total ? done / total * 100 : 0, note: `${done}/${total}` });
      }
      // 本轮结束：明确告诉界面收尾，否则页头会一直挂着「缩略图预热 320/54563」
      try { if (!sender.isDestroyed()) sender.send('thumbs:progress', { done, total, finished: true }); } catch { }
      taskFinish(task, thumbStop ? 'cancelled' : 'done', `${done}/${total}`);
      return { done, total };
    } catch (err) {
      taskFinish(task, 'error', err.message);
      throw err;
    } finally { thumbWarming = false; }
  });
  rpc('thumbs:stop', () => { thumbStop = true; return true; });

  // 重新获取所有封面：先让后台预热停下来，再强制重抽；进度走任务中心，按钮立刻返回
  rpc('cover:rebuild', async () => {
    if (coverRunning) return { ok: true, running: true };
    if (thumbWarming) {
      thumbStop = true;
      const until = Date.now() + 12000;
      while (thumbWarming && Date.now() < until) await new Promise((res) => setTimeout(res, 150));
      if (thumbWarming) return { ok: false, error: '封面预热仍在进行，请稍后再试' };
    }
    coverRunning = true;
    coverStop = false;
    const task = taskStart('thumbs', '重新获取所有视频的封面', { cancelable: true });
    lib.rebuildThumbs((p) => {
      broadcast('thumbs:progress', { ...p, finished: p.done >= p.total });
      taskUpdate(task, { percent: p.total ? p.done / p.total * 100 : 0, note: `${p.done}/${p.total}` });
    }, () => coverStop).then((r) => {
      broadcast('thumbs:progress', { ...r, finished: true });
      taskFinish(task, r.cancelled ? 'cancelled' : 'done', `${r.generated}/${r.total}`);
      broadcast('library:reloaded', { at: Date.now(), reason: 'thumbs' });
    }).catch((e) => {
      taskFinish(task, 'error', e.message);
      broadcast('thumbs:progress', { done: 0, total: 0, finished: true, error: e.message });
    }).finally(() => { coverRunning = false; });
    return { ok: true, started: true };
  });

  // 补齐官方封面：给仍用抽帧缩略图（cover_from != 'bili'）的视频抓回 UP 主上传的 B 站封面。
  // 先按 UP 主空间列表批量拿 pic（50 条/页，几个请求覆盖全部），没匹配到的再逐个稿件详情兜底。
  const coverFill = { running: false, total: 0, done: 0, ok: 0, fail: 0 };
  const coverFillTargets = () => {
    let rows = [];
    try {
      rows = lib.db.prepare(`SELECT w.id, w.douyin_id, w.cover_from, a.sec_uid
        FROM work w LEFT JOIN author a ON a.id=w.author_id
        WHERE w.kind='video' AND w.status='ok'`).all();
    } catch { return []; }
    return rows.filter((r) => {
      if (!r.douyin_id) return false;
      if (r.cover_from !== 'bili') return true;
      try { const f = path.join(lib.thumbDir, r.id + '.jpg'); return !(fs.existsSync(f) && fs.statSync(f).size > 100); } catch { return true; }
    });
  };
  rpc('cover:missing', () => {
    const all = lib.db.prepare("SELECT COUNT(*) n FROM work WHERE kind='video' AND status='ok'").get().n || 0;
    const targets = coverFillTargets();
    return {
      total: all, missing: targets.length,
      running: coverFill.running, done: coverFill.done, runTotal: coverFill.total, ok: coverFill.ok, fail: coverFill.fail,
    };
  });
  rpc('cover:fillStop', () => { coverStop = true; return true; });
  rpc('cover:fill', async (_e, force) => {
    if (coverRunning) return { ok: true, running: true };
    const targets = force
      ? lib.db.prepare(`SELECT w.id, w.douyin_id, w.cover_from, a.sec_uid
          FROM work w LEFT JOIN author a ON a.id=w.author_id
          WHERE w.kind='video' AND w.status='ok' AND COALESCE(w.douyin_id,'')<>''`).all()
      : coverFillTargets();
    if (!targets.length) return { ok: true, none: true, total: 0 };
    coverRunning = true;
    coverStop = false;
    thumbStop = true;   // 停掉抽帧预热，别跟官方封面抢写同一张缩略图
    coverFill.running = true;
    coverFill.total = targets.length;
    coverFill.done = coverFill.ok = coverFill.fail = 0;
    const task = taskStart('thumbs', `补齐官方封面（${targets.length} 条）`, { total: targets.length, cancelable: true });
    const send = (finished = false, error = '') => {
      const p = { done: coverFill.done, total: coverFill.total, ok: coverFill.ok, fail: coverFill.fail, finished, error };
      broadcast('cover:progress', p);
      taskUpdate(task, { percent: p.total ? p.done / p.total * 100 : 0, note: `${p.done}/${p.total}` });
    };
    send();
    (async () => {
      try {
        const urlMap = new Map();   // BV号 → 官方封面地址
        // 1) 按 UP 主空间分页匹配（5 个作者通常十几个请求就覆盖几百条）
        const byMid = new Map();
        for (const t of targets) {
          if (!t.sec_uid) continue;
          const a = byMid.get(t.sec_uid) || { list: [], need: new Set() };
          a.list.push(t);
          a.need.add(t.douyin_id);
          byMid.set(t.sec_uid, a);
        }
        for (const [mid, grp] of byMid) {
          if (coverStop) break;
          let cursor = 0;
          for (let page = 0; page < 200 && grp.need.size && !coverStop; page++) {
            const r = await dy.posts(mid, cursor, 50).catch(() => null);
            if (!r || !r.items || !r.items.length) break;
            for (const it of r.items) {
              if (it.awemeId && grp.need.has(it.awemeId) && it.coverUrl) {
                urlMap.set(it.awemeId, it.coverUrl);
                grp.need.delete(it.awemeId);
              }
            }
            if (!r.hasMore || !r.cursor || r.cursor === cursor) break;
            cursor = r.cursor;
          }
        }
        // 2) 空间列表里没找到的，逐个稿件详情兜底（限速由 dy.enqueue 统一管）
        for (const t of targets) {
          if (coverStop) break;
          if (urlMap.has(t.douyin_id)) continue;
          const d = await dy.detail(t.douyin_id).catch(() => null);
          if (d && d.coverUrl) urlMap.set(t.douyin_id, d.coverUrl);
        }
        const jobs = targets.filter((t) => urlMap.has(t.douyin_id));
        coverFill.done += targets.length - jobs.length;
        coverFill.fail += targets.length - jobs.length;
        if (coverFill.done) send();
        // 3) 官方封面图并发下载回填（6 路，独立文件互不冲突）
        let idx = 0;
        const worker = async () => {
          for (;;) {
            if (coverStop) return;
            const i = idx++;
            if (i >= jobs.length) return;
            const t = jobs[i];
            let n = 0;
            try { n = await lib.saveOfficialCover(t.douyin_id, urlMap.get(t.douyin_id)); } catch { n = 0; }
            if (n > 0) coverFill.ok++; else coverFill.fail++;
            coverFill.done++;
            if (coverFill.done % 4 === 0 || coverFill.done === coverFill.total) send();
          }
        };
        await Promise.all(Array.from({ length: 6 }, worker));
        const stopped = coverStop;
        coverFill.running = false;
        send(true);
        if (coverFill.ok > 0) broadcast('library:reloaded', { at: Date.now(), reason: 'coverfill' });
        taskFinish(task, stopped ? 'cancelled' : 'done', `成功 ${coverFill.ok} · 失败 ${coverFill.fail}`);
        return { ok: true, total: targets.length, ok: coverFill.ok, fail: coverFill.fail, done: coverFill.done, cancelled: stopped };
      } catch (e) {
        coverFill.running = false;
        send(true, e.message);
        taskFinish(task, 'error', e.message);
        return { ok: false, error: e.message };
      } finally {
        coverRunning = false;
        coverStop = false;
      }
    })();
    return { ok: true, started: true, total: targets.length };
  });

  // ---------- 错误可视化 ----------
  // 轮转后的 error.log.1 也必须读，否则刚轮转完就显示"没有错误"
  rpc('errors:recent', () => {
    const logInfo = logStats();
    const last = readRecent(40);
    const totalLines = readRecent(2000).length;
    let blocked = 0;
    try {
      const f = path.join(DATA_DIR, 'nav-block.log');
      if (fs.existsSync(f)) blocked = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length;
    } catch { }
    return {
      runtime: `${totalLines} 条`,
      files: logInfo.files,
      bytes: logInfo.bytes,
      path: logInfo.path,
      blocked,
      last,
    };
  });
  rpc('errors:clear', () => { logClear(); return true; });
  rpc('errors:open', () => {
    const f = path.join(DATA_DIR, 'error.log');
    if (fs.existsSync(f)) shell.showItemInFolder(f); else shell.openPath(DATA_DIR);
    return true;
  });

  // ---------- 任务中心 ----------
  rpc('task:list', () => taskList());
  rpc('task:cancel', (_e, id) => {
    const t = tasks.get(id);
    if (!t || t.status !== 'running') return false;
    if (t.type === 'scan') lib.cancelScan();
    else if (t.type === 'dySync') syncStop = true;
    else if (t.type === 'pins') pinsStop = true;
    else if (t.type === 'thumbs') { thumbStop = true; coverStop = true; }
    else if (t.type === 'dedup') dupStop = true;
    else if (t.type === 'collect') collectState.stop = true;
    else if (t.type === 'dyDownload') downloadStop = true;
    else if (t.type === 'dyCatchUp') catchUpStop = true;
    else if (t.type === 'dyProfiles') profileStop = true;
    else if (t.type === 'archive') archiveStop = true;
    else return false;
    taskUpdate(t, { note: '正在停止…' });
    return true;
  });

  // ---------- 缓存管理 ----------
  rpc('cache:stats', async () => {
    const stats = await lib.cacheStats();
    return { ...stats, dbBytes: fs.existsSync(lib.dbPath) ? fs.statSync(lib.dbPath).size : 0 };
  });
  rpc('cache:clear', async (_e, kind) => {
    const r = await lib.cacheClear(kind);
    if (kind === 'thumbs' || kind === 'avatars') broadcast('library:reloaded', { at: Date.now(), reason: 'cache' });
    return r;
  });

  // ---------- 数据体检 ----------
  rpc('health:check', () => lib.healthCheck());
  rpc('health:fix', async (_e, kind) => {
    const task = taskStart('health', '数据体检修复：' + kind, { cancelable: false });
    try {
      const r = await lib.healthFix(kind);
      taskFinish(task, 'done', `变更 ${r.changed || r.scans || 0} 项`);
      broadcast('library:reloaded', { at: Date.now(), reason: 'health' });
      return r;
    } catch (err) {
      taskFinish(task, 'error', err.message);
      return { ok: false, error: err.message };
    }
  });

  // ---------- 播放页推荐 ----------
  rpc('player:suggest', (_e, id, limit) => lib.playerSuggest(id, limit || 12));
  rpc('player:window', (_e, on) => setPlayerWindow(!!on));
  rpc('dy:state', () => dy.state());

  // ---------- 观看历史 ----------
  rpc('history:remove', (_e, id) => lib.removeHistory(id));
  rpc('history:clear', () => lib.clearHistory());

  // ---------- 回收站 / 删除 ----------
  rpc('work:trash', (_e, ids) => {
    const r = lib.trashWorks(ids);
    broadcast('library:reloaded', { at: Date.now(), reason: 'trash' });
    return r;
  });
  rpc('work:restore', (_e, ids) => {
    const r = lib.restoreWorks(ids);
    broadcast('library:reloaded', { at: Date.now(), reason: 'restore' });
    return r;
  });
  rpc('work:trashList', (_e, opt) => lib.listTrash(opt || {}));
  rpc('work:purgeTrash', () => {
    const r = lib.purgeTrash(0);
    broadcast('library:reloaded', { at: Date.now(), reason: 'purge' });
    return r;
  });
  rpc('work:purge', (_e, ids) => {
    const r = lib.purgeWorks(Array.isArray(ids) ? ids : []);
    broadcast('library:reloaded', { at: Date.now(), reason: 'purge' });
    return r;
  });
  // 从磁盘彻底删除（需前端完成「确认删除」二次确认才允许调用）：删文件+旁挂资源+全部索引关联
  rpc('work:deleteDisk', (_e, ids) => {
    const r = lib.deleteWorksFromDisk(Array.isArray(ids) ? ids : []);
    if (r && r.deleted) broadcast('library:reloaded', { at: Date.now(), reason: 'deleteDisk' });
    return r;
  });
  rpc('author:hide', (_e, id, hidden) => {
    const r = lib.setAuthorHidden(id, hidden !== false);
    broadcast('library:reloaded', { at: Date.now(), reason: 'author' });
    return r;
  });

  // ---------- 评论 ----------
  rpc('work:comments', async (_e, workId, opt) => {
    const cached = lib.listComments(workId, opt || {});
    if (cached.items.length) return { ...cached, cached: true };
    const row = lib.db.prepare('SELECT douyin_id FROM work WHERE id=?').get(workId);
    if (!row || !row.douyin_id) return { items: [], total: 0, error: '这条稿件没有稿件 ID' };
    const r = await dy.commentList(row.douyin_id, 0, 50).catch((e) => ({ error: e.message }));
    if (!r || r.error || !r.items) return { items: [], total: 0, error: (r && r.error) || '评论接口不可用' };
    lib.saveComments(workId, r.items);
    return { ...lib.listComments(workId, opt || {}), cached: false };
  });

  // ---------- 备份时间线 ----------
  rpc('backup:inspect', (_e, file) => {
    try { return { ok: true, ...lib.backupInspect(file) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  rpc('backup:restoreTable', (_e, file, table) => {
    try {
      const r = lib.restoreTable(file, table);
      broadcast('library:reloaded', { at: Date.now(), reason: 'table' });
      return r;
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ---------- 日志查看器 ----------
  rpc('logs:tail', (_e, limit) => {
    const lines = readRecent(Math.max(20, Math.min(2000, Number(limit) || 400)));
    return { lines, ...logStats() };
  });

  // ---------- 采集看板 ----------
  rpc('dashboard:data', () => ({
    trend: lib.scanTrend(40),
    stats: lib.stats(),
    backup: { count: lib.backupList().length, last: Number(lib.meta('last_backup_at') || 0) },
    dy: { ...dy.state(), syncedAt: Number(lib.meta('dy_synced_at') || 0) }
  }));

  // ---------- B 站稿件下载 ----------
  rpc('dy:download', async (e, items, group) => {
    const list = Array.isArray(items) ? items.filter((x) => x && (x.awemeId || x.dyId)) : [];
    if (!list.length) return { ok: false, error: '没有可下载的视频' };
    if (downloading) return { ok: false, error: '已有下载任务在进行中' };
    if (!lib.sourceRoot) return { ok: false, error: '尚未设置素材根目录' };
    downloading = true;
    downloadStop = false;
    const task = taskStart('dyDownload', `下载 ${list.length} 条B 站稿件`, { total: list.length });
    const cs = collectSettings();
    let ok = 0, fail = 0;
    const failures = [];
    try {
      for (let i = 0; i < list.length; i++) {
        if (downloadStop) break;
        const it = list[i];
        taskUpdate(task, { percent: (i / list.length) * 100, note: `${it.nickname || it.authorName || it.title || ''} · ${i + 1}/${list.length}` });
        try {
          let lastPct = -1;
          await lib.downloadAweme(it, (p) => {
            const pct = Math.round(Number(p && p.percent) || 0);
            if (pct === lastPct) return; lastPct = pct;
            taskUpdate(task, { percent: ((i + pct / 100) / list.length) * 100, note: `${it.nickname || it.authorName || it.title || ''} · ${i + 1}/${list.length} · ${pct}%` });
          }, downloadOptionsFromSettings(cs, {
            group: typeof group === 'string' ? group : '',
            expectedSecUid: String(it.secUid || ''),
          }));
          ok++;
          try {
            const w = lib.db.prepare("SELECT author_id,douyin_id FROM work WHERE douyin_id=? AND status='ok' LIMIT 1").get(String(it.awemeId || it.dyId || ''));
            if (w && w.author_id) lib.markCollectManual(w.author_id, w.douyin_id || String(it.awemeId || it.dyId || ''));
          } catch { }
        } catch (err) {
          fail++;
          failures.push({ id: it.awemeId || it.dyId, reason: err.message });
        }
        taskUpdate(task, { percent: ((i + 1) / list.length) * 100 });
      }
      taskFinish(task, downloadStop ? 'cancelled' : (ok ? 'done' : 'error'), `成功 ${ok} / 失败 ${fail}`);
      if (ok) broadcast('library:reloaded', { at: Date.now(), reason: 'download' });
      return { ok: true, okCount: ok, fail, cancelled: downloadStop, failures: failures.slice(0, 10) };
    } finally {
      downloading = false;
    }
  });

  // 点赞/收藏列表点开时先看本地有没有这条：有就放本地文件，没有再走在线播放
  rpc('dy:localWork', (_e, awemeId) => {
    const id = String(awemeId || '').trim();
    if (!id) return null;
    const row = lib.db.prepare("SELECT id FROM work WHERE douyin_id=? AND status='ok' LIMIT 1").get(id);
    return row ? row.id : null;
  });

  // 关注页检查更新：默认检查已订阅；从关注页手动触发时按当前筛选出的UP主 ID 检查。
  rpc('dy:catchUp', async (_e, opt = {}) => {
    const requestedIds = Array.isArray(opt.ids)
      ? [...new Set(opt.ids.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 5000)
      : [];
    const visibleWhere = `COALESCE(hidden,0)=0
      AND dir_rel <> '我的点赞' AND dir_rel NOT LIKE '我的点赞/%'
      AND dir_rel <> '我的收藏' AND dir_rel NOT LIKE '我的收藏/%'
      AND sec_uid<>''`;
    let authors;
    if (requestedIds.length) {
      const ph = requestedIds.map(() => '?').join(',');
      authors = lib.db.prepare(`SELECT * FROM author WHERE ${visibleWhere} AND id IN (${ph})`).all(...requestedIds);
    } else {
      authors = lib.db.prepare(`SELECT * FROM author
        WHERE subscribed=1 AND COALESCE(hidden,0)=0 AND COALESCE(collect_removed,0)=0
          AND COALESCE(collect_dismissed,0)=0 AND sec_uid<>''`).all();
    }
    if (!authors.length) {
      return { ok: true, authors: 0, requested: requestedIds.length, found: 0, downloaded: 0, failed: 0, noEligible: true };
    }
    const auto = config.get('autoDownload', false);
    const catchSettings = collectSettings();
    catchUpStop = false;
    const task = taskStart('dyCatchUp', requestedIds.length ? '关注页检查更新' : '关注UP主追更', { total: authors.length });
    let found = 0, downloaded = 0, failed = 0;
    const errors = [];
    try {
      for (let i = 0; i < authors.length; i++) {
        if (catchUpStop) break;
        const a = authors[i];
        taskUpdate(task, { percent: (i / authors.length) * 100, note: a.name });
        try {
          const chk = await verifyAuthorBinding(a);
          if (!chk.ok) { failed++; errors.push(`${a.name}：${chk.reason || '身份核验失败'}`); continue; }
          if (chk.secUid) a.sec_uid = chk.secUid;
          let posts = null;
          try {
            posts = await Promise.race([
              dy.posts(a.sec_uid, 0, 12),
              new Promise((_, reject) => setTimeout(() => reject(new Error('视频列表请求超时')), 20000)),
            ]);
          } catch (err) {
            failed++;
            if (errors.length < 8) errors.push(`${a.name}：${err.message || '拉取失败'}`);
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          if (!posts || !Array.isArray(posts.items)) { failed++; continue; }
          const fresh = posts.items.filter((w) => {
            if (!w.awemeId || !w.secUid || w.secUid !== a.sec_uid) return false;
            const had = lib.db.prepare('SELECT 1 FROM work WHERE douyin_id=?').get(w.awemeId);
            return !had;
          });
          found += fresh.length;
          if (fresh.length) lib.db.prepare('UPDATE author SET dy_new_count=? WHERE id=?').run(fresh.length, a.id);
          if (auto) {
            for (const w of fresh.slice(0, 5)) {
              if (catchUpStop) break;
              const full = { ...w, nickname: a.name, authorName: a.name };
              try {
                const baseDir = (a.dir_rel && !/[\\/]/.test(a.dir_rel)) ? a.dir_rel : (existingAuthorDir(a.sec_uid, a.name) || Library.safeName(a.name || 'B站下载') || 'B站下载');
                const parts = [baseDir];
                let year = 0, quarter = 0;
                const wt = Number(w.createTime) || 0;
                if (wt && catchSettings.byYear) {
                  const d = new Date(wt);
                  year = d.getFullYear();
                  parts.push(year + '年');
                  if (catchSettings.byQuarter) { quarter = Math.floor(d.getMonth() / 3) + 1; parts.push('第' + quarter + '季度'); }
                }
                await lib.downloadAweme(full, () => { }, downloadOptionsFromSettings(catchSettings, {
                  expectedSecUid: a.sec_uid, requireAuthorMatch: true,
                  dirRel: parts.join('/'), year, quarter,
                }));
                downloaded++;
              }
              catch (err) { failed++; if (errors.length < 8) errors.push(`${a.name}：${err.message || '下载失败'}`); }
            }
          }
        } catch (err) {
          failed++;
          if (errors.length < 8) errors.push(`${a.name}：${err.message || '检查失败'}`);
        }
        if (i < authors.length - 1) await new Promise((r) => setTimeout(r, 900 + Math.round(Math.random() * 900)));
      }
      taskFinish(task, catchUpStop ? 'cancelled' : (failed ? 'error' : 'done'), `新视频 ${found} 条 · 下载 ${downloaded} 条 · 失败 ${failed}`);
      if (downloaded) broadcast('library:reloaded', { at: Date.now(), reason: 'catchup' });
      return { ok: true, authors: authors.length, requested: requestedIds.length, found, downloaded, failed, errors, auto, cancelled: catchUpStop };
    } catch (e) {
      taskFinish(task, 'error', e.message);
      return { ok: false, error: e.message };
    }
  });

  // 关注页批量刷新资料：只请求用户资料接口，不翻视频列表，避免和采集抢分页额度。
  rpc('dy:profileStatus', () => profileState);
  rpc('dy:refreshProfiles', async (e, opt = {}) => {
    if (profileRunning) return { ok: false, error: 'UP主资料刷新已在进行中', running: true };
    const collectBusy = [...tasks.values()].some((t) => ['collect', 'dyCatchUp', 'dySync'].includes(t.type) && t.status === 'running');
    if (collectBusy) return { ok: false, error: '采集/检查更新正在运行，请结束后再刷新UP主资料' };

    const requestedIds = Array.isArray(opt.ids)
      ? [...new Set(opt.ids.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 5000)
      : [];
    const where = `COALESCE(hidden,0)=0
      AND dir_rel <> '我的点赞' AND dir_rel NOT LIKE '我的点赞/%'
      AND dir_rel <> '我的收藏' AND dir_rel NOT LIKE '我的收藏/%'
      AND sec_uid<>''`;
    let authors;
    if (requestedIds.length) {
      const ph = requestedIds.map(() => '?').join(',');
      authors = lib.db.prepare(`SELECT id,name,sec_uid FROM author WHERE ${where} AND id IN (${ph})`).all(...requestedIds);
    } else {
      authors = lib.db.prepare(`SELECT id,name,sec_uid FROM author WHERE ${where}`).all();
    }
    if (!authors.length) return { ok: true, total: 0, updated: 0, failed: 0, noEligible: true };

    profileRunning = true;
    profileStop = false;
    profileState = { running: true, done: 0, total: authors.length, current: '', startedAt: Date.now(), finishedAt: 0, result: null };
    const task = taskStart('dyProfiles', '刷新 UP 主资料', { total: authors.length });
    let updated = 0, failed = 0, riskStreak = 0, riskAbort = false;
    const errors = [];
    const emit = (done, current, phase = 'progress') => {
      profileState.done = done;
      profileState.current = current || '';
      const p = { phase, done, total: authors.length, current: current || '' };
      taskUpdate(task, { percent: (done / authors.length) * 100, note: current || '' });
      broadcast('profiles:progress', p);
    };
    try {
      emit(0, '');
      for (let i = 0; i < authors.length; i++) {
        if (profileStop) break;
        const a = authors[i];
        emit(i, a.name);
        try {
          const chk = await verifyAuthorBinding(a);
          if (!chk.ok) throw new Error(chk.reason || '身份核验失败');
          if (chk.secUid) a.sec_uid = chk.secUid;
          const prof = chk.profile;
          if (!prof || !prof.nickname) throw new Error('资料为空，可能需要登录或触发风控');
          updated++;
          riskStreak = 0;
          lib.ensureAvatar(a.id).catch(() => { });
        } catch (err) {
          failed++;
          riskStreak++;
          if (errors.length < 10) errors.push(`${a.name}：${err.message || '刷新失败'}`);
        }
        if (riskStreak >= 5) { riskAbort = true; break; }
        if (i < authors.length - 1 && !profileStop) {
          await new Promise((r) => setTimeout(r, 800 + Math.round(Math.random() * 900)));
        }
      }
      emit(authors.length, '', 'done');
      const status = profileStop ? 'cancelled' : (riskAbort || failed ? 'error' : 'done');
      const note = `成功 ${updated} · 失败 ${failed}${riskAbort ? ' · 连续失败已熔断' : ''}`;
      taskFinish(task, status, note);
      if (updated) broadcast('library:reloaded', { at: Date.now(), reason: 'profiles' });
      const result = { ok: true, total: authors.length, updated, failed, errors, cancelled: profileStop, riskAbort };
      profileState.result = result;
      broadcast('profiles:done', result);
      return result;
    } catch (err) {
      taskFinish(task, 'error', err.message);
      const result = { ok: false, error: err.message, updated, failed, errors };
      profileState.result = result;
      broadcast('profiles:done', result);
      return result;
    } finally {
      profileRunning = false;
      profileStop = false;
      profileState.running = false;
      profileState.finishedAt = Date.now();
    }
  });

  // ---------- 批量采集：UP主主页链接 / 单视频链接 ----------
  // 一行一个链接，支持分享标题里夹带的 URL、b23.tv 短链、纯 MID / 稿件 ID
  const collectState = { running: false, stop: false, paused: false, riskAbort: false, riskReason: '', skip: new Set() };
  // 官方封面回填队列：采集/扫描列表时拿到 B 站 pic 地址就后台下载，覆盖旧的抽帧缩略图（限 3 并发，不阻塞采集）
  const coverSeen = new Set();
  const coverQueue = [];
  let coverLive = 0;
  const queueOfficialCover = (awemeId, coverUrl) => {
    const id = String(awemeId || '').trim();
    const url = String(coverUrl || '').trim();
    if (!id || !url || coverSeen.has(id)) return;
    coverSeen.add(id);
    coverQueue.push([id, url]);
    const pump = async () => {
      if (coverLive >= 3) return;
      coverLive++;
      try {
        while (coverQueue.length) {
          const [bv, u] = coverQueue.shift();
          try { await lib.saveOfficialCover(bv, u); } catch { }
        }
      } finally { coverLive--; }
    };
    pump();
  };
  const pauseGate = async () => { while (collectState.paused && !collectState.stop) await new Promise((r) => setTimeout(r, 250)); };
  // 文件级并发槽：动态调整同时下载的文件数（网络好时最多 6 个，网络慢/风控时收缩到 1~2 个，
  // 避免 6 个文件互相抢带宽、最后一个都下不完）。吞吐来自 bili.netRate 的实际收字节数。
  const FILE_SLOTS_MAX = 6;
  // 不要缩到 1：单文件在后台/息屏时容易被 Windows/CDN 压成涓流，保持至少 2 个文件并发 + 多连接才能维持满速
  const FILE_SLOTS_MIN = 2;
  const FILE_SLOTS_START = 2;
  let fileSlotLimit = FILE_SLOTS_START;
  let slotRiskMode = false;
  let fileSlotUsed = 0;
  const fileSlotWaiters = [];
  const wakeFileSlotWaiters = () => {
    const waiters = fileSlotWaiters.splice(0);
    for (const w of waiters) { try { w(); } catch { } }
  };
  const acquireFileSlot = async () => {
    for (;;) {
      if (fileSlotUsed < fileSlotLimit) { fileSlotUsed++; return; }
      await new Promise((resolve) => fileSlotWaiters.push(resolve));
    }
  };
  const releaseFileSlot = () => {
    fileSlotUsed = Math.max(0, fileSlotUsed - 1);
    if (fileSlotUsed === 0) {
      // 队列清空后重新从保守并发起步，避免下一批一开始又全部铺开
      fileSlotLimit = FILE_SLOTS_START;
    }
    if (fileSlotUsed < fileSlotLimit) wakeFileSlotWaiters();
  };
  // 每 2 秒按实时吞吐调整文件并发上限
  let slotLowStreak = 0, slotHighStreak = 0, slotLastAdjust = 0, slotLastSpeed = 0;
  const slotTimer = setInterval(() => {
    if (!fileSlotUsed) { slotLowStreak = 0; slotHighStreak = 0; return; }
    if (collectState.paused || collectState.stop) return;
    const bili = dy && typeof dy.netRate === 'function' ? dy : null;
    if (!bili) return;
    const now = Date.now();
    const speed = bili.netRate(3000);
    slotLastSpeed = speed;
    // 风控冷却中直接收缩到 1，别让多个文件一起撞限流；冷却结束后必须恢复到 MIN，否则会整夜卡在单文件
    if (typeof bili.riskLeft === 'function' && bili.riskLeft() > 0) {
      slotRiskMode = true;
      if (fileSlotLimit > 1) { fileSlotLimit = 1; slotLowStreak = 0; slotHighStreak = 0; slotLastAdjust = now; }
      return;
    }
    if (slotRiskMode || fileSlotLimit < FILE_SLOTS_MIN) {
      slotRiskMode = false;
      if (fileSlotLimit < FILE_SLOTS_MIN) {
        fileSlotLimit = FILE_SLOTS_MIN;
        slotLowStreak = 0; slotHighStreak = 0; slotLastAdjust = now;
        wakeFileSlotWaiters();
        try { console.log(`[slots] 风控冷却结束，文件并发恢复到 ${fileSlotLimit}`); } catch { }
      }
    }
    // 3 秒内完全没有收到下载字节：说明大家还在拉接口/等冷却/卡住，先不调整
    if (!bili.lastNetAt || now - bili.lastNetAt > 3500) { slotLowStreak = 0; slotHighStreak = 0; return; }
    if (speed < 600 * 1024) { slotLowStreak++; slotHighStreak = 0; }
    else if (speed > 3 * 1024 * 1024) { slotHighStreak++; slotLowStreak = 0; }
    else { slotLowStreak = 0; slotHighStreak = 0; }
    if (now - slotLastAdjust < 2500) return;
    if (slotLowStreak >= 2 && fileSlotLimit > FILE_SLOTS_MIN) {
      fileSlotLimit--;
      slotLowStreak = 0; slotLastAdjust = now;
      try { console.log(`[slots] 网速 ${(speed / 1048576).toFixed(2)}MB/s 偏低，文件并发降到 ${fileSlotLimit}`); } catch { }
    } else if (slotHighStreak >= 3 && fileSlotLimit < FILE_SLOTS_MAX && (fileSlotWaiters.length || fileSlotLimit < FILE_SLOTS_START)) {
      fileSlotLimit++;
      slotHighStreak = 0; slotLastAdjust = now;
      wakeFileSlotWaiters();
      try { console.log(`[slots] 网速 ${(speed / 1048576).toFixed(2)}MB/s 充足，文件并发升到 ${fileSlotLimit}`); } catch { }
    }
  }, 2000);
  if (slotTimer && typeof slotTimer.unref === 'function') slotTimer.unref();
  // 采集设置（对标旧采集工具的 [采集] 设置页）：落 data/config.json，采集/下载共用
  const COLLECT_DEF = {
    maxNew: 0,          // 每位UP主最多采集的新视频数（0 不限）
    startDate: '',      // 起始日期 YYYY-MM-DD
    endDate: '',        // 结束日期 YYYY-MM-DD
    skipExisting: true, // 已下载的跳过
    forceAll: false,    // 日常也强制翻完UP主全部视频（慢，风控风险更高）
    incrementalPages: 2, // 增量模式连续多少页全部已存在后追到历史位置
    maxDur: 0,          // 视频最大时长（秒，0 不限）
    minPlays: 0,        // 最低播放量（0 = 不限）
    byYear: true,       // 按年度建子目录
    byQuarter: true,    // 按季度建子目录（需先开分年）
    tpl: '%ID_%Desc',   // 文件名模板
    descLen: 88,        // 标题保留字数
    setFileTime: true,  // 文件时间 = 视频发布时间
    cover: false,       // 额外保存封面到缓存目录
    gap: 1200,          // 请求间隔（毫秒，越大越慢越稳）
    maxPages: 0,        // 每位UP主最多翻几页（0 = 不限）
    minLikes: 0,        // 最低点赞数（0 = 不限）
    excludeWords: '',   // 标题排除关键词（逗号/空格分隔）
    skipTop: false,     // 跳过置顶视频
    retries: 3,         // 单条下载失败重试次数
    concurrency: 3,     // 同时采集的UP主数（运行中按风控/成功率动态调整）
    collectMode: 'download', // download=边采集边下载 / collect=仅采集元数据，稍后勾选下载
    quality: 127,       // 清晰度：127=8K/最高，120=4K，116=1080P60，80=1080P，64=720P
    codecPriority: 'avc', // 编码优先级：avc / hevc / av1
    mediaMode: 'all',   // all=音视频 / video=仅视频 / audio=仅音频 / cover=仅封面
    audioPrefer: 'aac', // 音频优先级：aac 兼容 / hires 无损 / dolby 全景声
    coverMode: 'none',  // none / cache=缓存 / save=保存原图 / embed=保存并嵌入视频
    subtitles: false, subtitleFormat: 'srt',
    danmaku: false, danmakuFormat: 'xml',
    userAgent: '',       // 自定义 User-Agent，留空用内置 Chrome UA
    dmFontSize: 36, dmOpacity: 85, dmColor: '#ffffff', dmFont: 'Microsoft YaHei', dmArea: 100,
    chapters: false, nfo: false,
    speedLimitKB: 0,    // 单任务限速 KB/s，0=不限
    threads: 4,         // 分块并发线程数 1-8（1=顺序下载）
    aria2c: '',         // 外置 aria2c 可执行路径，留空用内置下载
    apiMode: 'web',     // 取流接口：web / tv / app / intl
    playExtra: '',      // 自定义播放参数，如 try_look=1&platform=pc
    proxy: '',          // HTTP/SOCKS 代理，如 http://127.0.0.1:7890
  };
  function collectSettings() {
    const saved = config.get('collectSettings', {}) || {};
    const o = { ...COLLECT_DEF };
    for (const k of Object.keys(COLLECT_DEF)) if (saved[k] !== undefined && saved[k] !== null) o[k] = saved[k];
    o.maxNew = Math.max(0, Math.min(100000, Math.round(Number(o.maxNew) || 0)));
    o.maxPages = Math.max(0, Math.min(100000, Math.round(Number(o.maxPages) || 0)));
    o.incrementalPages = Math.max(1, Math.min(10, Math.round(Number(o.incrementalPages) || 2)));
    o.minLikes = Math.max(0, Math.round(Number(o.minLikes) || 0));
    o.minPlays = Math.max(0, Math.round(Number(o.minPlays) || 0));
    o.retries = Math.max(1, Math.min(8, Math.round(Number(o.retries) || 3)));
  o.concurrency = Math.max(1, Math.min(8, Math.round(Number(o.concurrency) || 3)));
    o.excludeWords = String(o.excludeWords || '').slice(0, 300);
    o.maxDur = Math.max(0, Math.min(36000, Number(o.maxDur) || 0));
    o.descLen = Math.max(0, Math.min(200, Math.round(Number(o.descLen) || 0)));
    o.gap = Math.max(300, Math.min(8000, Math.round(Number(o.gap) || 1200)));
    o.startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(o.startDate || '')) ? String(o.startDate) : '';
    o.endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(o.endDate || '')) ? String(o.endDate) : '';
    if (o.startDate && o.endDate && o.startDate > o.endDate) o.endDate = '';
    o.tpl = String(o.tpl || '%ID_%Desc').slice(0, 80) || '%ID_%Desc';
    o.quality = [127, 126, 125, 120, 116, 112, 80, 74, 64, 32, 16].includes(Number(o.quality)) ? Number(o.quality) : 127;
    o.codecPriority = ['avc', 'hevc', 'av1'].includes(String(o.codecPriority)) ? String(o.codecPriority) : 'avc';
    o.mediaMode = ['all', 'video', 'audio', 'cover'].includes(String(o.mediaMode)) ? String(o.mediaMode) : 'all';
    o.collectMode = String(o.collectMode) === 'collect' ? 'collect' : 'download';
    o.audioPrefer = ['aac', 'hires', 'dolby'].includes(String(o.audioPrefer)) ? String(o.audioPrefer) : 'aac';
    o.coverMode = ['none', 'cache', 'save', 'embed'].includes(String(o.coverMode)) ? String(o.coverMode) : (o.cover ? 'cache' : 'none');
    o.subtitleFormat = ['srt', 'ass', 'lrc', 'txt', 'json'].includes(String(o.subtitleFormat)) ? String(o.subtitleFormat) : 'srt';
    o.danmakuFormat = ['xml', 'ass', 'json'].includes(String(o.danmakuFormat)) ? String(o.danmakuFormat) : 'xml';
    o.dmFontSize = Math.max(14, Math.min(96, Math.round(Number(o.dmFontSize) || 36)));
    o.dmOpacity = (o.dmOpacity === undefined || o.dmOpacity === null || o.dmOpacity === '') ? 85 : Math.max(0, Math.min(100, Math.round(Number(o.dmOpacity) || 0)));
    o.dmColor = /^#[0-9a-fA-F]{6}$/.test(String(o.dmColor || '')) ? String(o.dmColor) : '#ffffff';
    o.dmFont = String(o.dmFont || 'Microsoft YaHei').replace(/[^\w\u4e00-\u9fa5 -]/g, '').trim().slice(0, 40) || 'Microsoft YaHei';
    o.dmArea = Math.max(20, Math.min(100, Math.round(Number(o.dmArea) || 100)));
    o.userAgent = String(o.userAgent || '').replace(/[\r\n]/g, '').trim().slice(0, 200);
    o.speedLimitKB = Math.max(0, Math.min(204800, Math.round(Number(o.speedLimitKB) || 0)));
    o.threads = Math.max(1, Math.min(8, Math.round(Number(o.threads) || 4)));
    o.aria2c = String(o.aria2c || '').trim().slice(0, 260);
    o.apiMode = ['web', 'tv', 'app', 'intl'].includes(String(o.apiMode)) ? String(o.apiMode) : 'web';
    o.playExtra = String(o.playExtra || '').trim().slice(0, 300);
    o.proxy = String(o.proxy || '').trim().slice(0, 200);
    for (const k of ['skipExisting', 'forceAll', 'byYear', 'byQuarter', 'setFileTime', 'cover', 'skipTop', 'subtitles', 'danmaku', 'chapters', 'nfo']) o[k] = !!o[k];
    if (o.byQuarter && !o.byYear) o.byQuarter = false;
    return o;
  }
  // 统一下载参数：采集/追更/直接下载共用一份设置，避免某条路径偷偷用默认画质或漏掉水印/字幕
  function downloadOptionsFromSettings(st, extra = {}) {
    return {
      tpl: st.tpl, descLen: st.descLen, setFileTime: st.setFileTime, cover: st.cover,
      quality: st.quality, codecPriority: st.codecPriority, mediaMode: st.mediaMode, audioPrefer: st.audioPrefer, coverMode: st.coverMode,
      subtitles: st.subtitles, subtitleFormat: st.subtitleFormat,
      danmaku: st.danmaku, danmakuFormat: st.danmakuFormat,
      danmakuStyle: { fontSize: st.dmFontSize, opacity: st.dmOpacity, color: st.dmColor, font: st.dmFont, area: st.dmArea },
      chapters: st.chapters, nfo: st.nfo, threads: st.threads, aria2c: st.aria2c, apiMode: st.apiMode, playExtra: st.playExtra,
      ...extra,
    };
  }
  function applyNetSettings(st) {
    try { dy.setNetOptions({ speedLimitKB: st.speedLimitKB, proxy: st.proxy, playApi: st.apiMode, playExtra: st.playExtra, ua: st.userAgent }); } catch { }
    try {
      const proxy = String(st.proxy || '').trim();
      const opt = proxy ? { proxyRules: proxy, proxyBypassRules: '<local>;localhost;127.0.0.1' } : { mode: 'direct' };
      session.defaultSession.setProxy(opt).catch(() => { });
      dy.ses.setProxy(opt).catch(() => { });
    } catch { }
  }
  rpc('collect:settings', (_e, next) => {
    if (next === undefined) return collectSettings();
    const merged = { ...collectSettings(), ...(next && typeof next === 'object' ? next : {}) };
    config.set('collectSettings', merged);
    const out = collectSettings();
    applyNetSettings(out);
    return out;
  });
  // 「下载列表」= 最近 4000 条采集/下载记录，落盘，重启还能看；每条带 rid，供界面按条实时更新
  const RECENT_FILE = path.join(DATA_DIR, 'collect-recent.json');
  let collectRecent = [];
  try { collectRecent = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8')) || []; } catch { collectRecent = []; }
  // 上次异常退出时残留的「下载中」改成失败，别一直转圈
  let recentStartupFixed = false;
  for (const r of collectRecent) {
    if (!r || (r.status !== 'downloading' && r.status !== 'pending' && r.status !== 'wait')) continue;
    const doneRow = r.awemeId ? lib.db.prepare('SELECT abs_path FROM work WHERE douyin_id=? AND status=? LIMIT 1').get(r.awemeId, 'ok') : null;
    if (doneRow) { r.status = 'done'; r.progress = 100; r.phase = ''; r.reason = ''; r.file = doneRow.abs_path; }
    else {
      const was = r.status;
      r.status = 'fail'; r.progress = 0; r.phase = '';
      r.reason = was === 'pending' ? '上次采集未完成（可重试）' : (was === 'wait' ? '上次暂停后未继续（可重试）' : '上次下载中断');
    }
    recentStartupFixed = true;
  }
  let recentDirty = false;
  let recentSeq = 0;
  function recentPush(row) {
    // 同一条视频（同一 awemeId + 同一标题，多 P 稿件各 P 标题不同）未成功时复用原行，
    // 避免下载列表里堆一串重复记录
    const key = row && row.awemeId ? row.awemeId + '|' + String(row.desc || '') : '';
    const prevIdx = key
      ? collectRecent.findIndex((r) => r && r.awemeId && (r.awemeId + '|' + String(r.desc || '')) === key && r.status !== 'done')
      : -1;
    if (prevIdx >= 0) {
      const prev = collectRecent.splice(prevIdx, 1)[0];
      const e = Object.assign(prev, row, { at: Date.now(), retryCount: prev.status === 'fail' ? (prev.retryCount || 0) + 1 : (prev.retryCount || 0) });
      collectRecent.unshift(e);
      recentDirty = true;
      try { broadcast('collect:item', { ...e }); } catch { }
      return e;
    }
    const e = { rid: 'r' + (++recentSeq) + '_' + Date.now(), at: Date.now(), ...row };
    collectRecent.unshift(e);
    if (collectRecent.length > 4000) {
      // 超上限时只淘汰末尾非活动状态的行，别把正在下载/待下载/暂停等待的任务截掉；
      // 如果全部都是活动行就暂时不淘汰（旧逻辑 drop 会一路减到 0，把刚插入的新行删掉）
      let drop = -1;
      for (let i = collectRecent.length - 1; i >= 1; i--) {
        const r = collectRecent[i];
        if (!r || !['downloading', 'pending', 'wait'].includes(r.status)) { drop = i; break; }
      }
      if (drop > 0) collectRecent.splice(drop, 1);
    }
    recentDirty = true;
    try { broadcast('collect:item', { ...e }); } catch { }
    return e;
  }
  function recentUpdate(e, patch) {
    if (!e) return;
    Object.assign(e, patch, { at: Date.now() });
    recentDirty = true;
    try { broadcast('collect:item', { ...e }); } catch { }
  }
  // 进度回调里带的清晰度/音质（拿到播放流就已确定）：有变化才回写下载列表，不必等下载完
  function recentMetaPatch(entry, p) {
    const patch = {};
    if (p.qualityLabel && p.qualityLabel !== entry.qualityLabel) {
      patch.qualityLabel = p.qualityLabel;
      if (p.qualityId) patch.qualityId = p.qualityId;
      if (p.width) patch.width = p.width;
      if (p.height) patch.height = p.height;
    }
    if (p.audioLabel && p.audioLabel !== entry.audioLabel) {
      patch.audioLabel = p.audioLabel;
      patch.audioCodec = p.audioCodec || entry.audioCodec || '';
    }
    return Object.keys(patch).length ? patch : null;
  }
  function recentSave() {
    if (!recentDirty) return;
    recentDirty = false;
    try { fs.writeFileSync(RECENT_FILE, JSON.stringify(collectRecent)); } catch { }
  }
  if (recentStartupFixed) { recentDirty = true; recentSave(); }
  function recentClearAll() {
    collectRecent = [];
    recentSeq = 0;
    recentDirty = true;
    recentSave();
    try { broadcast('collect:item', { clear: true }); } catch { }
  }
  rpc('collect:recent', () => {
    // 正在下载的行排最前，其余保持写入顺序
    const dl = [], rest = [];
    for (const r of collectRecent) ((r && r.status === 'downloading') ? dl : rest).push(r);
    return dl.concat(rest).slice(0, 4000);
  });
  rpc('collect:recentClear', () => {
    if (collectState.running) return false;
    recentClearAll();
    return true;
  });

  // 失败下载记录重试：按视频 ID 重新拉详情并落回原目录；按失败快照排队消化（单次上限 1000 条，避免极端列表一次全展开）
  // 失败项重试状态：与正式采集分开，但共用顶部的暂停 / 停止按钮
  const retryState = { running: false, paused: false, stop: false, stats: null };
  const retryGate = async () => {
    while (retryState.running && retryState.paused && !retryState.stop) await new Promise((r) => setTimeout(r, 250));
  };
  rpc('collect:retryRecent', async (_e, opt = {}) => {
    if (collectState.running) return { ok: false, error: '采集任务运行中，请停止后再重试失败项' };
    if (retryState.running) return { ok: false, error: '失败项重试正在进行中' };
    const ridSet = new Set((Array.isArray(opt.rids) ? opt.rids : []).map(String).filter(Boolean));
    let rows = collectRecent.filter((r) => r && r.awemeId
      && (ridSet.size ? ridSet.has(String(r.rid)) : r.status === 'fail'));
    if (ridSet.size) rows = rows.filter((r) => r.status === 'fail' || r.status === 'wait' || opt.includeDone);
    const failedAvailable = collectRecent.filter((r) => r && r.awemeId && r.status === 'fail').length;
    rows = rows.slice(0, 1000);
    if (!rows.length) return { ok: false, error: '没有可重试的失败下载记录' };

    const st = collectSettings();
    let success = 0, failed = 0, stopped = false;
    retryState.running = true; retryState.paused = false; retryState.stop = false;
    retryState.stats = { total: rows.length, done: 0, ok: 0, fail: 0, active: 0 };
    const pushRetryStat = () => {
      if (!retryState.stats) return;
      try { broadcast('collect:progress', { type: 'state', retrying: true, retry: { ...retryState.stats } }); } catch { }
    };
    pushRetryStat();
    const bumpRetry = (ok, started) => {
      const s = retryState.stats;
      if (!s) return;
      if (started) s.active = Math.max(0, s.active - 1);
      s.done++;
      if (ok) s.ok++; else s.fail++;
      pushRetryStat();
    };
    try {
      // 重试多条失败记录时并发下载（受文件级槽位限制）
      await Promise.all(rows.map(async (entry) => {
        await acquireFileSlot();
        let rowDone = false, rowOk = false, rowStarted = false;
        try {
          await retryGate();
          if (retryState.stop) { stopped = true; return; }
          rowStarted = true;
          if (retryState.stats) { retryState.stats.active++; pushRetryStat(); }
          recentUpdate(entry, { status: 'downloading', progress: 0, phase: 'video', reason: '', retryAt: Date.now() });
          try {
            const item = await dy.detail(entry.awemeId);
            if (!item) throw new Error('拿不到视频详情（可能需要登录、触发风控或视频已删除）');
            // 失败行如果是多 P 的某个分 P，重试必须按原分 P 下，不能退化成 P1
            const explicitPart = Number(entry.partNo) || 0;
            const descTail = String(entry.desc || '').match(/\sP(\d+)(?=\s|$)/g);
            const guessPart = explicitPart || (descTail && descTail.length ? Number(descTail[descTail.length - 1].trim().slice(1)) || 0 : 0);
            if (guessPart > 0) {
              let pages = [];
              try { pages = await dy.pages(entry.awemeId); } catch { pages = []; }
              const pg = pages.find((p) => Number(p.page) === guessPart);
              // 未显式记录 partNo 的老记录，只有「标题尾部正好是 P{n} {分P名}」且确实是多 P 才认定，避免把标题里带 P 数字的单 P 视频误判
              const confirmed = pg && (explicitPart ? true : (pages.length > 1 && String(entry.desc || '').endsWith(' P' + pg.page + ' ' + pg.part)));
              if (confirmed) {
                item.cid = pg.cid;
                item.partNo = pg.page;
                item.partName = pg.part;
                item.desc = String(item.desc || item.title || '').replace(/\sP\d+(\s|$).*$/, '') + ' P' + pg.page + ' ' + pg.part;
              } else if (explicitPart) throw new Error('找不到第 ' + guessPart + ' 分 P（稿件可能已修改）');
            }
            if (!entry.desc && item.title) entry.desc = item.title;
            let dirRel = String(entry.dir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            let expectedSecUid = '';
            if (!dirRel || entry.author) {
              const a = entry.author
                ? lib.db.prepare('SELECT dir_rel,sec_uid FROM author WHERE name=? OR alias=? ORDER BY CASE WHEN dir_rel=? THEN 0 ELSE 1 END LIMIT 1')
                  .get(entry.author, entry.author, dirRel.split('/')[0] || '')
                : null;
              if (a) {
                if (!dirRel && a.dir_rel) dirRel = a.dir_rel;
                expectedSecUid = a.sec_uid || '';
              }
            }
            if (!dirRel) dirRel = Library.safeName(item.nickname || entry.author || 'B站下载') || 'B站下载';
            let rPct = -1, rAt = 0;
            const onProg = (p) => {
              if (!p) return;
              const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
              if (pct < rPct) rPct = -1;
              const rMeta = recentMetaPatch(entry, p);
              if (pct === rPct && p.phase === entry.phase && !rMeta) return;
              const now = Date.now();
              if (!rMeta && now - rAt < 120 && pct < 100) return;
              rAt = now; rPct = pct;
              recentUpdate(entry, { progress: pct, phase: p.phase || 'download', speed: p.speed || 0, eta: p.eta || 0, ...(rMeta || {}) });
            };
            const dlOpts = {
              group: '', dirRel, tpl: st.tpl, descLen: st.descLen,
              expectedSecUid,
              requireAuthorMatch: !!expectedSecUid,
              quality: st.quality, codecPriority: st.codecPriority, mediaMode: st.mediaMode, audioPrefer: st.audioPrefer, coverMode: st.coverMode,
              subtitles: st.subtitles, subtitleFormat: st.subtitleFormat,
              danmaku: st.danmaku, danmakuFormat: st.danmakuFormat,
              danmakuStyle: { fontSize: st.dmFontSize, opacity: st.dmOpacity, color: st.dmColor, font: st.dmFont, area: st.dmArea },
              chapters: st.chapters, nfo: st.nfo, threads: st.threads, aria2c: st.aria2c, apiMode: st.apiMode, playExtra: st.playExtra,
              shouldStop: () => retryState.stop || retryState.paused,
              hardStop: () => retryState.stop,
            };
            let res = null;
            for (;;) {
              await retryGate();
              if (retryState.stop) { stopped = true; rowDone = true; recentUpdate(entry, { status: 'fail', progress: 0, phase: '', speed: 0, eta: 0, reason: '已手动停止（可重试）' }); recentSave(); return; }
              try {
                res = await lib.downloadAweme(item, onProg, dlOpts);
                break;
              } catch (e) {
                if (retryState.stop) {
                  stopped = true; rowDone = true;
                  recentUpdate(entry, { status: 'fail', progress: 0, phase: '', speed: 0, eta: 0, reason: '已手动停止（可重试）' });
                  recentSave();
                  return;
                }
                if (retryState.paused && e && (e.aborted || /已手动停止/.test(String(e.message || '')))) {
                  recentUpdate(entry, { status: 'wait', progress: 0, phase: '', speed: 0, eta: 0, reason: '已暂停（点继续续传）' });
                  recentSave();
                  continue;
                }
                throw e;
              }
            }
            recentUpdate(entry, { status: 'done', progress: 100, phase: '', file: (res && res.file) || entry.file || '', reason: '', qualityLabel: (res && res.qualityLabel) || '', audioLabel: (res && res.audioLabel) || '', audioCodec: (res && res.audioCodec) || '' });
            success++; rowDone = true; rowOk = true;
          } catch (err) {
            if (retryState.stop) {
              stopped = true; rowDone = true;
              recentUpdate(entry, { status: 'fail', progress: 0, phase: '', speed: 0, eta: 0, reason: '已手动停止（可重试）' });
            } else {
              const msg = (err && err.message) || '重试失败';
              recentUpdate(entry, { status: 'fail', progress: 0, phase: '', reason: msg });
              failed++; rowDone = true;
            }
          }
          recentSave();
        } finally {
          if (rowDone) bumpRetry(rowOk, rowStarted);
          releaseFileSlot();
        }
      }));
    } finally {
      retryState.running = false; retryState.paused = false; retryState.stop = false;
      retryState.stats = null;
      broadcast('collect:progress', { type: 'state', retrying: false });
    }
    if (success) broadcast('library:reloaded', { at: Date.now(), reason: 'collect-retry' });
    return { ok: true, success, failed, total: rows.length, stopped, truncated: !ridSet.size && failedAvailable > rows.length };
  });

  // 采集列表（UP主）状态：每位UP主上次采集结果，落 data/collect-authors.json，断点续采靠它
  const AUTH_STATE_FILE = path.join(DATA_DIR, 'collect-authors.json');
  let authorStateMap = {};
  try { authorStateMap = JSON.parse(fs.readFileSync(AUTH_STATE_FILE, 'utf8')) || {}; } catch { authorStateMap = {}; }
  function saveAuthorState() {
    try { fs.writeFileSync(AUTH_STATE_FILE, JSON.stringify(authorStateMap)); } catch { }
  }
  function authorStateSet(id, patch) {
    if (!id) return;
    authorStateMap[id] = { ...(authorStateMap[id] || {}), ...patch, at: Date.now() };
    saveAuthorState();
    broadcast('collect:author', { id, ...authorStateMap[id] });
  }
  function collectAuthorsList() {
    const rows = lib.db.prepare("SELECT id,name,alias,sec_uid,dir_rel,work_count,blocked,hidden,collect_removed,collect_dismissed,dy_nickname,dy_follower_count FROM author WHERE COALESCE(collect_dismissed,0)=0 ORDER BY name COLLATE NOCASE").all();
    const playable = lib.playableWorkCounts();
    return rows.map((r) => {
      const group = /^(我的点赞|我的收藏)(?:\/|$)/.test(r.dir_rel || '');
      let st = authorStateMap[r.id] || {};
      // 旧版本把“增量追新到本地已有位置就停”也标成 done；读取时纠正为 partial
      if (st.status === 'done' && /^增量/.test(String(st.reason || ''))) st = { ...st, status: 'partial' };
      return {
        id: r.id, name: r.name, alias: r.alias || '', displayName: r.alias || r.name, secUid: r.sec_uid || '',
        dirRel: group ? '' : (r.dir_rel || ''), absDir: r.dir_rel || '', group: group ? r.dir_rel.split('/')[0] : '', workCount: playable.get(r.id) || 0,
        dyName: r.dy_nickname || '', followerCount: r.dy_follower_count || 0,
        blocked: !!r.blocked, hidden: !!(r.hidden || r.collect_removed), collectRemoved: !!r.collect_removed, libraryHidden: !!r.hidden,
        ...st
      };
    });
  }
  rpc('collect:list', () => ({
    running: collectState.running || retryState.running,
    paused: collectState.running ? collectState.paused : retryState.paused,
    stopping: !!((collectState.running && collectState.stop) || (retryState.running && retryState.stop)),
    retrying: retryState.running,
    retry: retryState.stats ? { ...retryState.stats } : null,
    items: collectAuthorsList()
  }));
  rpc('collect:stateReset', (_e, id) => {
    if (id) { delete authorStateMap[id]; broadcast('collect:author', { id }); }
    else authorStateMap = {};
    saveAuthorState();
    return true;
  });

  // ---------- 采集列表UP主管理：新增 / 修改 / 删除 / 暂时屏蔽 ----------
  const isSecUid = (s) => /^\d{5,12}$/.test(String(s || '').trim());
  const idOf16 = (t) => crypto.createHash('sha1').update(t).digest('hex').slice(0, 16);
  async function secFromInput(line) {
    let s = String(line || '').trim();
    if (!s) return '';
    if (isSecUid(s)) return s;
    let t = parseTarget(s);
    if (t && t.type === 'short') { const real = await resolveShort(t.url); t = real ? parseTarget(real) : null; }
    if (t && t.type === 'author' && isSecUid(t.secUid)) return t.secUid;
    if (t && t.type === 'video') {
      const sec = await dy.secFromVideo(t.awemeId).catch(() => '');
      return isSecUid(sec) ? sec : '';
    }
    const m = s.match(/space\.bilibili\.com\/(\d{5,12})/i) || s.match(/\b(\d{5,12})\b/);
    return m ? m[1] : '';
  }
  async function addAuthorBySec(secUid, opt = {}) {
    const sec = String(secUid || '').trim();
    if (!isSecUid(sec)) return { ok: false, secUid: sec, error: '不是有效的 UP 主 MID' };
    const ex = lib.db.prepare('SELECT id,name,alias,dir_rel,hidden,collect_removed,collect_dismissed,blocked,sec_uid FROM author WHERE sec_uid=? LIMIT 1').get(sec);
    if (ex) {
      let restored = false;
      if (ex.hidden || ex.collect_removed || ex.collect_dismissed) { lib.restoreAuthor(ex.id); restored = true; }
      if (ex.blocked) lib.setAuthorBlocked(ex.id, false);
      if (opt.alias) lib.db.prepare('UPDATE author SET alias=? WHERE id=?').run(String(opt.alias).trim().slice(0, 40), ex.id);
      if (!ex.sec_uid) lib.db.prepare('UPDATE author SET sec_uid=? WHERE id=?').run(sec, ex.id);
      if (restored) broadcast('library:reloaded', { at: Date.now(), reason: 'authorAdd' });
      return { ok: true, existing: true, restored, id: ex.id, name: opt.alias || ex.alias || ex.name, secUid: sec };
    }
    if (!lib.sourceRoot) return { ok: false, secUid: sec, error: '尚未设置素材根目录' };
    let prof = null;
    prof = await Promise.race([dy.profile(sec).catch(() => null), new Promise((r) => setTimeout(() => r(null), 20000))]);
    if (!prof) return { ok: false, secUid: sec, error: '拉取 UP 主资料失败（请检查主页链接或稍后重试）' };
    const nick = String(prof.nickname || '').trim();
    if (!nick) return { ok: false, secUid: sec, error: 'UP主昵称为空，无法创建目录' };
    const root = lib.sourceRoot;
    const used = (d) => !!lib.db.prepare('SELECT 1 FROM author WHERE dir_rel=? OR name=? LIMIT 1').get(d, d) || fs.existsSync(path.join(root, d));
    let dir = Library.safeName(nick) || ('UP主_' + sec.slice(-6));
    if (used(dir)) {
      let base = dir + '_' + sec.slice(-4), i = 2;
      while (used(base)) base = dir + '_' + sec.slice(-4) + '_' + (i++);
      dir = base;
    }
    try { fs.mkdirSync(path.join(root, dir), { recursive: true }); } catch (e) { return { ok: false, secUid: sec, error: '创建UP主目录失败：' + e.message }; }
    const id = idOf16('author:' + dir);
    try {
      lib.db.prepare(`INSERT INTO author(id,name,dir_rel,sec_uid,dy_nickname,alias,uid,douyin_id,signature,dy_signature,avatar_url,dy_work_count,dy_follower_count,dy_following_count,dy_like_count,work_count,last_at,hidden,blocked)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,0,0)`).run(
        id, dir, dir, sec, nick, String(opt.alias || '').trim().slice(0, 40) || null,
        prof.uid || '', prof.douyinId || '', prof.signature || '', prof.signature || '', prof.avatar || '',
        prof.workCount || 0, prof.followerCount || 0, prof.followingCount || 0, prof.likeCount || 0, Date.now());
    } catch (e) { return { ok: false, secUid: sec, error: '写入UP主库失败：' + e.message }; }
    lib.ensureAvatar(id).catch(() => null);
    broadcast('library:reloaded', { at: Date.now(), reason: 'authorAdd' });
    return { ok: true, added: true, id, name: opt.alias || nick, secUid: sec, dirRel: dir };
  }
  async function authorAddByText(text) {
    const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 100);
    const results = [];
    if (!lines.length) return { ok: false, error: '请输入UP主主页链接或 MID' };
    for (const line of lines) {
      if (collectState.running) { results.push({ ok: false, input: line, error: '采集中，稍后再新增' }); continue; }
      const sec = await secFromInput(line);
      if (!sec) { results.push({ ok: false, input: line, error: '没识别到 MID（请粘UP主主页链接 / 分享链接 / MID）' }); continue; }
      let alias = '';
      if (line.includes('|')) alias = line.split('|').slice(1).join('|').trim();
      const r = await addAuthorBySec(sec, { alias });
      results.push({ ...r, input: line });
      await sleep(700);
    }
    const added = results.filter((r) => r.ok && r.added).length;
    const existing = results.filter((r) => r.ok && r.existing).length;
    const restored = results.filter((r) => r.ok && r.restored).length;
    const failed = results.filter((r) => !r.ok);
    return { ok: true, added, existing, restored, failed: failed.length, results, errors: failed.map((f) => `${f.input || f.secUid || ''}：${f.error}`) };
  }
  rpc('collect:authorAdd', (_e, opt = {}) => authorAddByText(opt.text));
  rpc('collect:authorEdit', async (_e, id, patch = {}) => {
    const a = lib.db.prepare('SELECT id,name,alias,sec_uid FROM author WHERE id=?').get(String(id || ''));
    if (!a) return { ok: false, error: 'UP主不存在' };
    const alias = patch.alias !== undefined ? String(patch.alias || '').trim().slice(0, 40) : (a.alias || '');
    let sec = a.sec_uid || '';
    if (patch.secUid !== undefined) {
      const input = String(patch.secUid || '').trim();
      if (input) {
        const r = await bindAuthorSec(a.id, input, 'author-edit');
        if (!r.ok) return r;
        sec = input;
      } else {
        lib.clearAuthorSec(a.id, { source: 'author-edit' });
        sec = '';
      }
    }
    lib.db.prepare('UPDATE author SET alias=? WHERE id=?').run(alias || null, a.id);
    broadcast('library:reloaded', { at: Date.now(), reason: 'authorEdit' });
    return { ok: true, alias, secUid: sec };
  });
  // 仅写 MID：修复中心/采集页缺绑定时用，先联网核验昵称一致；本地无视频可反查时允许人工确认
  rpc('collect:bindSec', async (_e, id, raw) => {
    const a = lib.db.prepare('SELECT id,name,alias,sec_uid,dy_nickname FROM author WHERE id=?').get(String(id || ''));
    if (!a) return { ok: false, error: 'UP主不存在' };
    const sec = await secFromInput(raw);
    if (!sec) return { ok: false, error: '没识别到 MID（请粘 UP 主主页链接或 5–12 位数字）' };
    const dup = lib.db.prepare('SELECT id,name FROM author WHERE sec_uid=? AND id<>? LIMIT 1').get(sec, a.id);
    if (dup) return { ok: false, error: `该 MID 已绑定给「${dup.name}」，拒绝重复绑定` };
    const prof = await Promise.race([dy.profile(sec).catch(() => null), new Promise((r) => setTimeout(() => r(null), 15000))]);
    if (!prof || !prof.nickname || (prof.secUid && prof.secUid !== sec)) return { ok: false, error: '拉取 UP 主主页失败或返回异常，未保存（检查链接/风控后重试）' };
    const pn = normKey(prof.nickname);
    const match = pn && [a.name, a.alias, a.dy_nickname].filter(Boolean).map(normKey).some((n) => n && (n === pn || (n.length >= 2 && (pn.includes(n) || n.includes(pn)))));
    const warning = match ? '' : `UP 主昵称「${prof.nickname}」与本地名称「${a.name}」不同，已按你提供的 MID 绑定；采集时仍会用稿件数据校验，若串号请解除绑定`;
    const r = lib.setAuthorSec(a.id, sec, { source: 'manual-bind', detail: `采集页补绑；昵称匹配=${match ? '是' : '否'}${warning ? '；' + warning : ''}` });
    if (!r.ok) return r;
    lib.applyAuthorProfile(a.id, prof, 'manual-bind');
    lib.ensureAvatar(a.id).catch(() => null);
    broadcast('library:reloaded', { at: Date.now(), reason: 'bindSec' });
    return { ok: true, secUid: sec, nickname: prof.nickname, warning };
  });
  rpc('collect:authorBlock', (_e, id, on) => {
    const r = lib.setAuthorBlocked(String(id || ''), !!on);
    if (r.ok) broadcast('library:reloaded', { at: Date.now(), reason: 'authorBlock' });
    return r;
  });
  rpc('collect:authorDelete', (_e, id) => {
    // 采集中也允许移出：当前轮不再继续扫它，下一轮起不再采集
    const r = lib.setCollectRemoved(String(id || ''), true);
    if (r.ok) {
      if (collectState.running) collectState.skip.add(String(id || ''));
      broadcast('library:reloaded', { at: Date.now(), reason: 'authorCollectRemove' });
    }
    return r;
  });
  rpc('collect:authorRestore', (_e, id) => {
    const r = lib.restoreAuthor(String(id || ''));
    if (r.ok) broadcast('library:reloaded', { at: Date.now(), reason: 'authorRestore' });
    return r;
  });

  // ---------- 采集列表 / 下载列表 导入导出 ----------
  const csvCell = (v) => { const s = String(v === undefined || v === null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const stampName = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
  function collectExportRows() {
    return lib.db.prepare('SELECT id,name,alias,sec_uid,dir_rel,work_count,blocked,hidden,collect_removed,collect_dismissed FROM author ORDER BY name COLLATE NOCASE').all()
      .filter((r) => !r.hidden && !r.collect_removed && !r.collect_dismissed)
      .map((r) => ({
        name: r.alias || r.name, localName: r.name, alias: r.alias || '', secUid: r.sec_uid || '',
        dirRel: r.dir_rel || '', workCount: r.work_count || 0, blocked: !!r.blocked,
        home: r.sec_uid ? 'https://space.bilibili.com/' + r.sec_uid : ''
      }));
  }
  rpc('collect:exportList', async (_e, opt = {}) => {
    const { dialog } = require('electron');
    const fmt = ['csv', 'txt'].includes(opt.format) ? opt.format : 'json';
    const rows = collectExportRows();
    const filters = fmt === 'json' ? [{ name: 'JSON', extensions: ['json'] }] : fmt === 'csv' ? [{ name: 'CSV / Excel', extensions: ['csv'] }] : [{ name: '文本', extensions: ['txt'] }];
    const r = await dialog.showSaveDialog(win, { title: '导出采集列表', defaultPath: `bilidown-采集列表-${stampName()}.${fmt}`, filters });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    let text;
    if (fmt === 'json') text = JSON.stringify({ app: 'bilidown', type: 'collect-authors', version: 1, exportedAt: Date.now(), items: rows }, null, 2);
    else if (fmt === 'csv') {
      text = '\uFEFF' + ['名称,自定义名称,MID,保存目录,视频数,已屏蔽,主页链接',
        ...rows.map((x) => [x.name, x.alias, x.secUid, x.dirRel, x.workCount, x.blocked ? 1 : 0, x.home].map(csvCell).join(','))].join('\r\n');
    } else text = rows.map((x) => `${x.name}\t${x.alias}\t${x.secUid}\t${x.dirRel}`).join('\r\n');
    try { fs.writeFileSync(r.filePath, text, 'utf8'); } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, path: r.filePath, count: rows.length };
  });
  function parseAuthorEntries(raw) {
    const entries = [];
    const s = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (!s) return { entries };
    if (s.startsWith('{') || s.startsWith('[')) {
      try {
        const j = JSON.parse(s);
        const arr = Array.isArray(j) ? j : (j.items || j.authors || []);
        for (const it of arr) {
          if (typeof it === 'string') entries.push({ line: it, alias: '' });
          else if (it && typeof it === 'object') {
            const sec = it.secUid || it.sec_uid || '';
            const link = it.home || it.url || it.link || '';
            entries.push({ line: sec || link, alias: it.alias || it.customName || '' });
          }
        }
      } catch (e) { return { error: 'JSON 解析失败：' + e.message, entries: [] }; }
    } else {
      const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      let secIdx = -1, aliasIdx = -1;
      const head = (lines[0] || '').split(',').map((x) => x.replace(/^"|"$/g, ''));
      if (head.some((h) => /MID/i.test(h))) {
        secIdx = head.findIndex((h) => /MID/i.test(h));
        aliasIdx = head.findIndex((h) => /自定义名称/.test(h));
        lines.shift();
      }
      for (const ln of lines) {
        let line = ln, alias = '';
        if (secIdx >= 0) {
          const cols = ln.split(',').map((x) => x.replace(/^"|"$/g, '').replace(/""/g, '"'));
          line = cols[secIdx] || ln; alias = aliasIdx >= 0 ? (cols[aliasIdx] || '') : '';
        }
        const m = ln.match(/space\.bilibili\.com\/(\d{5,12})/i) || ln.match(/\b(\d{5,12})\b/);
        entries.push({ line: line || (m ? m[1] : ln), alias });
      }
    }
    return { entries };
  }
  async function importAuthorEntries(entries) {
    const list = (entries || []).filter((x) => x && x.line).slice(0, 200);
    if (!list.length) return { ok: false, error: '文件里没有可导入的UP主' };
    const results = [];
    for (const en of list) {
      const sec = await secFromInput(en.line);
      if (!sec) { results.push({ ok: false, input: en.line, error: '没识别到 MID' }); continue; }
      results.push(await addAuthorBySec(sec, { alias: en.alias }));
      await sleep(600);
    }
    const added = results.filter((x) => x.ok && x.added).length;
    const existing = results.filter((x) => x.ok && x.existing).length;
    const restored = results.filter((x) => x.ok && x.restored).length;
    const failed = results.filter((x) => !x.ok);
    return { ok: true, added, existing, restored, failed: failed.length, errors: failed.map((f) => `${f.secUid || f.input || ''}：${f.error}`) };
  }
  rpc('collect:importList', async (_e, opt = {}) => {
    const { dialog } = require('electron');
    if (collectState.running) return { ok: false, error: '采集中，稍后再导入' };
    const r = await dialog.showOpenDialog(win, { title: opt.title || '导入采集列表（JSON / CSV / TXT，支持主页链接或 MID）', properties: ['openFile'], filters: [{ name: '采集列表', extensions: ['json', 'csv', 'txt'] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    let raw = '';
    try { raw = fs.readFileSync(r.filePaths[0], 'utf8'); } catch (e) { return { ok: false, error: e.message }; }
    const parsed = parseAuthorEntries(raw);
    if (parsed.error) return { ok: false, error: parsed.error };
    return importAuthorEntries(parsed.entries);
  });

  // ---------- URL 任务文件（txt/json，一行一条 链接|别名） ----------
  rpc('collect:exportTaskFile', async (_e, text) => {
    const { dialog } = require('electron');
    const s = String(text || '').trim();
    if (!s) return { ok: false, error: '任务列表为空' };
    const r = await dialog.showSaveDialog(win, { title: '导出任务文件', defaultPath: 'bilidown-任务-' + stampName() + '.txt', filters: [{ name: '任务文件', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try { fs.writeFileSync(r.filePath, s + '\r\n', 'utf8'); } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, path: r.filePath, count: s.split(/\r?\n/).filter((x) => x.trim()).length };
  });
  rpc('collect:importTaskFile', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(win, { title: '导入任务文件（txt / json，每行 链接|别名）', properties: ['openFile'], filters: [{ name: '任务文件', extensions: ['txt', 'json'] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    let raw = '';
    try { raw = fs.readFileSync(r.filePaths[0], 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { ok: false, error: e.message }; }
    let text = raw.trim();
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        const j = JSON.parse(text);
        const arr = Array.isArray(j) ? j : (j.items || j.tasks || []);
        text = arr.map((it) => typeof it === 'string' ? it : [it.url || it.link || '', it.alias || ''].filter(Boolean).join('|')).filter(Boolean).join('\n');
      } catch { return { ok: false, error: 'JSON 解析失败' }; }
    }
    if (!text) return { ok: false, error: '任务文件为空' };
    return { ok: true, text, count: text.split(/\r?\n/).filter((x) => x.trim()).length };
  });

  // ---------- 项目管理页：UP主项目管理功能 ----------
  const projectStateMigrated = (oldId, newId) => {
    if (!oldId || !newId || oldId === newId) return;
    if (authorStateMap[oldId]) {
      authorStateMap[newId] = authorStateMap[oldId];
      delete authorStateMap[oldId];
      saveAuthorState();
    }
  };
  // 喜欢视频 / 收藏视频：本地分组项目（我的点赞 / 我的收藏）
  function ensureGroupProject(kind) {
    const name = kind === 'fav' ? '我的收藏' : '我的点赞';
    const label = kind === 'fav' ? '收藏视频' : '喜欢视频';
    if (!lib.sourceRoot) return { ok: false, error: '尚未设置素材根目录' };
    const ex = lib.db.prepare('SELECT id,name,hidden,collect_removed,collect_dismissed,blocked FROM author WHERE dir_rel=? OR name=? LIMIT 1').get(name, name);
    if (ex) {
      let restored = false;
      if (ex.hidden || ex.collect_removed || ex.collect_dismissed) { lib.restoreAuthor(ex.id); restored = true; }
      if (ex.blocked) lib.setAuthorBlocked(ex.id, false);
      if (restored) broadcast('library:reloaded', { at: Date.now(), reason: 'groupAdd' });
      return { ok: true, existing: true, restored, id: ex.id, name, dir: name, label };
    }
    let dir = name;
    if (fs.existsSync(path.join(lib.sourceRoot, dir))) {
      // 目录已存在但库里没有：让扫描来收，这里直接建基础记录即可
    } else {
      try { fs.mkdirSync(path.join(lib.sourceRoot, dir), { recursive: true }); } catch (e) { return { ok: false, error: '创建目录失败：' + e.message }; }
    }
    const id = idOf16('author:' + dir);
    try {
      lib.db.prepare('INSERT INTO author(id,name,dir_rel,work_count,like_count,follower_count,following_count,dy_work_count,last_at,hidden,blocked) VALUES(?,?,?,0,0,0,0,0,?,0,0)')
        .run(id, dir, dir, Date.now());
    } catch (e) { return { ok: false, error: '写入UP主库失败：' + e.message }; }
    broadcast('library:reloaded', { at: Date.now(), reason: 'groupAdd' });
    return { ok: true, added: true, id, name, dir, label };
  }
  rpc('projects:add', async (_e, opt = {}) => {
    const cats = Array.isArray(opt.cats) ? opt.cats : ['author'];
    const groups = [];
    if (cats.includes('like')) groups.push(ensureGroupProject('like'));
    if (cats.includes('fav')) groups.push(ensureGroupProject('fav'));
    let main = { ok: true, added: 0, existing: 0, restored: 0, failed: 0, errors: [] };
    const text = String(opt.text || '').trim();
    if (cats.includes('author') && text) {
      const r = await authorAddByText(text);
      if (!r.ok) main = { ok: false, error: r.error, added: 0, existing: 0, restored: 0, failed: 0, errors: [r.error] };
      else main = r;
    } else if (cats.includes('author') && !text && !groups.length) {
      return { ok: false, error: '请粘贴UP主主页链接 / 分享链接 / MID' };
    }
    const ge = groups.filter((g) => !g.ok);
    return {
      ok: groups.some((g) => g.ok) || main.ok !== false,
      added: (main.added || 0) + groups.filter((g) => g.added).length,
      existing: (main.existing || 0) + groups.filter((g) => g.existing && !g.restored).length,
      restored: (main.restored || 0) + groups.filter((g) => g.restored).length,
      failed: (main.failed || 0) + ge.length,
      errors: [...(main.errors || []), ...ge.map((g) => g.error)],
      groups
    };
  });
  rpc('projects:refreshOriginal', async (_e, ids = []) => {
    const list = (Array.isArray(ids) ? ids : []).filter(Boolean).slice(0, 50);
    if (!list.length) return { ok: false, error: '先勾选项目' };
    let updated = 0; const errors = [];
    for (const id of list) {
      const a = lib.db.prepare('SELECT id,name,alias,sec_uid,dy_nickname,douyin_id,uid FROM author WHERE id=?').get(String(id));
      if (!a) { errors.push('项目不存在'); continue; }
      if (!a.sec_uid) { errors.push(`${a.name}：缺 MID`); continue; }
      // 刷新前先核验绑定，MID 挂错账号时拒绝把错资料写回UP主
      const chk = await verifyAuthorBinding(a);
      if (!chk.ok) { errors.push(`${a.name}：${chk.reason}`); continue; }
      const prof = chk.profile;
      if (!prof || !prof.nickname) { errors.push(`${a.name}：拉取资料失败（可能需登录或触发风控）`); continue; }
      try {
        const wr = lib.applyAuthorProfile(a.id, prof, 'refreshOriginal');
        if (!wr.ok) { errors.push(`${a.name}：${wr.error}`); continue; }
        lib.ensureAvatar(a.id).catch(() => null);
        updated++;
      } catch (e) { errors.push(`${a.name}：写入失败 ${e.message}`); }
      await sleep(900);
    }
    broadcast('library:reloaded', { at: Date.now(), reason: 'refreshOriginal' });
    return { ok: true, updated, failed: errors.length, errors };
  });
  rpc('projects:renameDir', (_e, id, newName) => {
    if (collectState.running) return { ok: false, error: '采集中，稍后再修改保存位置' };
    const r = lib.migrateAuthorDir(String(id || ''), String(newName || ''));
    if (r.ok && !r.unchanged) {
      projectStateMigrated(r.oldId, r.id);
      broadcast('library:reloaded', { at: Date.now(), reason: 'migrateDir' });
    }
    return r;
  });
  rpc('projects:batchRename', (_e, ids = [], prefix = '') => {
    if (collectState.running) return { ok: false, error: '采集中，稍后再迁移目录' };
    const pre = String(prefix || '').trim();
    if (!pre) return { ok: false, error: '请输入目录前缀' };
    const list = (Array.isArray(ids) ? ids : []).filter(Boolean).slice(0, 200);
    if (!list.length) return { ok: false, error: '先勾选项目' };
    let ok = 0; const errors = [];
    for (const id of list) {
      const a = lib.db.prepare('SELECT id,name,dir_rel FROM author WHERE id=?').get(String(id));
      if (!a) { errors.push('项目不存在'); continue; }
      const newName = Library.safeName(pre + (a.dir_rel || a.name));
      const r = lib.migrateAuthorDir(a.id, newName);
      if (r.ok) { ok++; if (!r.unchanged) projectStateMigrated(r.oldId, r.id); }
      else errors.push(`${a.name}：${r.error}`);
    }
    if (ok) broadcast('library:reloaded', { at: Date.now(), reason: 'batchRename' });
    return { ok: true, updated: ok, failed: errors.length, errors };
  });
  rpc('projects:purge', (_e, ids = []) => {
    const list = (Array.isArray(ids) ? ids : []).filter(Boolean).slice(0, 200);
    if (!list.length) return { ok: false, error: '先勾选项目' };
    let ok = 0; const errors = [];
    for (const id of list) {
      const r = lib.dismissCollectProject(String(id));
      if (r.ok) { ok++; delete authorStateMap[id]; if (collectState.running) collectState.skip.add(String(id)); }
      else errors.push(r.error || '移除失败');
    }
    saveAuthorState();
    if (ok) broadcast('library:reloaded', { at: Date.now(), reason: 'collectDismiss' });
    return { ok: true, removed: ok, removedWorks: 0, filesDeleted: false, failed: errors.length, errors };
  });
  rpc('projects:findDuplicates', () => {
    const rows = lib.db.prepare('SELECT id,name,alias,dy_nickname,sec_uid,dir_rel,hidden FROM author').all();
    const groups = [];
    const by = (fn, type) => {
      const m = new Map();
      for (const r of rows) {
        const k = fn(r);
        if (!k) continue;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(r);
      }
      for (const [k, v] of m) {
        if (v.length > 1) groups.push({ type, key: k, items: v.map((x) => ({ id: x.id, name: x.alias || x.dy_nickname || x.name, dir: x.dir_rel || '' })) });
      }
    };
    by((r) => String(r.sec_uid || '').trim(), '相同 MID');
    by((r) => String(r.name || '').trim().toLowerCase(), '相同名称');
    by((r) => String(r.dy_nickname || '').trim().toLowerCase(), '相同原始昵称');
    by((r) => String(r.dir_rel || '').trim().toLowerCase(), '相同保存位置');
    return { ok: true, groups };
  });
  rpc('projects:importDatabase', async () => {
    const { dialog } = require('electron');
    if (collectState.running) return { ok: false, error: '采集中，稍后再导入' };
    const r = await dialog.showOpenDialog(win, { title: '导入其他数据库 / 项目列表（bilidown library.db / JSON / CSV / TXT）', properties: ['openFile'], filters: [{ name: '数据库或列表', extensions: ['db', 'sqlite', 'sqlite3', 'json', 'csv', 'txt'] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    if (/\.(db|sqlite3?|sqlite)$/i.test(file)) {
      let db = null;
      try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(file, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => x.name);
        if (!tables.includes('author')) return { ok: false, error: '该数据库没有 author 表，不是 bilidown 的 library.db；请导出项目列表（JSON/CSV/TXT）后再导入' };
        const cols = db.prepare('PRAGMA table_info(author)').all().map((c) => c.name);
        const has = (c) => cols.includes(c);
        const rows = db.prepare(`SELECT * FROM author`).all();
        const entries = rows.map((x) => ({
          line: (has('sec_uid') && x.sec_uid) || '',
          alias: (has('alias') && x.alias) || ''
        })).filter((x) => x.line);
        if (!entries.length) return { ok: false, error: '数据库里没有带 MID 的UP主记录' };
        const res = await importAuthorEntries(entries);
        return { ...res, source: file, scanned: rows.length };
      } catch (e) { return { ok: false, error: '读取数据库失败：' + e.message }; }
      finally { try { if (db) db.close(); } catch { } }
    }
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, error: e.message }; }
    const parsed = parseAuthorEntries(raw);
    if (parsed.error) return { ok: false, error: parsed.error };
    return importAuthorEntries(parsed.entries);
  });
  rpc('collect:exportRecent', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showSaveDialog(win, { title: '导出下载列表', defaultPath: `bilidown-下载列表-${stampName()}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, JSON.stringify({ app: 'bilidown', type: 'collect-recent', version: 1, exportedAt: Date.now(), items: collectRecent }, null, 2), 'utf8');
    } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, path: r.filePath, count: collectRecent.length };
  });
  rpc('collect:importRecent', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(win, { title: '导入下载列表（JSON / TXT）', properties: ['openFile'], filters: [{ name: '下载列表', extensions: ['json', 'txt'] }] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    let raw = '';
    try { raw = fs.readFileSync(r.filePaths[0], 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { ok: false, error: e.message }; }
    let rows = [];
    const s = raw.trim();
    if (s.startsWith('{') || s.startsWith('[')) {
      try {
        const j = JSON.parse(s);
        rows = Array.isArray(j) ? j : (j.items || j.recent || []);
      } catch (e) { return { ok: false, error: 'JSON 解析失败：' + e.message }; }
    } else {
      for (const ln of s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        const t = parseTarget(ln);
        if (t && t.type === 'video') rows.push({ awemeId: t.awemeId, desc: ln.slice(0, 120), status: 'fail', reason: '导入的历史记录', kind: 'video' });
        else if (t && t.type === 'author') rows.push({ author: ln.slice(0, 60), desc: '导入的UP主主页记录', status: 'fail', reason: '导入的历史记录', kind: 'author', secUid: t.secUid });
      }
    }
    if (!Array.isArray(rows) || !rows.length) return { ok: false, error: '文件里没有可导入的下载记录' };
    const seen = new Set(collectRecent.map((x) => `${x.awemeId || ''}|${x.dir || ''}|${x.status || ''}`));
    const added = [];
    for (const it of rows.slice(0, 400)) {
      if (!it || typeof it !== 'object') continue;
      const row = {
        rid: 'r' + (++recentSeq) + '_' + Date.now() + '_' + added.length,
        at: Number(it.at) || Date.now(),
        awemeId: String(it.awemeId || it.id || ''),
        author: String(it.author || it.nickname || ''),
        desc: String(it.desc || it.title || ''),
        durationMs: Number(it.durationMs) || 0,
        status: ['done', 'fail', 'downloading', 'wait'].includes(it.status) ? it.status : 'fail',
        reason: String(it.reason || ''),
        file: String(it.file || ''),
        kind: it.kind || 'video',
        dir: String(it.dir || ''),
        imported: true,
      };
      if (row.status === 'downloading') { row.status = 'fail'; row.reason = row.reason || '导入时未完成'; }
      const key = `${row.awemeId}|${row.dir}|${row.status}`;
      if (seen.has(key)) continue;
      seen.add(key);
      added.push(row);
    }
    if (!added.length) return { ok: true, added: 0, skipped: rows.length };
    collectRecent = [...added, ...collectRecent].slice(0, 4000);
    recentDirty = true; recentSave();
    return { ok: true, added: added.length, skipped: rows.length - added.length };
  });

  // 采集列表全部UP主的全部视频：后台顺序跑，跳过本地已有，按年/季存进各自现有目录
  rpc('collect:all', (_e, opt = {}) => {
    if (collectState.running) return { ok: false, error: '已有采集任务在进行中' };
    const onlyPending = !!opt.onlyPending;
    const allow = Array.isArray(opt.authorIds) && opt.authorIds.length ? new Set(opt.authorIds) : null;
    const list = collectAuthorsList().filter((a) => a.secUid && a.dirRel && !a.blocked && !a.hidden);
    const wanted = allow ? list.filter((a) => allow.has(a.id)) : list;
    const picked = onlyPending ? wanted.filter((a) => a.status !== 'done') : wanted;
    if (!picked.length) return { ok: false, error: onlyPending ? '没有未完成的UP主（可点「全量补漏」）' : '采集列表里没有带 MID 的UP主' };
    for (const a of picked) authorStateSet(a.id, { status: 'wait', fresh: 0, skipped: 0, failed: 0, reason: '排队等待', page: 0 });
    const targets = picked.map((a) => ({ type: 'author', id: a.id, secUid: a.secUid, name: a.name, dirHint: a.dirRel, raw: a.name }));
    // 日常默认增量追到连续已采集页；手动「全量补漏」或设置里的强制全量才深翻全部历史。
    const settingsNow = collectSettings();
    const fullScan = opt.fullScan === true || opt.forceAll === true
      || (opt.incremental !== true && !!settingsNow.forceAll);
    const lim = opt.limit !== undefined && opt.limit !== null ? Math.max(0, Number(opt.limit) || 0) : settingsNow.maxNew;
    runCollect(targets, {
      limit: lim,
      fullScan,
      incremental: !fullScan,
      skipExisting: true,
      // 全量补漏可选是否重新纳入“用户之前主动不下载”的视频
      includeSkipped: fullScan && opt.includeSkipped === true,
      collectMode: opt.collectMode,
    }).catch(() => { });
    return { ok: true, total: list.length, started: targets.length };
  });
  function extractUrl(line) {
    const s = String(line || '').split(/[|｜]/)[0].trim();
    if (!s) return '';
    const m = s.match(/https?:\/\/[^\s，,。、"']+/);
    if (m) return m[0];
    if (/^(b23\.tv|space\.bilibili\.com|www\.bilibili\.com|bilibili\.com)\//i.test(s)) return 'https://' + s;
    return s;
  }
  function parseTarget(line) {
    const url = extractUrl(line);
    if (!url) return null;
    const alias = (String(line || '').split(/[|｜]/)[1] || '').trim().replace(/[\\/:*?"<>|]/g, ' ').slice(0, 40);
    // 关注列表 / 追番列表（空间子页）
    const fs1 = url.match(/space\.bilibili\.com\/(\d{5,12})\/following/i);
    if (fs1) return { type: 'following', id: fs1[1], raw: line, alias };
    const fb1 = url.match(/space\.bilibili\.com\/(\d{5,12})\/bangumi/i);
    if (fb1) return { type: 'bangumiFollow', id: fb1[1], raw: line, alias };
    // 动态 / 图文动态里的视频
    const opus = url.match(/bilibili\.com\/opus\/(\d{5,20})/i);
    if (opus) return { type: 'opus', id: opus[1], raw: line, alias };
    const dyn = url.match(/t\.bilibili\.com\/(\d{5,20})/i);
    if (dyn) return { type: 'dynamic', id: dyn[1], raw: line, alias };
    // 合集 / 系列：space.bilibili.com/{mid}/lists/{sid}?type=season|series
    const col = url.match(/space\.bilibili\.com\/(\d{5,12})\/lists\/(\d+)/i);
    if (col) {
      const sub = /type=series/i.test(url) ? 'series' : 'season';
      return { type: 'collection', id: sub + ':' + col[1] + ':' + col[2], mid: col[1], sid: col[2], sub, raw: line, alias };
    }
    // 旧版合集详情页：collectiondetail?...sid=xxx&mid=xxx
    const cd = url.match(/collectiondetail[^#]*[?&](?:sid|season_id)=(\d+)[^#]*[?&](?:mid|up_mid)=(\d+)/i);
    if (cd) return { type: 'collection', id: 'season:' + cd[2] + ':' + cd[1], mid: cd[2], sid: cd[1], sub: 'season', raw: line, alias };
    // 收藏夹 / 稍后再看 / 历史 / 热门 / 每周必看（必须先于UP主空间匹配）
    const fav = url.match(/[?&]fid=(\d+)/i) || url.match(/medialist\/detail\/ml(\d+)/i) || url.match(/bilibili\.com\/list\/ml(\d+)/i);
    if (fav) return { type: 'favlist', id: fav[1], raw: line, alias };
    const favAll = url.match(/space\.bilibili\.com\/(\d{5,12})\/favlist/i);
    if (favAll) return { type: 'favAll', id: favAll[1], raw: line, alias };
    // UP主空间：space.bilibili.com/123456（可带 /fans /following 等后缀）
    const user = url.match(/space\.bilibili\.com\/(\d{5,12})/i);
    if (user) return { type: 'author', secUid: user[1], raw: line, alias };
    if (/\/watchlater|watchlater/i.test(url)) return { type: 'watchlater', raw: line, alias };
    if (/history/i.test(url) && /bilibili\.com/i.test(url)) return { type: 'history', raw: line, alias };
    if (/\/popular(?:\/|$|\?)/i.test(url) && !/series/i.test(url)) return { type: 'popular', raw: line, alias };
    const wn = url.match(/[?&](?:number|num)=(\d+)/i);
    if (/\/popular\/series(?:\/|$|\?)/i.test(url) || /bilibili\.com\/v\/popular\/weekly/i.test(url)) return { type: 'weekly', id: (wn && wn[1]) || '1', raw: line, alias };
    // 番剧 / 课程（PGV）
    const ep = url.match(/\/bangumi\/play\/ep(\d+)/i) || url.match(/\/cheese\/play\/ep(\d+)/i);
    if (ep) return { type: /bangumi/i.test(url) ? 'bangumi' : 'cheese', id: '', epId: ep[1], raw: line, alias };
    const ss = url.match(/\/bangumi\/play\/ss(\d+)/i);
    if (ss) return { type: 'bangumi', id: ss[1], raw: line, alias };
    const cheese = url.match(/\/cheese\/play\/ss(\d+)/i);
    if (cheese) return { type: 'cheese', id: cheese[1], raw: line, alias };
    const md = url.match(/\/bangumi\/media\/md(\d+)/i);
    if (md) return { type: 'bangumi', id: '', mdId: md[1], raw: line, alias };
    // 稿件：/video/BV1xxx 或 /video/av170001（?p=N 指定分P，?p=all / 无 p 下载全部分P）
    const bv = url.match(/(BV[0-9A-Za-z]{10})/);
    if (bv) {
      const pm = url.match(/[?&]p=(\d+|all)(?:&|#|$)/i);
      return { type: 'video', awemeId: bv[1], raw: line, alias, allParts: !pm || /^all$/i.test(pm[1]), part: pm && /^\d+$/.test(pm[1]) ? Number(pm[1]) : 0 };
    }
    const av = url.match(/av(\d{5,12})/i) || url.match(/video\/(\d{5,12})/);
    if (av) return { type: 'video', awemeId: 'av' + av[1], raw: line, alias, allParts: true, part: 0 };
    // 短链 b23.tv
    if (/b23\.tv\//i.test(url)) return { type: 'short', url, raw: line, alias };
    // 纯 BV / 纯 av / 纯数字 mid
    if (/^BV[0-9A-Za-z]{10}$/.test(url)) return { type: 'video', awemeId: url, raw: line, alias };
    if (/^av\d{5,12}$/i.test(url)) return { type: 'video', awemeId: url, raw: line, alias };
    if (/^\d{5,12}$/.test(url)) return { type: 'author', secUid: url, raw: line, alias };
    return { type: 'unknown', raw: line, alias };
  }
  async function resolveShort(url) {
    try {
      const res = await electronNetFetch(url);
      return (res && res.url) || '';
    } catch { return ''; }
  }
  // UP主在库里已有目录（比如历史遗留的「49」）就沿用它，采集不会另起一个同名目录
  function existingAuthorDir(secUid, nickname) {
    try {
      const row = (secUid && lib.db.prepare("SELECT dir_rel FROM author WHERE sec_uid=? AND COALESCE(dir_rel,'')<>'' LIMIT 1").get(secUid))
        || (nickname && lib.db.prepare("SELECT dir_rel FROM author WHERE name=? AND COALESCE(dir_rel,'')<>'' LIMIT 1").get(nickname));
      const d = row && row.dir_rel ? String(row.dir_rel) : '';
      return d && !/[\\/]/.test(d) ? d : '';
    } catch { return ''; }
  }
  function electronNetFetch(url) {
    try { return require('electron').net.fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }); } catch { return Promise.reject(new Error('net 不可用')); }
  }

  // 采集节奏：B站接口连发很容易被拦，翻页 / 下一条 / 换UP主都要留间隔
  const PACE = { pageMin: 900, pageSpan: 1200, itemMin: 320, itemSpan: 680, authorMin: 2200, authorSpan: 3600 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (min, span) => min + Math.round(Math.random() * span);
  // 采集/同步前身份核验：实现收在 Library.verifyAuthorIdentity（资料校验 + 改名用本地视频详情确认 + 审计）
  async function verifyAuthorBinding(a) {
    return lib.verifyAuthorIdentity(a, dy);
  }
  const normKey = (s) => String(s || '').replace(/[\s_\-·.．（）()\u{1F300}-\u{1FAFF}]/gu, '').toLowerCase();
  // 人工改绑 MID 的唯一入口：先联网核验主页 + 本地视频反查，确认是同一UP主才允许写入
  async function bindAuthorSec(authorId, sec, source = 'manual') {
    const a = lib.db.prepare('SELECT id,name,alias,dy_nickname,sec_uid,douyin_id,uid FROM author WHERE id=?').get(String(authorId || ''));
    if (!a) return { ok: false, error: 'UP主不存在' };
    const s = String(sec || '').trim();
    if (!isSecUid(s)) return { ok: false, error: 'MID 格式不对（应为纯数字，space.bilibili.com/数字）' };
    const dup = lib.db.prepare('SELECT id,name FROM author WHERE sec_uid=? AND id<>? LIMIT 1').get(s, a.id);
    if (dup) return { ok: false, error: `该 MID 已绑定给UP主「${dup.name}」，拒绝重复绑定` };
    const prof = await Promise.race([dy.profile(s).catch(() => null), new Promise((r) => setTimeout(() => r(null), 15000))]);
    if (!prof || !prof.nickname || (prof.secUid && prof.secUid !== s)) return { ok: false, error: '拉取 UP 主主页失败或返回异常，未保存（检查链接/风控后重试）' };
    let actualSec = '', actualNick = '';
    const cands = lib.db.prepare("SELECT douyin_id FROM work WHERE author_id=? AND douyin_id<>'' ORDER BY mtime DESC LIMIT 6").all(a.id);
    for (const c of cands) {
      const d = await Promise.race([dy.detail(c.douyin_id).catch(() => null), new Promise((r) => setTimeout(() => r(null), 15000))]);
      if (d && d.secUid) { actualSec = d.secUid; actualNick = d.nickname || ''; break; }
      await sleep(400);
    }
    const pn = normKey(prof.nickname);
    const match = pn && [a.name, a.alias, a.dy_nickname].filter(Boolean).map(normKey).some((n) => n && (n === pn || (n.length >= 2 && (pn.includes(n) || n.includes(pn)))));
    const reject = (msg) => {
      lib.auditAuthor(a.id, 'bind-sec', { field: 'sec_uid', old: a.sec_uid || '', next: s, source, result: 'rejected', detail: msg });
      return { ok: false, error: msg };
    };
    if (actualSec && actualSec !== s) return reject(`拒绝绑定：该链接指向「${prof.nickname}」，但本地视频实际属于「${actualNick || '其他UP主'}」`);
    const warning = (!match && !actualSec)
      ? `UP 主昵称「${prof.nickname}」与本地名称不同，且视频详情暂时无法反查；已按你明确提供的 MID 绑定，采集时会继续用稿件数据校验。`
      : '';
    const r = lib.setAuthorSec(a.id, s, { source, detail: `UP 主昵称「${prof.nickname}」${warning ? '；昵称不一致但人工确认绑定' : ''}` });
    if (!r.ok) return r;
    lib.applyAuthorProfile(a.id, prof, source);
    lib.ensureAvatar(a.id).catch(() => null);
    return { ok: true, secUid: s, nickname: prof.nickname, changed: r.changed, warning };
  }

  async function runCollect(targets, opt = {}) {
    if (collectState.running) return { ok: false, error: '已有采集任务在进行中' };
    if (!lib.sourceRoot) return { ok: false, error: '尚未设置素材根目录' };
    const st = collectSettings();
    let qualityNotice = '';
    if (opt.limit !== undefined && opt.limit !== null && opt.limit !== '') st.maxNew = Math.max(0, Number(opt.limit) || 0);
    if (opt.skipExisting !== undefined) st.skipExisting = !!opt.skipExisting;
    if (opt.includeSkipped !== undefined) st.includeSkipped = !!opt.includeSkipped;
    if (opt.forceAll !== undefined) st.forceAll = !!opt.forceAll;
    if (opt.fullScan !== undefined) st.fullScan = !!opt.fullScan;
    if (opt.incremental !== undefined) st.incremental = !!opt.incremental;
    if (opt.collectMode !== undefined) st.collectMode = String(opt.collectMode) === 'collect' ? 'collect' : 'download';
    const collectOnly = st.collectMode === 'collect';
    const fullScan = st.fullScan === true || (st.incremental !== true && !!st.forceAll);
    const incremental = !fullScan && !collectOnly;
    const limit = st.maxNew;        // 0 = 该UP主全部
    const skipExisting = st.skipExisting;
    const group = ['我的点赞', '我的收藏'].includes(opt.group) ? opt.group : '';
    collectState.running = true;
    collectState.skip.clear();
    logActivity('collect', `start targets=${targets.length} full=${fullScan} conc=${st.concurrency || 3} gap=${st.gap}`);
    // 整个采集/下载周期内阻止系统休眠待机（屏幕仍可正常息屏），保证后台/息屏时满速
    let collectBlocker = 0;
    try { collectBlocker = powerSaveBlocker.start('prevent-app-suspension'); } catch { }
    coverSeen.clear();
    collectState.paused = false;
    collectState.stop = false;
    collectState.riskAbort = false;
    collectState.riskReason = '';
    // 不清空下载列表：清空会让上一次的失败记录无法重试；同一条视频再次采集时会复用原行
    // 采集节奏系数：设置里的「请求间隔」越大越慢（1200ms = 原来的默认节奏）
    const gapK = Math.max(0.35, Math.min(6, st.gap / 1200));
    const pace = { pageMin: PACE.pageMin * gapK, pageSpan: PACE.pageSpan * gapK, itemMin: PACE.itemMin * gapK, itemSpan: PACE.itemSpan * gapK, authorMin: PACE.authorMin * gapK, authorSpan: PACE.authorSpan * gapK };
    // 采集期间把B站请求的最小间隔拉大，结束再恢复
    if (dy.setPacing) dy.setPacing(650 * gapK);
    if (Number(st.quality) > 80) {
      const vip = await dy.vipInfo().catch(() => null);
      if (vip && !vip.active) {
        qualityNotice = vip.login
          ? '当前账号大会员未生效，B站只下发 1080P；1080P+/4K/HDR/杜比/8K 需有效大会员'
          : '当前未登录，B站只下发低清晰度；1080P+/4K/HDR/8K 需登录有效大会员';
      }
    }
    const task = taskStart('collect', `采集 ${targets.length} 个目标`, { total: targets.length, cancelable: true });
    const report = [];
    let downloaded = 0, skipped = 0, failed = 0, downloadFailed = 0, worksSeen = 0;
    let manualJumpsTotal = 0, userSkippedTotal = 0;
    const stopped = () => collectState.stop;
    const push = (o) => { report.push(o); broadcast('collect:progress', { ...o, downloaded, skipped, failed }); };
    // 采集结束汇总（渲染层弹窗，不自动关闭）
    const summary = {
      stopped: false, riskAbort: false, riskReason: '', mode: collectOnly ? 'collect' : (fullScan ? 'full' : 'incremental'),
      collectOnly,
      error: '', authors: { total: 0, ok: 0, fail: 0, stopped: 0 },
      works: 0, downloaded: 0, skipped: 0, downloadFailed: 0, manualJumps: 0, userSkipped: 0, errors: [], startedAt: Date.now(), finishedAt: 0, qualityNotice: '',
    };
    const recordAuthor = (name, status, reason) => {
      if (status === 'ok') summary.authors.ok++;
      else if (status === 'stopped') summary.authors.stopped++;
      else {
        summary.authors.fail++;
        if (summary.errors.length < 200) summary.errors.push({ author: name || 'UP主', reason: reason || '未知异常' });
      }
    };
    const finalizeSummary = (errMsg) => {
      summary.stopped = stopped();
      summary.riskAbort = !!collectState.riskAbort;
      summary.riskReason = collectState.riskReason || '';
      if (errMsg) {
        summary.error = String(errMsg);
        summary.authors.fail++;
        if (summary.errors.length < 200) summary.errors.push({ author: '采集任务', reason: String(errMsg) });
      }
      const accounted = summary.authors.ok + summary.authors.fail + summary.authors.stopped;
      if (summary.authors.total > accounted) summary.authors.stopped += summary.authors.total - accounted;
      summary.works = worksSeen;
      summary.collectOnly = collectOnly;
      summary.downloaded = downloaded;
      summary.skipped = skipped;
      summary.downloadFailed = downloadFailed;
      summary.manualJumps = manualJumpsTotal;
      summary.userSkipped = userSkippedTotal;
      summary.finishedAt = Date.now();
      summary.qualityNotice = qualityNotice;
      logActivity('collect', `end ok=${summary.authors.ok} fail=${summary.authors.fail} stopped=${summary.authors.stopped} downloaded=${downloaded} failed=${downloadFailed}${errMsg ? ' err=' + errMsg : ''}`);
      try { broadcast('collect:done', summary); } catch { }
      return summary;
    };
    // 「已下载」必须是索引正常且文件还在，否则（进回收站/文件被删）重新下回来
    const hasLocal = (awemeId) => {
      const row = lib.db.prepare("SELECT abs_path,status FROM work WHERE douyin_id=? AND status='ok' LIMIT 1").get(String(awemeId));
      if (!row || !row.abs_path) return false;
      return fs.existsSync(row.abs_path);
    };
    // 单条/合集/采集列表点选下载：记录为“手动跳着下载”，增量更新不把它当作顺序覆盖
    const markManualDownload = (awemeId) => {
      try {
        const w = lib.db.prepare("SELECT author_id,douyin_id FROM work WHERE douyin_id=? AND status='ok' LIMIT 1").get(String(awemeId));
        if (w && w.author_id) lib.markCollectManual(w.author_id, w.douyin_id || String(awemeId));
      } catch { }
    };
    // 本地已落盘的分 P 序号：库里按同一稿件查全部行（文件名 _P{n}；无标记视为单P/P1）
    const localPartSet = (awemeId) => {
      const set = new Set();
      try {
        const rows = lib.db.prepare("SELECT filename,abs_path FROM work WHERE douyin_id=? AND status='ok'").all(String(awemeId)) || [];
        for (const r of rows) {
          if (!r || !r.abs_path || !fs.existsSync(r.abs_path)) continue;
          const m = /.*_P(\d+)(?=\D|$)/i.exec(String(r.filename || ''));
          set.add(m ? Number(m[1]) || 1 : 0);
        }
      } catch { }
      return set;
    };
    // 索引可能还没扫到刚下/外部工具放进去的文件：再按UP主目录里的「ID_…」文件名查重（含年份/季度子目录）
    const diskIdCache = new Map();
    const diskPartCache = new Map();
    const diskIdsFor = (authorDirName) => {
      if (diskIdCache.has(authorDirName)) return diskIdCache.get(authorDirName);
      const set = new Set();
      const partsMap = new Map();
      const walk = (dir, depth) => {
        let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          // 文件名里的 BV/av 号可能出现在任意位置（模板如 %Desc_%ID），不能只匹配开头
          const m = e.name.match(/(BV[0-9A-Za-z]{8,}|av\d{6,})/);
          if (m) {
            const id = m[1];
            set.add(id);
            const pm = /.*_P(\d+)(?=\D|$)/i.exec(e.name);
            const pset = partsMap.get(id) || new Set();
            pset.add(pm ? Number(pm[1]) || 1 : 0);
            partsMap.set(id, pset);
          }
          if (e.isDirectory() && depth < 4) walk(path.join(dir, e.name), depth + 1);
        }
      };
      walk(path.join(lib.sourceRoot, authorDirName), 0);
      diskIdCache.set(authorDirName, set);
      diskPartCache.set(authorDirName, partsMap);
      return set;
    };
    // —— 采集设置过滤（采集条件：日期区间 / 时长）——
    const startMs = st.startDate ? new Date(st.startDate + 'T00:00:00').getTime() : 0;
    const endMs = st.endDate ? new Date(st.endDate + 'T23:59:59').getTime() : 0;
    const exWords = String(st.excludeWords || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    const filterReason = (it) => {
      const t = Number(it.createTime) || 0;
      if (startMs && t && t < startMs) return '早于起始日期';
      if (endMs && t && t > endMs) return '晚于结束日期';
      if (st.skipTop && it.isTop) return '设置跳过置顶视频';
      // 空间列表接口不返回点赞数（恒为 0），只有拿到真实值时才用它过滤，避免把整页视频全过滤掉
      if (st.minLikes && Number(it.likes) > 0 && Number(it.likes) < st.minLikes) return `点赞低于 ${st.minLikes}`;
      if (st.minPlays && Number(it.plays || 0) < st.minPlays) return `播放低于 ${st.minPlays}`;
      if (exWords.length && exWords.some((w) => String(it.desc || '').includes(w))) return '命中排除关键词';
      if (st.maxDur && Number(it.durationMs) > st.maxDur * 1000) return `时长超过 ${st.maxDur} 秒`;
      return '';
    };
    // 目标目录：UP主[/YYYY年][/第N季度]（分年/分季与 scan 的识别规则一致）
    const dirFor = (authorDirName, it) => {
      const t = Number(it.createTime) || 0;
      const parts = [authorDirName];
      let year = 0, quarter = 0;
      if (t && st.byYear) {
        const d = new Date(t);
        year = d.getFullYear();
        parts.push(year + '年');
        if (st.byQuarter) { quarter = Math.floor(d.getMonth() / 3) + 1; parts.push('第' + quarter + '季度'); }
      }
      return { dirRel: parts.join('/'), year, quarter };
    };
    // 未登录时B站只给很少的数据，先说清楚，别让用户误以为是采集失败
    const loginState = await dy.loginState().catch(() => null);
    if (loginState && !loginState.loggedIn) {
      push({ target: '登录状态', ok: true, summary: '未登录 B 站：视频列表大概率拉不全，建议先登录再采集' });
    }

    // 翻页：网络抖动重试；B站明确空 body/风控时不反复撞接口，换无签名通道试一次后交给上层提示重新登录。
    const fetchPosts = async (secUid, cursor, diag = {}) => {
      let postsError = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        await pauseGate();
        if (stopped()) return null;
        let p = null;
        try {
          p = await dy.posts(secUid, cursor, 40);
        } catch (e) {
          postsError = e;
          if (e && e.dyBlocked) break;
        }
        if (p && Array.isArray(p.items) && (p.items.length || !p.hasMore)) {
          if (attempt > 0) slowDown();
          return p;
        }
        await sleep(jitter(pace.pageMin * 2, pace.pageSpan * 2) * (attempt + 1));
      }
      if (postsError && postsError.dyBlocked) {
        try {
          const raw = await dy.postsRaw(secUid, cursor, 18);
          if (raw && Array.isArray(raw.items) && (raw.items.length || !raw.hasMore)) return raw;
        } catch (e) {
          postsError = e;
        }
      }
      diag.error = postsError;
      slowDown();
      return null;
    };

    // 单条下载：网络抖动重试 N 次；「没有可用地址」这类是视频本身的问题，不重试
    // 暂停时立刻中断在途下载（分片保留），继续后从断点续传，不消耗重试次数
    const downloadOne = async (item, dir, expectedSecUid = '', requireAuthorMatch = false, onProgress = () => { }, pick = null) => {
      let lastErr = null;
      for (let attempt = 0; attempt < st.retries;) {
        await pauseGate();
        if (stopped()) throw Object.assign(new Error('已手动停止下载'), { aborted: true });
        try {
          return await lib.downloadAweme(item, onProgress, downloadOptionsFromSettings(st, {
            group, dirRel: dir.dirRel, year: dir.year, quarter: dir.quarter,
            expectedSecUid, requireAuthorMatch,
            streamPick: pick,
            shouldStop: () => collectState.stop || collectState.paused,
            hardStop: stopped,
          }));
        } catch (e) {
          lastErr = e;
          if (stopped()) break;
          if (collectState.paused && e && e.aborted) {
            try { onProgress({ paused: true, phase: 'paused', percent: 0 }); } catch { }
            await pauseGate();
            continue;
          }
          attempt++;
          if (e && (e.aborted || e.retryable === false)) break;   // 停止 / 合并失败 / 空间不足：重试只会重下整条
          if (/没有可用的视频地址|缺少视频 ID/.test(e.message)) break;
          // 接口/CDN 风控冷却中：先等冷却结束（顶部有倒计时提示）再重试，别硬撞
          if ((e && (e.dyBlocked || e.biliBlocked)) || (dy.riskLeft && dy.riskLeft() > 0)) await riskWait();
          await sleep(jitter(1200, 1800) * gapK * attempt);
        }
      }
      throw lastErr || new Error('下载失败');
    };

    // —— 动态并发控制：默认按设置并行（默认 3 位UP主），稳定自动回升、风控/失败自动降速 ——
    const baseConc = Math.max(1, Math.min(8, Number(st.concurrency) || 3));
    const maxConc = Math.min(8, Math.max(baseConc, 5));
    let desired = baseConc, healthy = 0, lastAdjust = 0;
    let completedTargets = 0;
    const totalTargets = Math.max(1, targets.length);
    const finishTarget = () => {
      completedTargets++;
      taskUpdate(task, { percent: (completedTargets / totalTargets) * 100 });
    };
    const noteConc = () => taskUpdate(task, { note: `并行 ${desired} 位UP主 · 下载 ${downloaded} · 失败 ${failed}` });
    const speedUp = () => {
      healthy++;
      const now = Date.now();
      if (desired < maxConc && healthy >= 6 && now - lastAdjust > 4000) {
        desired++; healthy = 0; lastAdjust = now; noteConc();
      }
    };
    const slowDown = () => {
      healthy = 0; lastAdjust = Date.now();
      if (desired > 1) { desired--; noteConc(); }
    };
    // 连续多位UP主都命中视频接口风控时全局熔断，避免把同一登录态继续往验证页里送。
    let riskStreak = 0;
    const RISK_ABORT_STREAK = 3;
    const tripRiskBreaker = (reason) => {
      riskStreak++;
      if (riskStreak < RISK_ABORT_STREAK || collectState.stop) return;
      collectState.riskAbort = true;
      collectState.riskReason = String(reason || 'B 站稿件接口连续拒绝返回数据');
      collectState.stop = true;
      try { logError('collect.circuit', new Error(collectState.riskReason)); } catch { }
    };
    const clearRiskStreak = () => { riskStreak = 0; };

    // 风控冷却等待：接口被限时先睡到冷却结束（最多 5 分钟一段），期间给用户明确提示，而不是干撞到整轮下不动
    const riskWait = async () => {
      let lastNote = 0;
      // 250ms 分片等待：点停止后立刻退出，不再干睡 5 分钟一段
      while (!stopped()) {
        const left = (dy.riskLeft && dy.riskLeft()) || 0;
        if (left <= 0) return;
        const now = Date.now();
        if (now - lastNote > 1500) {
          lastNote = now;
          taskUpdate(task, { note: `B 站限流冷却中，约 ${Math.ceil(left / 1000)}s 后自动继续（可随时停止）…` });
        }
        await sleep(Math.min(250, left));
      }
    };

    async function runAuthorPool(authorList) {
      summary.authors.total = authorList.length;
      let nextIdx = 0, active = 0;
      const acquire = async () => {
        while (!stopped() && active >= desired) await sleep(120);
        active++;
      };
      const release = () => { active = Math.max(0, active - 1); };
      const startedIds = new Set();
      const collectOneAuthor = async (t) => {
        if (t && t.id && collectState.skip.has(t.id)) return;   // 采集中被移出采集列表：本轮直接跳过
        if (t && t.id) startedIds.add(t.id);
        let authorName = t.name || '';
        if (!authorName) {
          const prof = await dy.profile(t.secUid).catch(() => null);
          authorName = (prof && prof.nickname) || '';
        }
        const dirHint = (t.dirHint && !/[\\/]/.test(t.dirHint)) ? t.dirHint : existingAuthorDir(t.secUid, authorName);
        const authorDirName = dirHint || Library.safeName(authorName || 'B站下载') || 'B站下载';
        const diskIds = skipExisting ? diskIdsFor(authorDirName) : null;
        const diskParts = skipExisting ? (diskPartCache.get(authorDirName) || new Map()) : null;
        let profileWorkCount = null;
        // 先核验UP主绑定，MID 挂错人就直接停，绝不把别人的视频下进这个UP主目录
        if (t.id && t.secUid) {
          const a = lib.db.prepare('SELECT id,name,alias,dy_nickname,sec_uid,douyin_id,uid FROM author WHERE id=?').get(t.id);
          if (a) {
            const chk = await verifyAuthorBinding(a);
            profileWorkCount = chk.profile && Number(chk.profile.workCount) || null;
            if (!chk.ok) {
              if (t.id) authorStateSet(t.id, { status: 'fail', fresh: 0, skipped: 0, failed: 0, reason: chk.reason, dir: authorDirName });
              push({ target: t.raw || authorName, ok: false, author: authorName, reason: chk.reason });
              recordAuthor(authorName, 'fail', chk.reason);
              return;
            }
            if (chk.secUid) t.secUid = chk.secUid;
          }
        } else if (dirHint && t.secUid) {
          // 链接采集落到已有UP主目录时，也必须确认链接账号就是这个目录的UP主
          const da = lib.db.prepare('SELECT id,name,alias,dy_nickname,sec_uid,douyin_id,uid FROM author WHERE dir_rel=? OR name=? LIMIT 1').get(dirHint, dirHint);
          if (da) {
            const chk = await verifyAuthorBinding(da);
            const boundSec = chk.secUid || da.sec_uid;
            const prof = chk.profile || null;
            profileWorkCount = prof && Number(prof.workCount) || null;
            if (!chk.ok || (boundSec && t.secUid && boundSec !== t.secUid)) {
              const reason = !chk.ok
                ? chk.reason
                : `链接 MID 与本地/作者信息.txt 绑定「${da.name}」不一致，已停止采集；昵称相似不能作为改绑依据。`;
              lib.auditAuthor(da.id, 'collect-blocked', { field: 'sec_uid', old: boundSec || '', next: t.secUid, source: 'collect:link', result: 'blocked', detail: reason });
              push({ target: t.raw || authorName, ok: false, author: authorName, reason });
              recordAuthor(authorName, 'fail', reason);
              return;
            }
          }
        }
        if (t.id) authorStateSet(t.id, { status: 'running', reason: '', page: 0, pages: 0, total: profileWorkCount || 0, seen: 0, fresh: 0, skipped: 0, failed: 0, dir: authorDirName });
        // 风控空响应、UP主清空视频和 SEC 失效无法靠单次详情/搜索可靠区分。
        // 采集期禁止自动改绑 SEC，避免把同名或推荐账号的视频写进当前UP主目录；
        // 明确挂错时由UP主页/Excel 链接人工重绑，修复中心仍保留人工核对入口。
        let cursor = 0, seen = 0, fresh = 0, page = 0, stopAuthor = false, oldStreak = 0, authorFailed = 0, lastErrMsg = '';
        let totalWorks = profileWorkCount || 0, totalPages = 0;
        let pageFresh = 0, pageFailed = 0, pageHandled = 0;
        let skippedDecision = 0, manualJumps = 0;
        // 采集决策：区分“用户手动跳着下载”与顺序采集覆盖，以及用户主动不下载的视频
        const decMap = t.id ? lib.collectDecisionMap(t.id) : new Map();
        // maxNew 是「每位UP主」累计上限：之前每页都清零，翻两页就会下到 2×maxNew
        let newWorksDispatched = 0;
        // 下载单个条目（含多 P 的单个分 P）；由文件级并发池调度，多个条目可同时下载
        const runUnitJob = async ({ it, full, unit, dir, ownSec }) => {
          const entry = recentPush({ awemeId: it.awemeId, author: authorName, desc: unit.desc || it.desc || it.title || '', partNo: Number(unit.partNo) || 0, cid: Number(unit.cid) || 0, durationMs: unit.durationMs || 0, status: 'downloading', progress: 0, phase: 'video', reason: '', kind: 'video', dir: dir.dirRel });
          logActivity('dl', `start ${authorName} ${it.awemeId} p${unit.partNo || unit.page || 1} ${String(unit.desc || it.title || '').slice(0, 60)}`);
          let lastPct = -1, lastAt = 0;
          const onProg = (p) => {
            if (!p) return;
            if (p.paused) {
              lastPct = -1; lastAt = Date.now();
              recentUpdate(entry, { status: 'wait', progress: 0, phase: '', speed: 0, eta: 0, reason: '已暂停（点继续续传）' });
              return;
            }
            const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
            if (pct < lastPct) lastPct = -1;
            const meta = recentMetaPatch(entry, p);
            if (pct === lastPct && p.phase === entry.phase && !meta && entry.status === 'downloading') return;
            const now = Date.now();
            if (!meta && now - lastAt < 120 && pct < 100) return;
            lastAt = now; lastPct = pct;
            recentUpdate(entry, { status: 'downloading', progress: pct, phase: p.phase || 'download', speed: p.speed || 0, eta: p.eta || 0, reason: '', ...(meta || {}) });
          };
          try {
            const res = await downloadOne(unit, dir, ownSec, true, onProg);
            downloaded++; fresh++; pageFresh++; syncAuthorState();
            if (diskIds) diskIds.add(String(it.awemeId));
            if (diskParts) {
              const ps = diskParts.get(String(it.awemeId)) || new Set();
              ps.add(Number(unit.partNo) || 0);
              diskParts.set(String(it.awemeId), ps);
            }
            recentUpdate(entry, { status: 'done', progress: 100, phase: '', file: res && res.file, qualityId: (res && res.qualityId) || 0, qualityLabel: (res && res.qualityLabel) || '', width: (res && res.width) || 0, height: (res && res.height) || 0, audioLabel: (res && res.audioLabel) || '', audioCodec: (res && res.audioCodec) || '' });
            // 每下完一条立刻把该UP主最新本地作品数推给采集页，不等轮询/整位UP主结束
            if (t.id) broadcast('collect:author', { id: t.id, workCount: lib.playableAuthorCount(t.id) });
            logActivity('dl', `done ${authorName} ${it.awemeId}`);
          } catch (err) {
            if (err && err.aborted) {
              logActivity('dl', `abort ${authorName} ${it.awemeId}`);
              recentUpdate(entry, { status: 'fail', progress: 0, phase: '', reason: '已手动停止（可在下载列表点重试继续）' });
              push({ target: it.awemeId, ok: false, author: full.authorName, reason: '已手动停止' });
              recentSave();
              return;
            }
            failed++; downloadFailed++; authorFailed++; pageFailed++; lastErrMsg = err.message; syncAuthorState();
            logActivity('dl', `fail ${authorName} ${it.awemeId} ${err.message}`);
            recentUpdate(entry, { status: 'fail', progress: 0, phase: '', reason: err.message });
            push({ target: it.awemeId, ok: false, author: full.authorName, reason: err.message });
          }
          recentSave();
          taskUpdate(task, { note: `${full.authorName || t.secUid} · 本次新采 ${fresh}${limit ? '/' + limit : ''} · 累计下载 ${downloaded} · 并行 ${desired} 位UP主` });
        };
        // 每处理/下载完一条就刷新作者状态，行内页数/已采个数实时变化（不会整页卡在“已采 0 个”）
        const syncAuthorState = () => {
          if (!t.id) return;
          authorStateSet(t.id, { status: 'running', page, pages: totalPages, total: totalWorks, seen, fresh, skipped: Math.max(0, seen - fresh - authorFailed), failed: authorFailed, dir: authorDirName, reason: '', collectOnly });
        };
        let foreignItems = 0;   // 联合投稿等「非本UP主」条目：核对 STAFF 后照常下载；只跳过确认无关的
        let collabItems = 0, unrelatedItems = 0;
        let lastPage = null, listIncomplete = false, incompleteReason = '', incrementalCaughtUp = false;
        let knownStreakPages = 0;
        // 扫描与下载流水线化：本页任务丢进文件级并发池后继续翻下一页，不再等整页下载完才翻页
        // （队列深度由 acquireFileSlot / 动态并发上限控制，不增加同时在下的文件数）
        const pendingJobs = new Set();
        const postDiag = {};
        while (!stopAuthor && !stopped() && (!st.maxPages || page < st.maxPages) && !(t.id && collectState.skip.has(t.id))) {
          // B站空间稿件接口 pn>100 一律 HTTP 412（单排序深度上限 100 页）；提前停住并说明，不当作风控熔断
          const nextPp = Math.floor(Number(cursor) || 0) + 1;
          if (nextPp > 100) {
            const per = Number(lastPage && lastPage.pageSize) || 40;
            listIncomplete = true;
            incompleteReason = `B站稿件列表最多翻到第 100 页（当前每页 ${per} 条，约 ${per * 100} 条）；该UP主投稿超出单排序深度分页上限，已扫描前 100 页，剩余投稿需按分区拆分后再补`;
            break;
          }
          page++;
          let p = await fetchPosts(t.secUid, cursor, postDiag);
          const blocked = !!(postDiag.error && postDiag.error.dyBlocked);
          if (!p && page === 1 && t.id && !blocked) {
            lib.auditAuthor(t.id, 'sec-repair-suppressed', {
              field: 'sec_uid', old: t.secUid || '', source: 'collect:no-auto-rebind', result: 'blocked',
              detail: '首页视频拉取失败/空响应；未自动按视频详情或昵称搜索改绑，避免风控响应造成串号。',
            });
          }
          if (!p) {
            if (stopped()) break;   // 手动停止不是「拉取失败」，别记成风控错误
            listIncomplete = true;
            incompleteReason = blocked
              ? `B 站稿件接口拒绝返回列表（${postDiag.error.message || '空响应/风控'}）；账号资料接口仍可访问，通常是登录态被降级或请求被风控。请在设置中重新登录 B 站、降低采集频率或稍后再试。已停止该UP主，不会自动改绑 MID。`
              : '视频列表拉取失败或返回不完整，可能触发风控、需要登录，或该账号已清空/隐藏视频。已停止且不会自动改绑 MID；请稍后重试，或用 Excel/正确主页链接人工核对绑定。';
            lastErrMsg = incompleteReason;
            logError('collect.posts', postDiag.error || new Error(incompleteReason));
            if (blocked) tripRiskBreaker(incompleteReason);
            slowDown();
            break;
          }
          lastPage = p;
          totalWorks = Number(p.total) || profileWorkCount || totalWorks || 0;
          totalPages = Number(p.pages) || (totalWorks && p.pageSize ? Math.ceil(totalWorks / p.pageSize) : totalPages);
          syncAuthorState();
          pageFresh = 0; pageFailed = 0; pageHandled = 0;
          const pageJobs = [];
          let pageExisting = 0;
          for (const it of p.items) {
            if (stopped()) break;
            if (limit && newWorksDispatched >= limit) { stopAuthor = true; break; }
            // 无论是否跳过/新下载，拿到官方封面地址就回填，旧视频的抽帧缩略图也会被换成UP主上传的封面
            try { if (it.awemeId && it.coverUrl) queueOfficialCover(it.awemeId, it.coverUrl); } catch { }
            const itemSec = String(it.secUid || '').trim();
            const targetSec = String(t.secUid || '').trim();
            let ownSec = itemSec || t.secUid;
            let detailStaff = null;
            if (targetSec && itemSec !== targetSec) {
              // 联合投稿：主投稿人是别人、本UP主是参投 STAFF，只要详情 staff 里有目标 MID 就照常下载。
              // 空间列表没带 mid 时也靠详情 staff 核对，并把 staff 带给下载门禁。
              foreignItems++;
              let rel = null;
              try {
                const d = await dy.detail(it.awemeId);
                if (d) {
                  detailStaff = Array.isArray(d.staff) ? d.staff : [];
                  const mids = detailStaff.map((s) => String(s.mid || '')).filter(Boolean);
                  rel = String(d.secUid || '') === targetSec || mids.includes(targetSec);
                }
              } catch { rel = null; }
              if (rel === false) {
                unrelatedItems++; skipped++;
                if (page === 1 && unrelatedItems > Math.max(3, p.items.length * 0.6)) {
                  const reason = '接口返回的稿件绝大多数与本UP主无关（疑似风控串号），已停止该UP主并拒绝落盘';
                  failed++; downloadFailed++; authorFailed++; pageFailed++; lastErrMsg = reason;
                  listIncomplete = true; incompleteReason = reason; stopAuthor = true;
                  if (t.id) {
                    lib.auditAuthor(t.id, 'collect-identity-block', {
                      field: 'work_sec_uid', old: targetSec, next: itemSec || '(empty)',
                      source: 'collect:download-gate', result: 'blocked', detail: `页面 ${p.items.length} 条中 ${unrelatedItems} 条与本UP主无关`,
                    });
                  }
                  push({ target: it.awemeId, ok: false, author: authorName, reason });
                  break;
                }
                pageHandled++;
                continue;
              }
              if (rel === true) collabItems++;
            }
            seen++; worksSeen++;
            const bvid = String(it.awemeId);
            const dec = decMap.get(bvid) || null;
            // 本轮开始前是否已被采集顺序扫过（stageWork 会插入/更新，所以必须在写入前判断）
            const stagedBefore = t.id ? lib.stagedExists(t.id, bvid) : false;
            syncAuthorState();
            // 起始日期之前的视频：帖子按发布时间倒序，连续 3 条都早于起始日期就不再往前翻（置顶除外）
            const tms = Number(it.createTime) || 0;
            if (startMs && tms && tms < startMs && !it.isTop) {
              if (++oldStreak >= 3) { stopAuthor = true; break; }
            } else oldStreak = 0;
            const why = filterReason(it);
            if (why) { skipped++; pageHandled++; continue; }
            // 用户之前主动不下载的视频：默认跳过并算作已处理；全量补漏勾选“包含”时才重新纳入
            const skipByDecision = !!(dec && dec.skipAt > 0) && !(fullScan && st.includeSkipped);
            if (skipByDecision) {
              if (t.id) { try { lib.stageWork(t.id, authorName, it); } catch { } }
              skipped++; skippedDecision++; pageHandled++; syncAuthorState(); continue;
            }
            if (t.id && fullScan && st.includeSkipped && dec && dec.skipAt > 0) {
              try { lib.clearCollectSkip(t.id, bvid); } catch { }
              dec.skipAt = 0;
            }
            // 本地已有文件、却从未被采集顺序扫过，并且是手动下载的：不能当作“已覆盖到这一页”
            const isManualOnly = !stagedBefore && !!(dec && dec.manualAt > 0);
            const full = { ...it, nickname: it.nickname || authorName, authorName: it.nickname || authorName, ...(detailStaff ? { staff: detailStaff } : {}) };
            const dir = dirFor(authorDirName, it);
            // 风控冷却：接口被限时先等冷却结束，而不是继续硬撞（撞满就整轮下不动）
            await riskWait();
            // 已下载的单P本地文件（无 _P 后缀）直接跳过：空间接口对老视频常不带 videos 字段，
            // 全量补漏若为每条已存在视频都拉 pagelist，大作者会像卡在最后几页一样慢十几分钟。
            // 多P本地文件带 _P{n} 后缀，仍走下面分P校验补齐缺失分P。
            let skipDbParts = null, skipDiskSet = null;
            const loadLocalParts = () => {
              if (!skipDbParts) {
                skipDbParts = localPartSet(it.awemeId);
                skipDiskSet = diskParts ? diskParts.get(String(it.awemeId)) : null;
              }
              return skipDbParts;
            };
            if (skipExisting && Number(it.videos) <= 1) {
              const have = loadLocalParts();
              if (have.has(0) || (skipDiskSet && skipDiskSet.has(0))) {
                if (t.id) { try { lib.stageWork(t.id, authorName, it); } catch { } }
                skipped++; pageExisting++;
                if (isManualOnly && !collectOnly) manualJumps++; else pageHandled++;
                syncAuthorState(); continue;
              }
            }
            // 先拿分P列表：多P稿件不管新老记录都要按全部P拆任务；分P接口失败会回退详情 pages
            // 空间列表若明确 videos===1 就不额外打分P接口，减少采集请求量
            const knownSingle = Number(it.videos) === 1;
            let parts = [];
            if (!knownSingle) {
              try { parts = await dy.pages(it.awemeId); } catch { parts = []; }
              if ((!parts || !parts.length) && Array.isArray(it.pages)) parts = it.pages;
            }
            if (parts.length === 1 && parts[0].cid) full.cid = parts[0].cid;
            // 不管边采边下还是仅采集，都先把列表元数据存一份，供单作者采集列表页浏览/勾选下载
            let stageInserted = false;
            if (t.id) {
              try {
                const sr = lib.stageWork(t.id, authorName, { ...it, cid: full.cid || it.cid });
                stageInserted = !!(sr && sr.inserted);
              } catch { }
            }
            if (collectOnly) {
              if (stageInserted) { fresh++; pageFresh++; }
              if (stageInserted) newWorksDispatched++;
              pageHandled++;
              syncAuthorState();
              if (limit && newWorksDispatched >= limit) { stopAuthor = true; break; }
              continue;
            }
            const numbered = parts.length > 1;
            const allUnits = numbered
              ? parts.map((pg) => ({
                ...full, cid: pg.cid, partNo: pg.page, partName: pg.part,
                desc: `${full.desc || ''} P${pg.page}${pg.part ? ' ' + pg.part : ''}`.trim(),
                durationMs: Number(pg.duration) ? pg.duration * 1000 : full.durationMs,
              }))
              : [full];
            let units = allUnits;
            if (skipExisting) {
              const dbParts = loadLocalParts();
              const diskSet = skipDiskSet;
              const hasPart = (n) => {
                const p = Number(n) || 0;
                return dbParts.has(p) || (p === 1 && dbParts.has(0)) || !!(diskSet && (diskSet.has(p) || (p === 1 && diskSet.has(0))));
              };
              if (!numbered) {
                if (hasPart(0) || hasPart(1)) {
                  skipped++; pageExisting++;
                  if (isManualOnly) manualJumps++; else pageHandled++;
                  continue;
                }
              } else {
                // 已经下过部分分P的多P稿件：只补缺失分P，全部本地已有才跳过
                const missing = allUnits.filter((u) => !hasPart(Number(u.partNo) || 0));
                if (!missing.length) {
                  skipped++; pageExisting++;
                  if (isManualOnly) manualJumps++; else pageHandled++;
                  continue;
                }
                units = missing;
              }
            }
            newWorksDispatched++;
            pageHandled++;
            for (const unit of units) {
              // 扫描到未下载作品先入下载列表为“待下载”，拿到文件下载槽后再转为“下载中”
              const pend = recentPush({ awemeId: it.awemeId, author: authorName, desc: unit.desc || it.desc || it.title || '', partNo: Number(unit.partNo) || 0, cid: Number(unit.cid) || 0, durationMs: unit.durationMs || 0, status: 'pending', progress: 0, phase: '', reason: '', kind: 'video', dir: dir.dirRel });
              pageJobs.push({ it, full, unit, dir, ownSec, entry: pend });
            }
            // 达到该UP主的累计新采上限：不再翻下一页
            if (limit && newWorksDispatched >= limit) { stopAuthor = true; break; }
          }
          // 整页的下载任务交给文件级并发池排队，扫描直接继续下一页（流水线）
          if (pageJobs.length) {
            recentSave();
            for (const job of pageJobs) {
              const markJobStopped = (job) => {
                if (!job || !job.entry) return;
                recentUpdate(job.entry, { status: 'fail', progress: 0, phase: '', reason: '已手动停止（可在下载列表点重试继续）' });
                recentSave();
              };
              const jobP = (async () => {
                await acquireFileSlot();
                try {
                  await pauseGate();
                  if (stopped()) { markJobStopped(job); return; }
                  await riskWait();
                  if (stopped()) { markJobStopped(job); return; }
                  await runUnitJob(job);
                } finally { releaseFileSlot(); }
              })();
              pendingJobs.add(jobP);
              jobP.catch(() => { }).finally(() => pendingJobs.delete(jobP));
            }
          }
          syncAuthorState();
          if (!p.items.length || pageFailed > pageFresh) slowDown(); else speedUp();
          // 日常增量：视频按时间倒序，连续 N 页都被采集顺序覆盖（或属于用户主动跳过/过滤），
// 才认为追到上次采集位置。随机手动跳着下载的文件不算覆盖，避免增量误判已追平。
          if (incremental && skipExisting && !stopAuthor && !pageFailed
            && p.items.length > 0 && pageHandled === p.items.length) {
            knownStreakPages++;
            if (knownStreakPages >= st.incrementalPages) {
              incrementalCaughtUp = true;
              stopAuthor = true;
            }
          } else {
            knownStreakPages = 0;
          }
          if (!p.hasMore || p.cursor === cursor) break;   // cursor 不前进就别再翻，防止原地打转
          cursor = p.cursor;
          if (!stopAuthor) await sleep(jitter(pace.pageMin, pace.pageSpan));
        }
        // 所有已扫描到的页都已派发完后，等本UP主的下载队列清空再给出最终状态/统计
        if (pendingJobs.size) await Promise.allSettled([...pendingJobs]);
        if (!stopped() && !stopAuthor && lastPage) {
          if (st.maxPages && page >= st.maxPages && lastPage.hasMore) {
            listIncomplete = true;
            incompleteReason = `达到设置的最大页数 ${st.maxPages}，UP主视频可能未扫完`;
          } else if (lastPage.hasMore && lastPage.cursor === cursor) {
            listIncomplete = true;
            incompleteReason = '分页游标未继续前进，视频列表可能未扫完';
          }
          if (!listIncomplete && page === 1 && seen === 0 && profileWorkCount > 0) {
            listIncomplete = true;
            incompleteReason = `账号资料显示约 ${profileWorkCount} 个视频，但视频列表返回 0 条；通常是登录态被降级或触发风控，请重新登录 B 站或稍后再试。`;
            tripRiskBreaker(incompleteReason);
          }
        }
        const interrupted = stopped() && !stopAuthor;
        if (!seen) {
          const reason = interrupted
            ? '已停止，下次继续'
            : (incompleteReason || '没拉到视频：可能需要先登录 B 站，或触发风控；不会自动改绑 MID，可在UP主页用主页链接人工核对。');
          if (!interrupted) failed++;
          if (t.id) authorStateSet(t.id, { status: interrupted ? 'wait' : 'fail', page, pages: totalPages, total: totalWorks, seen, fresh, skipped: 0, failed: authorFailed, reason, dir: authorDirName });
          if (interrupted) push({ target: t.raw || authorName, ok: true, author: authorName, summary: '已停止，下次继续' });
          else push({ target: t.raw || authorName, ok: false, author: authorName, reason });
          recordAuthor(authorName, interrupted ? 'stopped' : 'fail', reason);
        } else {
          const okNew = fresh;
          const finalFail = authorFailed > 0 || listIncomplete;
          const manualNote = manualJumps > 0 ? `；识别到手动跳着下载 ${manualJumps} 条（未计入连续覆盖）` : '';
          const decisionNote = skippedDecision > 0 ? `主动不下载跳过 ${skippedDecision} 条（全量补漏可选是否包含）` : '';
          const caughtReason = incrementalCaughtUp
            ? `增量追新：最近 ${st.incrementalPages} 页均已被采集覆盖（停在第 ${page}${totalPages ? '/' + totalPages : ''} 页），更早历史未翻；仍有作品未采，点「全量补漏」可补全${manualNote}${decisionNote ? '；' + decisionNote : ''}`
            : '';
          const finalReason = interrupted
            ? '已停止，下次继续'
            : (authorFailed > 0 ? lastErrMsg : (listIncomplete ? incompleteReason : (caughtReason || (decisionNote ? decisionNote + manualNote : manualNote.replace(/^；/, '')))));
          if (!interrupted && !listIncomplete) clearRiskStreak();
          // 增量追新只翻了最近几页（连续 N 页已被覆盖就停），不能算“采集完毕”：单独标 partial，
          // 否则用户看到本地只有一半作品却提示完成
          const finalStatus = interrupted ? 'wait'
            : (finalFail ? 'fail' : (incrementalCaughtUp ? 'partial' : 'done'));
          manualJumpsTotal += manualJumps;
          userSkippedTotal += skippedDecision;
          if (t.id) authorStateSet(t.id, {
            status: finalStatus,
            page, pages: totalPages, total: totalWorks, seen, scannedPages: page,
            fresh: okNew, skipped: Math.max(0, seen - okNew - authorFailed), failed: authorFailed, reason: finalReason, dir: authorDirName, collectOnly,
            manualJumps, userSkipped: skippedDecision,
          });
          if (listIncomplete) push({ target: t.raw || authorName, ok: false, author: authorName, reason: incompleteReason });
          push({ target: t.raw || authorName, ok: true, author: authorName, summary: collectOnly ? `仅采集：新增 ${fresh} 条到采集列表（未下载视频，可在列表中勾选下载）${decisionNote ? ' · ' + decisionNote : ''}${manualNote ? ' · ' + manualNote.replace(/^；/, '') : ''}` : `本次新采 ${fresh} 条 · 跳过 ${Math.max(0, seen - fresh - authorFailed)} 条${collabItems ? `（含 ${collabItems} 条联合投稿，已照常下载）` : ''}${unrelatedItems ? ` · 无关稿件已跳过 ${unrelatedItems} 条` : ''}${authorFailed ? ` · 失败 ${authorFailed} 条` : ''}${decisionNote ? ' · ' + decisionNote : ''}${manualNote ? ' · ' + manualNote.replace(/^；/, '') : ''}` });
          if (interrupted) recordAuthor(authorName, 'stopped', '手动停止，采集中断');
          else if (listIncomplete) recordAuthor(authorName, 'fail', incompleteReason);
          else if (authorFailed > 0) recordAuthor(authorName, 'fail', `${authorFailed} 条视频下载失败：${lastErrMsg || '未知原因'}`);
          else recordAuthor(authorName, 'ok', '');
        }
      };
      const worker = async () => {
        while (!stopped()) {
          const idx = nextIdx++;
          if (idx >= authorList.length) return;
          await acquire();
          await pauseGate();
          if (stopped()) { release(); return; }
          try {
            await collectOneAuthor(authorList[idx]);
          } catch (err) {
            const t = authorList[idx];
            failed++;
            if (t && t.id) authorStateSet(t.id, { status: 'fail', reason: err.message });
            push({ target: t && (t.raw || t.name) || 'UP主', ok: false, author: t && t.name || '', reason: err.message });
            recordAuthor((t && t.name) || 'UP主', 'fail', err.message);
          } finally {
            release();
            finishTarget();
          }
        }
      };
      noteConc();
      await Promise.all(Array.from({ length: maxConc }, () => worker()));
      // 停止时仍在排队、从未开始的UP主：明确标出，别一直显示“等待采集”
      if (stopped()) {
        for (const t of authorList) {
          if (!t || !t.id || startedIds.has(t.id)) continue;
          authorStateSet(t.id, { status: 'wait', fresh: 0, skipped: 0, failed: 0, page: 0, reason: '未开始（上次采集已停止），再点采集会从头开始' });
        }
      }
    }

    try {
      // 第一遍：处理短链/单视频/未知类型；UP主目标收集起来交给并发池
      const authorTargets = [];
      for (let ti = 0; ti < targets.length; ti++) {
        if (stopped()) break;
        await pauseGate();
        if (stopped()) break;
        let t = targets[ti];
        if (t.type === 'short') {
          const real = await resolveShort(t.url);
          const again = real ? parseTarget(real) : null;
          if (!again || again.type === 'short') { push({ target: t.raw, ok: false, reason: '短链解析失败' }); failed++; continue; }
          t = again;
        }
        if (t.type === 'unknown') { push({ target: t.raw, ok: false, reason: '无法识别为UP主或视频链接' }); failed++; continue; }
        if (t.type === 'author') { authorTargets.push(t); continue; }
        // 资源列表型：收藏夹 / 稍后再看 / 历史 / 热门 / 每周必看 / 番剧 / 课程 / 合集 / 关注 / 追番 / 动态
        if (['favlist', 'favAll', 'watchlater', 'history', 'popular', 'weekly', 'bangumi', 'cheese', 'following', 'bangumiFollow', 'dynamic', 'opus', 'collection'].includes(t.type)) {
          let list = [];
          try {
            if ((t.type === 'bangumi' || t.type === 'cheese') && t.epId) list = await dy.resource(t.type, t.id || '', 'ep' + t.epId);
            else list = await dy.resource(t.type, t.id || '', t.raw || '');
          } catch (e) {
            push({ target: t.raw, ok: false, reason: '解析列表失败：' + e.message }); failed++; continue;
          }
          if (!list || !list.length) { push({ target: t.raw, ok: false, reason: '列表为空或需要登录' }); failed++; continue; }
          push({ target: t.raw, ok: true, summary: `识别到 ${list.length} 条视频，开始批量下载` });
          // 列表里的视频并发下载（受文件级槽位限制），不再一条一条等
          await Promise.all(list.map(async (it) => {
            await acquireFileSlot();
            try {
              await pauseGate();
              if (stopped()) return;
              if (skipExisting && hasLocal(it.awemeId)) { skipped++; return; }
              const whyR = filterReason(it);
              if (whyR) { skipped++; return; }
              worksSeen++;
              const full = { ...it, nickname: it.nickname || 'B站下载', authorName: it.nickname || 'B站下载' };
              const dir = dirFor(t.alias || existingAuthorDir(it.secUid, full.nickname) || Library.safeName(full.nickname) || 'B站下载', full);
              const entry = recentPush({ awemeId: full.awemeId, author: full.nickname, desc: full.desc || full.title || '', durationMs: full.durationMs || 0, status: 'downloading', progress: 0, phase: 'video', reason: '', kind: full.pgc ? 'video' : (full.kind || 'video'), dir: dir.dirRel });
              let lastPct = -1, lastAt = 0;
              const onProg = (p) => {
                if (!p) return;
                if (p.paused) {
                  lastPct = -1; lastAt = Date.now();
                  recentUpdate(entry, { status: 'wait', progress: 0, phase: '', speed: 0, eta: 0, reason: '已暂停（点继续续传）' });
                  return;
                }
                const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
                if (pct < lastPct) lastPct = -1;
                const meta = recentMetaPatch(entry, p);
                if (pct === lastPct && p.phase === entry.phase && !meta && entry.status === 'downloading') return;
                const now = Date.now();
                if (!meta && now - lastAt < 120 && pct < 100) return;
                lastAt = now; lastPct = pct;
                recentUpdate(entry, { status: 'downloading', progress: pct, phase: p.phase || 'download', speed: p.speed || 0, eta: p.eta || 0, reason: '', ...(meta || {}) });
              };
              try {
                const res = await downloadOne(full, dir, '', false, onProg);
                downloaded++;
                recentUpdate(entry, { status: 'done', progress: 100, phase: '', file: res && res.file, qualityId: (res && res.qualityId) || 0, qualityLabel: (res && res.qualityLabel) || '', width: (res && res.width) || 0, height: (res && res.height) || 0, audioLabel: (res && res.audioLabel) || '', audioCodec: (res && res.audioCodec) || '' });
                push({ target: it.awemeId, ok: true, author: full.authorName, title: it.desc || it.title });
                push({ target: full.awemeId, ok: true, title: full.desc || full.title, author: full.nickname });
              } catch (err) {
                failed++; downloadFailed++; lastErrMsg = err.message;
                recentUpdate(entry, { status: 'fail', progress: 0, phase: '', reason: err.message });
                push({ target: full.awemeId, ok: false, reason: err.message });
              }
              recentSave();
            } finally { releaseFileSlot(); }
          }));
          continue;
        }

        // 单视频：详情接口拿不到就退回「UP主视频列表里翻这一条」
        if (t.type === 'video') {
          let item = null;
          try { item = await dy.detail(t.awemeId); } catch { item = null; }
          if (!item) {
            const sec = await dy.secFromVideo(t.awemeId).catch(() => '');
            if (sec) {
              let cursor = 0;
              for (let page = 0; page < 30 && !item; page++) {
                if (stopped()) break;
                const p = await fetchPosts(sec, cursor);
                if (!p || !p.items.length) break;
                item = p.items.find((x) => String(x.awemeId) === String(t.awemeId)) || null;
                if (!p.hasMore) break;
                cursor = p.cursor;
                await sleep(jitter(pace.pageMin, pace.pageSpan));
              }
            }
          }
          if (!item) { push({ target: t.raw, ok: false, reason: '拿不到视频详情（可能需要登录或视频已删除）' }); failed++; continue; }
          worksSeen++;
          const pick = opt.streamPick && (opt.streamPick.bvid === item.awemeId || opt.streamPick.inputId === item.awemeId || opt.streamPick.inputId === t.awemeId) ? opt.streamPick : null;
          const singleDir = dirFor(t.alias || existingAuthorDir(item.secUid, item.nickname) || Library.safeName(item.nickname || 'B站下载') || 'B站下载', item);
          // 多 P 视频：?p=N 或探流里选的分 P 只下指定分 P；不带 p 下载全部分 P
          const partSel = Number(t.part) || Number(pick && pick.part) || 0;
          let parts = [];
          try { parts = await dy.pages(item.awemeId); } catch { parts = []; }
          if ((!parts || !parts.length) && Array.isArray(item.pages)) parts = item.pages;
          if (partSel) parts = parts.filter((p) => Number(p.page) === Number(partSel));
          if (partSel && !parts.length) { failed++; downloadFailed++; recentSave(); push({ target: t.raw, ok: false, reason: '没有第 ' + partSel + ' 分 P' }); finishTarget(); continue; }
          const numberedParts = !!partSel || parts.length > 1;
          const isPartPath = numberedParts || (parts.length === 1 && Number(item.durationMs || 0) === 0);
          // 多 P 稿件同一 BV 下每条分 P 都是同一个 douyin_id，不能只看 hasLocal(awemeId)（有 P1 就把指定 P5 / 其余 P 全跳过）
          const hasLocalPart = (partNo) => {
            if (!numberedParts) return hasLocal(item.awemeId);
            const rows = lib.db.prepare("SELECT filename,abs_path FROM work WHERE douyin_id=? AND status='ok'").all(String(item.awemeId)) || [];
            const want = Number(partNo) || 0;
            return rows.some((r) => {
              if (!r || !r.abs_path || !fs.existsSync(r.abs_path)) return false;
              const pm = /.*_P(\d+)(?=\D|$)/i.exec(String(r.filename || ''));
              const rp = pm ? Number(pm[1]) || 0 : 0;
              return rp === want || (want === 1 && rp === 0);
            });
          };
          if (skipExisting && !isPartPath && hasLocal(item.awemeId)) { push({ target: t.raw, ok: true, skipped: true, title: item.desc }); skipped++; finishTarget(); continue; }
          if (isPartPath) {
            if (skipExisting && numberedParts && parts.length && parts.every((pg) => hasLocalPart(pg.page))) { skipped++; finishTarget(); continue; }
            // 多 P 稿件：各分 P 并发下载（受文件级槽位限制）
            await Promise.all(parts.map(async (pg, idx) => {
              const partNo = numberedParts ? (Number(pg.page) || idx + 1) : idx + 1;
              await acquireFileSlot();
              try {
                await pauseGate();
                if (stopped()) return;
                if (skipExisting && numberedParts && hasLocalPart(pg.page)) { skipped++; return; }
                const full = { ...item, cid: pg.cid, partNo: numberedParts ? pg.page : 0, partName: pg.part, desc: (item.desc || item.title || '') + (numberedParts ? ' P' + pg.page + ' ' + pg.part : '') };
                const pEntry = recentPush({ awemeId: item.awemeId, author: item.nickname || '', desc: full.desc, partNo: numberedParts ? Number(pg.page) : 0, cid: pg.cid, durationMs: full.durationMs || 0, status: 'downloading', progress: 0, phase: 'video', reason: '', kind: 'video', dir: singleDir.dirRel });
                let pLast = -1, pAt = 0;
                const pProg = (p) => {
                  if (!p) return;
                  if (p.paused) {
                    pLast = -1; pAt = Date.now();
                    recentUpdate(pEntry, { status: 'wait', progress: 0, phase: '', speed: 0, eta: 0, reason: '已暂停（点继续续传）' });
                    return;
                  }
                  const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
                  if (pct < pLast) pLast = -1;
                  const pMeta = recentMetaPatch(pEntry, p);
                  if (pct === pLast && p.phase === pEntry.phase && !pMeta && pEntry.status === 'downloading') return;
                  const now = Date.now();
                  if (!pMeta && now - pAt < 120 && pct < 100) return;
                  pAt = now; pLast = pct;
                  recentUpdate(pEntry, { status: 'downloading', progress: pct, phase: p.phase || 'download', speed: p.speed || 0, eta: p.eta || 0, reason: '', ...(pMeta || {}) });
                };
                try {
                  const res = await downloadOne(full, singleDir, '', false, pProg, pick);
                  downloaded++;
                  markManualDownload(item.awemeId);
                  recentUpdate(pEntry, { status: 'done', progress: 100, phase: '', file: res && res.file, qualityId: (res && res.qualityId) || 0, qualityLabel: (res && res.qualityLabel) || '', width: (res && res.width) || 0, height: (res && res.height) || 0, audioLabel: (res && res.audioLabel) || '', audioCodec: (res && res.audioCodec) || '' });
                  push({ target: item.awemeId + (numberedParts ? ' P' + pg.page : ''), ok: true, title: full.desc, author: item.nickname });
                } catch (err) {
                  failed++; downloadFailed++;
                  recentUpdate(pEntry, { status: 'fail', progress: 0, phase: '', reason: err.message });
                  push({ target: item.awemeId, ok: false, reason: err.message });
                }
                recentSave();
              } finally { releaseFileSlot(); }
            }));
          } else {
            const sEntry = recentPush({ awemeId: item.awemeId, author: item.nickname || '', desc: item.desc || item.title || '', partNo: 0, durationMs: item.durationMs || 0, status: 'downloading', progress: 0, phase: 'video', reason: '', kind: 'video', dir: singleDir.dirRel });
            let sPct = -1, sAt = 0;
            const sProg = (p) => {
              if (!p) return;
              if (p.paused) {
                sPct = -1; sAt = Date.now();
                recentUpdate(sEntry, { status: 'wait', progress: 0, phase: '', speed: 0, eta: 0, reason: '已暂停（点继续续传）' });
                return;
              }
              const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
              if (pct < sPct) sPct = -1;
              const sMeta = recentMetaPatch(sEntry, p);
              if (pct === sPct && p.phase === sEntry.phase && !sMeta && sEntry.status === 'downloading') return;
              const now = Date.now();
              if (!sMeta && now - sAt < 120 && pct < 100) return;
              sAt = now; sPct = pct;
              recentUpdate(sEntry, { status: 'downloading', progress: pct, phase: p.phase || 'download', speed: p.speed || 0, eta: p.eta || 0, reason: '', ...(sMeta || {}) });
            };
            try {
              const res = await downloadOne(item, singleDir, '', false, sProg, pick);
              downloaded++;
              markManualDownload(item.awemeId);
              recentUpdate(sEntry, { status: 'done', progress: 100, phase: '', file: res && res.file, qualityId: (res && res.qualityId) || 0, qualityLabel: (res && res.qualityLabel) || '', width: (res && res.width) || 0, height: (res && res.height) || 0, audioLabel: (res && res.audioLabel) || '', audioCodec: (res && res.audioCodec) || '' });
              recentSave();
              push({ target: t.raw, ok: true, title: item.desc || item.title, author: item.nickname });
            } catch (err) {
              failed++; downloadFailed++;
              recentUpdate(sEntry, { status: 'fail', progress: 0, phase: '', reason: err.message });
              recentSave();
              push({ target: t.raw, ok: false, reason: err.message });
            }
          }
          finishTarget();
          await sleep(jitter(pace.itemMin, pace.itemSpan));
          continue;
        }

        // UP主目标由下方并发池统一处理
      }
      summary.authors.total = authorTargets.length;
      if (authorTargets.length && !stopped()) await runAuthorPool(authorTargets);
      const note = `下载 ${downloaded} 条 · 跳过 ${skipped} 条 · 下载失败 ${downloadFailed} 条`;
      const stoppedNow = stopped();
      taskFinish(task, stoppedNow ? 'cancelled' : (downloadFailed && !downloaded ? 'error' : 'done'), note);
      if (downloaded) broadcast('library:reloaded', { at: Date.now(), reason: 'collect' });
      const doneSummary = finalizeSummary('');
      return { ok: true, downloaded, skipped, failed, downloadFailed, report, summary: doneSummary, qualityNotice };
    } catch (err) {
      taskFinish(task, 'error', err.message);
      const doneSummary = finalizeSummary(err.message);
      return { ok: false, error: err.message, downloaded, skipped, failed, downloadFailed, report, summary: doneSummary, qualityNotice };
    } finally {
      // 收尾兜底：异常/手动停止时把仍停在下载中/待下载/暂停等待的行改成可重试失败，别永久转圈或卡在“待下载”
      try {
        let fixedRow = false;
        for (const r of collectRecent) {
          if (!r) continue;
          if (r.status === 'downloading' || r.status === 'pending') {
            r.status = 'fail'; r.progress = 0; r.phase = ''; r.reason = '下载已中断（可重试）';
            fixedRow = true;
          } else if (r.status === 'wait') {
            r.status = 'fail'; r.progress = 0; r.phase = ''; r.reason = '已手动停止（可在下载列表点重试继续）';
            fixedRow = true;
          }
        }
        if (fixedRow) recentDirty = true;
      } catch { }
      recentSave();
      if (collectBlocker) { try { powerSaveBlocker.stop(collectBlocker); } catch { } }
      collectState.running = false;
      collectState.stop = false;
      if (dy.setPacing) dy.setPacing(260);
    }
  }

  rpc('dy:collect', async (_e, opt = {}) => {
    const lines = Array.isArray(opt.links) ? opt.links : String(opt.text || '').split(/\r?\n/);
    const targets = lines.map(parseTarget).filter(Boolean);
    if (!targets.length) return { ok: false, error: '没识别到链接或 ID' };
    return runCollect(targets, opt);
  });

  // 交互式探流：支持 BV / av / b23.tv / 视频链接；固定按最高档取全量流，不受设置里低画质限制
  rpc('dy:inspectStream', async (_e, raw) => {
    let t = parseTarget(String(raw || '').trim());
    if (t && t.type === 'short') { const real = await resolveShort(t.url); t = real ? parseTarget(real) : null; }
    const inputId = t && t.type === 'video' ? String(t.awemeId || '') : '';
    if (!inputId) return { ok: false, error: '请输入B站视频链接、b23短链、BV号或av号' };
    const d = await dy.detail(inputId).catch(() => null);
    if (!d || !d.cid) return { ok: false, error: '拿不到视频详情' };
    const dash = await dy.playUrl(d.awemeId, d.cid, 127, { apiMode: collectSettings().apiMode, extra: collectSettings().playExtra }).catch((e) => ({ err: e.message }));
    if (!dash || dash.err || !Array.isArray(dash.videos)) return { ok: false, error: (dash && dash.err) || '取流失败（可能需要登录）' };
    const key = (x) => (x.id || 0) + '|' + (x.codecs || '') + '|' + (x.bandwidth || 0);
    return {
      ok: true, bvid: d.awemeId, inputId, title: d.desc || d.title || '', pages: (d.pages || []).map((p) => ({ page: p.page, part: p.part || '', duration: p.duration || 0 })),
      videos: dash.videos.map((x) => ({ key: key(x), id: x.id || 0, height: x.height || 0, width: x.width || 0, codecs: x.codecs || '', bandwidth: x.bandwidth || 0 })),
      audios: (dash.audios || []).map((x) => ({ key: key(x), id: x.id || 0, codecs: x.codecs || '', bandwidth: x.bandwidth || 0 })),
      currentQuality: dash.quality || 0, acceptQuality: dash.acceptQuality || [], acceptDescription: dash.acceptDescription || [],
    };
  });
  // UP主列表多选批量采集：一次把选中的UP主全部视频采下来
  rpc('dy:collectAuthors', async (_e, opt = {}) => {
    const ids = Array.isArray(opt.authorIds) ? opt.authorIds.filter(Boolean).slice(0, 500) : [];
    if (!ids.length) return { ok: false, error: '没有选中UP主' };
    const rows = ids
      .map((id) => lib.db.prepare('SELECT id,name,sec_uid,dir_rel,blocked,hidden,collect_removed,collect_dismissed FROM author WHERE id=?').get(id))
      .filter((r) => r && !r.blocked && !r.hidden && !r.collect_removed && !r.collect_dismissed);
    const noSec = rows.filter((r) => !r.sec_uid).map((r) => r.name);
    const targets = rows.filter((r) => r.sec_uid).map((r) => ({
      type: 'author', id: r.id, secUid: r.sec_uid, name: r.name, dirHint: r.dir_rel || '', raw: r.name,
    }));
    if (!targets.length) return { ok: false, error: '选中的UP主都缺 MID，先在UP主页同步一次 UP 主资料' };
    // 默认增量追新；手动全量补漏时显式传 fullScan/forceAll。去重仍由视频 ID、数据库和磁盘文件名保证。
    const fullScan = opt.fullScan === true || opt.forceAll === true;
    const r = await runCollect(targets, { ...opt, fullScan, incremental: !fullScan, forceAll: fullScan });
    return { ...r, missingSecUid: noSec };
  });

  rpc('dy:collectStop', () => {
    collectState.stop = true; collectState.paused = false;
    if (retryState.running) { retryState.stop = true; retryState.paused = false; }
    return true;
  });
  rpc('dy:collectPause', (_e, on) => {
    if (collectState.running) {
      collectState.paused = on !== false;
      return { ok: true, paused: collectState.paused, retrying: false };
    }
    if (retryState.running) {
      retryState.paused = on !== false;
      return { ok: true, paused: retryState.paused, retrying: true };
    }
    return { ok: false, paused: false };
  });
  rpc('authors:ids', (_e, opt) => lib.authorIds(opt || {}));

  // ---------- 归档整理 ----------
  rpc('work:archive', async (_e, ids) => {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) return { ok: false, error: '没有选中视频' };
    archiveStop = false;
    const task = taskStart('archive', `归档 ${list.length} 条视频`, { total: list.length });
    try {
      const r = await lib.archiveWorks(list,
        (p) => taskUpdate(task, { percent: (p.done / Math.max(1, p.total)) * 100, note: p.current || '' }),
        () => archiveStop);
      taskFinish(task, archiveStop ? 'cancelled' : 'done', `移动 ${r.moved} 条，跳过 ${r.skipped.length} 条${archiveStop ? '（已取消）' : ''}`);
      if (r.moved) broadcast('library:reloaded', { at: Date.now(), reason: 'archive' });
      return { ...r, cancelled: archiveStop };
    } catch (e) {
      taskFinish(task, 'error', e.message);
      return { ok: false, error: e.message };
    }
  });

  // ---------- 素材根文件监听：改完几秒就增量 ----------
  function armWatcher() {
    if (watcher) { try { watcher.close(); } catch { } watcher = null; }
    if (lib.meta('watch_files') !== '1' || !lib.sourceRoot || !fs.existsSync(lib.sourceRoot)) return;
    try {
      watcher = fs.watch(lib.sourceRoot, { recursive: true }, (_event, filename) => {
        // 缓存/索引文件不是新素材，频繁写入会把扫描一直顶起来
        const name = String(filename || '');
        if (/(^|[\\/])(thumbs|avatars|cache|\.idy)(?:[\\/]|$)/i.test(name)) return;
        clearTimeout(watchTimer);
        // 8 秒 debounce + 90 秒冷却：一批文件写入只触发一次，且不会连续扫描
        watchTimer = setTimeout(() => {
          const now = Date.now();
          if (scanning || !lib.sourceRoot) return;
          if (now - watchLastRun < 90 * 1000) return;
          watchLastRun = now;
          startScan(win && !win.isDestroyed() ? win.webContents : null, 'incremental');
        }, 8000);
      });
      watcher.on('error', () => { try { watcher.close(); } catch { } watcher = null; });
    } catch (e) { logError('watch', e); }
  }
  // 注意：watch:get / watch:set 已经被「播放进度」占用，这里必须换名字，
  // 否则重复注册会在 whenReady 里直接抛错，窗口都建不出来（表现为启动无反应）
  rpc('files:watchGet', () => ({
    on: lib.meta('watch_files') === '1',
    supported: process.platform === 'win32' || process.platform === 'darwin'
  }));
  rpc('files:watchSet', (_e, on) => {
    lib.meta('watch_files', on ? '1' : '0');
    armWatcher();
    return !!on;
  });
  rpc('settings:autoDownload', (_e, next) => {
    if (next === undefined) return { on: !!config.get('autoDownload', false) };
    config.set('autoDownload', !!next);
    return { on: !!next };
  });

  // ---------- 数据目录迁移 ----------
  rpc('datadir:migrate', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(win, { title: '选择新的数据目录（数据库 / 缓存 / 备份都会迁过去）', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const target = path.join(r.filePaths[0], 'bilidown-data');
    if (path.resolve(target) === path.resolve(DATA_DIR)) return { ok: false, error: '新目录和当前目录是同一个' };
    const task = taskStart('migrate', '迁移数据目录', { cancelable: false });
    try {
      // 先数一遍文件，迁移过程才有真实进度
      let total = 0, done = 0;
      const count = (dir) => {
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (e.isDirectory()) count(path.join(dir, e.name));
          else total++;
        }
      };
      count(DATA_DIR);
      await new Promise((res) => setImmediate(res));
      const copy = async (src, dst) => {
        await require('node:fs/promises').mkdir(dst, { recursive: true });
        let ents = [];
        try { ents = await require('node:fs/promises').readdir(src, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const s = path.join(src, e.name), d = path.join(dst, e.name);
          if (e.isDirectory()) await copy(s, d);
          else {
            await require('node:fs/promises').copyFile(s, d);
            done++;
            if (done % 50 === 0) taskUpdate(task, { percent: total ? (done / total) * 100 : 0, note: `${done}/${total}` });
          }
        }
      };
      lib.close();
      await copy(DATA_DIR, target);
      fs.writeFileSync(LOCATION_FILE, JSON.stringify({ dataDir: target, at: Date.now() }, null, 2), 'utf8');
      taskFinish(task, 'done', '即将重启');
      broadcast('library:reloaded', { at: Date.now(), reason: 'datadir' });
      setTimeout(() => relaunchApp(), 600);
      return { ok: true, target, files: total };
    } catch (e) {
      taskFinish(task, 'error', e.message);
      return { ok: false, error: e.message };
    }
  });

  // ---------- 定时自动重扫 ----------
  rpc('autoscan:get', () => ({ on: lib.meta('autoscan') === '1', at: Number(lib.meta('autoscan_at') || 0) }));
  rpc('autoscan:set', (_e, on) => { lib.meta('autoscan', on ? '1' : '0'); armAutoScan(); return !!on; });
  ipcMain.on('mini:close', () => { if (miniWin) miniWin.close(); });
  ipcMain.on('mini:expand', (_e, id) => {
    if (miniWin) miniWin.close();
    if (win) { showMainWindow(); win.webContents.send('mini:expand', id); }
  });
  ipcMain.on('win:min', () => {
    if (!win) return;
    let toTray = false;
    try { toTray = config ? config.get('trayOnMin', false) === true : false; } catch { toTray = false; }
    if (toTray) hideMainToTray(); else win.minimize();
  });
  ipcMain.on('win:max', () => { if (win) win.isMaximized() ? win.unmaximize() : win.maximize(); });
  ipcMain.on('win:close', () => win && win.close());
  rpc('tray:get', () => ({
    onClose: config.get('trayOnClose', true) !== false,
    onMin: config.get('trayOnMin', false) === true,
    available: !!tray
  }));
  rpc('tray:set', (_e, patch = {}) => {
    if (patch.onClose !== undefined) config.set('trayOnClose', !!patch.onClose);
    if (patch.onMin !== undefined) config.set('trayOnMin', !!patch.onMin);
    return { onClose: config.get('trayOnClose', true) !== false, onMin: config.get('trayOnMin', false) === true, available: !!tray };
  });
  rpc('tray:hide', () => { hideMainToTray(); return true; });
  rpc('tray:show', () => { showMainWindow(); return true; });
  rpc('win:pos', () => (win && !win.isDestroyed() ? win.getPosition() : [0, 0]));
  ipcMain.on('win:move', (_e, x, y) => {
    if (!win || win.isDestroyed()) return;
    if (win.isMaximized()) win.unmaximize();
    win.setPosition(Math.round(x), Math.round(y));
  });

  createTray();
  createWindow();
  armAutoScan();
  armAutoBackup();
  armWatcher();
  setupDevReload();
  // 后台下载保活：窗口被遮挡/息屏/睡眠唤醒后，若传输连接长时间零字节就主动踢掉重连
  const kickIfIdle = (reason, threshold = 15000, force = false) => {
    try {
      if (!collectState.running || collectState.paused || collectState.stop) return;
      if (!force && Date.now() - (dy.lastKickAt || 0) < 20000) return;
      const idle = dy.lastNetAt ? (Date.now() - dy.lastNetAt) : Infinity;
      if (!force && idle < threshold) return;
      if ((dy.riskLeft && dy.riskLeft()) > 0) return;
      const active = (dy.activeReqs && dy.activeReqs.size) || 0;
      if (!active) return;
      const n = dy.kickActive(reason);
      if (n) logActivity('net', `${reason} idle=${Number.isFinite(idle) ? Math.round(idle / 1000) + 's' : 'n/a'} kicked=${n}`);
    } catch { }
  };
  // 后台/息屏/被遮挡时，连接可能没断但被压成涓流（几 KB/s）：连续两个 15 秒采样都低于 160KB/s 就主动换连接
  let slowKickStreak = 0;
  const kickIfSlow = () => {
    try {
      if (!collectState.running || collectState.paused || collectState.stop) return;
      if (Date.now() - (dy.lastKickAt || 0) < 20000) return;
      if ((dy.riskLeft && dy.riskLeft()) > 0) return;
      let lim = 0; try { lim = Number(collectSettings().speedLimitKB) || 0; } catch { }
      if (lim > 0) return; // 用户主动限速时不干预
      const active = (dy.activeReqs && dy.activeReqs.size) || 0;
      if (!active) { slowKickStreak = 0; return; }
      if (!dy.lastNetAt || Date.now() - dy.lastNetAt > 8000) return; // 零字节交给 kickIfIdle
      const rate = typeof dy.netRate === 'function' ? dy.netRate(10000) : 0;
      if (rate < 160 * 1024) slowKickStreak++; else slowKickStreak = 0;
      if (slowKickStreak >= 2) {
        slowKickStreak = 0;
        const n = dy.kickActive('slow');
        if (n) logActivity('net', `slow rate=${Math.round(rate / 1024)}KB/s kicked=${n}`);
      }
    } catch { }
  };
  setInterval(() => { kickIfIdle('watchdog', 30000); kickIfSlow(); }, 15000);
  try {
    powerMonitor.on('suspend', () => logActivity('power', 'suspend'));
    powerMonitor.on('resume', () => { logActivity('power', 'resume'); slowKickStreak = 0; setTimeout(() => kickIfIdle('resume', 0, true), 1200); });
    powerMonitor.on('unlock-screen', () => { logActivity('power', 'unlock'); slowKickStreak = 0; setTimeout(() => kickIfIdle('unlock', 0, true), 800); });
  } catch { }
  if (win && !win.isDestroyed()) {
    win.on('restore', () => setTimeout(() => kickIfIdle('restore', 5000), 600));
    win.on('show', () => setTimeout(() => kickIfIdle('show', 5000), 600));
  }
  app.on('browser-window-focus', () => setTimeout(() => kickIfIdle('focus', 8000), 800));
  // 启动后回填旧扫描记录缺失的时长/分辨率，列表卡片才能显示时长并支持筛选
  let backfillMetaRunning = false;
  const startBackfillMeta = () => {
    if (backfillMetaRunning) return;
    if (scanning) { setTimeout(startBackfillMeta, 4000); return; }
    backfillMetaRunning = true;
    lib.backfillWorkMeta()
      .then((r) => { if (r && r.updated) logActivity('workmeta', `done ${r.done}/${r.total} updated=${r.updated}`); })
      .catch((e) => logError('backfillWorkMeta', e))
      .finally(() => { backfillMetaRunning = false; });
  };
  setTimeout(startBackfillMeta, 7000);
  // 启动后静默校验 mpv 等运行组件；缺失/损坏时走国内镜像修复，不阻塞窗口。
  setTimeout(() => {
    components.checkAll({ autoFix: true }).catch((e) => logError('componentCheck', e));
  }, 2500);

  const st = lib.stats();
  if (!st.rootExists) {
    // 首次启动或素材盘未挂载：不自作主张扫描，等用户在设置页选择目录
  } else if (!st.works || !st.lastScan) {
    setTimeout(() => startScan(win.webContents, 'full'), 300);
  } else {
    setTimeout(() => {
      lib.backfillAuthors()
        .then(() => {
          try { lib.backfillAuthorInfoFiles(); } catch (e) { logError('backfillAuthorInfoFiles', e); }
          try { lib.backfillAuthorAvatarFiles(); } catch (e) { logError('backfillAuthorAvatarFiles', e); }
        })
        .catch((e) => logError('backfillAuthors', e));
    }, 800);
    // 启动后轻量增量扫描一次：其他实例/手动拷入/漏写库的视频能自动补进数据库和搜索索引
    setTimeout(() => {
      if (!scanning && win && !win.isDestroyed()) startScan(win.webContents, 'incremental').catch((e) => logError('startupScan', e));
    }, 4000);
    setTimeout(() => {
      const last = Date.parse(lib.meta('last_reconcile') || '');
      if (!Number.isFinite(last) || Date.now() - last > 6 * 3600 * 1000) {
        runReconcile({ auto: true }).catch((e) => logError('reconcile', e));
      }
    }, 6000);
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch((e) => {
  // 启动阶段任何异常都必须让人看见：之前这里静默失败，表现就是「双击没反应」
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { }
  try { fs.appendFileSync(path.join(DATA_DIR, 'error.log'), `[${new Date().toISOString()}] [boot] ${e && e.stack || e}\n`); } catch { }
  logError('boot', e);
  try {
    const { dialog } = require('electron');
    dialog.showErrorBox('bilidown 启动失败', `${(e && e.message) || e}\n\n详细堆栈：${path.join(DATA_DIR, 'error.log')}`);
  } catch { }
  app.exit(1);
});

app.on('window-all-closed', () => {
  dy.destroy();
  if (lib) lib.close();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  isQuitting = true;
  dy.destroy();
  // mpv 的清理不能只挂在窗口 closed 上：异常退出/强制结束时，
  // mpv.exe 进程和两个透明窗口会留在桌面上（浮层窗口会一直吞鼠标）。
  if (mpv) { try { mpv.destroy(); } catch { } mpv = null; }
});
app.on('will-quit', () => {
  try { if (tray) { tray.destroy(); tray = null; } } catch { }
});
