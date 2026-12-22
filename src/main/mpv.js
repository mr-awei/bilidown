'use strict';

// libmpv 播放引擎
// ---------------------------------------------------------------
// Chromium 自带的 <video> 只能解 H.264/VP9/AV1 的一部分封装，HEVC、MKV、DTS 这些
// B站下载下来很常见的素材要么放不了、要么没声音。这里把解码交给 mpv：
//   · 画面：mpv 用 --wid 嵌进一块独立的 BrowserWindow，硬件解码直出，不过 CPU
//   · 控制：--input-ipc-server 走命名管道 JSON，等价于原来 <video> 那套属性/事件
//   · 兜底：找不到 mpv.exe 或启动失败时 available=false，渲染层原样用 <video>
//
// 这个文件不依赖 Electron 也能跑（surface 相关的方法才 require electron），
// 所以 tools/mpv-check.js 可以直接用 Node 验证整条控制链路。

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 需要镜像到渲染层的属性：名字对应 <video> 的字段
const PROPS = [
  'time-pos', 'duration', 'pause', 'eof-reached',
  'video-params/w', 'video-params/h',
  'core-idle', 'seeking', 'paused-for-cache',
  'speed', 'volume', 'mute', 'idle-active',
];

const START_TIMEOUT = 6000;
const PIPE_CONNECT_RETRY = 40;

function mpvCandidates() {
  const out = [];
  if (process.env.BILIDOWN_MPV) out.push(process.env.BILIDOWN_MPV);
  // 自动修复下载到可写数据目录的版本优先，避免安装目录损坏/无写权限。
  if (process.env.BILIDOWN_COMPONENT_DIR) out.push(path.join(process.env.BILIDOWN_COMPONENT_DIR, 'mpv', 'mpv.exe'));
  // 开发态：<repo>/vendor/mpv/mpv.exe；打包态：resources/mpv/mpv.exe
  out.push(path.join(__dirname, '..', '..', 'vendor', 'mpv', 'mpv.exe'));
  if (process.resourcesPath) out.push(path.join(process.resourcesPath, 'mpv', 'mpv.exe'));
  out.push('mpv');
  return out;
}

function locateMpv() {
  for (const p of mpvCandidates()) {
    if (p === 'mpv') continue;
    try { if (fs.existsSync(p)) return p; } catch { }
  }
  // 最后交给 PATH
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'mpv.exe');
    try { if (fs.existsSync(p)) return p; } catch { }
  }
  return '';
}

function hwndOf(win) {
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || !buf.length) return '';
    const v = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    return v.toString();
  } catch {
    return '';
  }
}

class MpvEngine extends EventEmitter {
  /**
   * @param {object} opt
   * @param {(id: string) => string} opt.resolveFile 视频 id -> 本地绝对路径
   * @param {() => any} opt.getWindow 取主窗口（创建 surface 用）
   * @param {string} opt.surfaceHtml surface 页面路径
   */
  constructor(opt = {}) {
    super();
    this.opt = opt;
    this.bin = '';
    this.child = null;
    this.sock = null;
    this.surface = null;
    this.ovRect = null;      // 浮层窗口该在的位置（停到屏外时也要记住）
    this.ovParked = true;    // 浮层是否停在屏外（用停屏外代替 hide/show）
    this.wantShown = false;  // 渲染层要求显示画面
    this.hostMinimized = false; // 主窗口最小化时画面要跟着收起来
    this.pipe = '';
    this.buf = '';
    this.seq = 0;
    this.replies = new Map();
    this.props = Object.create(null);
    this.started = false;
    this.startError = '';
    this.state = {
      ready: false, loaded: false, playing: false, paused: true, ended: false,
      timePos: 0, duration: 0, videoW: 0, videoH: 0, seeking: false, buffering: false,
      speed: 1, volume: 0.3, muted: false, error: '',
    };
    this._emitTimer = 0;
    this._lastEmit = 0;
    this._currentId = '';
    this._currentFile = '';
    this._pendingSeek = -1;
    this._pendingAudio = '';
    this._pendingSub = '';
    this._loadSeq = 0;
  }

  get available() {
    return !!locateMpv();
  }

  get info() {
    return { available: this.available, bin: this.bin || locateMpv(), error: this.startError, version: this.version || '' };
  }

  // ---------------- 进程与 IPC ----------------

  async start() {
    if (this.started) return true;
    this.bin = locateMpv();
    if (!this.bin) { this.startError = '找不到 mpv.exe'; return false; }

    // 画面窗口必须存在，mpv 才有地方画（--wid 指向它，而不是主窗口）
    const surface = this.opt.headless ? null : this.ensureSurface();
    const wid = surface ? hwndOf(surface) : '';
    this.pipe = `\\\\.\\pipe\\idy-mpv-${process.pid}-${Date.now().toString(36)}`;

    // mpv 的子窗口会吞掉鼠标事件，HTML 层收不到点击/滚轮。
    // 用它自己的 input.conf 把鼠标事件通过 IPC 转发回来。
    this.inputConf = path.join(os.tmpdir(), `idy-mpv-input-${process.pid}.conf`);
    try {
      fs.writeFileSync(this.inputConf, [
        'MBTN_LEFT script-message idy-input click',
        'MBTN_RIGHT script-message idy-input contextmenu',
        'WHEEL_UP script-message idy-input wheelup',
        'WHEEL_DOWN script-message idy-input wheeldown',
      ].join('\n') + '\n');
    } catch { this.inputConf = ''; }

    const args = [
      '--no-config',
      '--no-terminal',
      '--idle=yes',
      '--force-window=yes',
      '--keep-open=no',
      '--keepaspect-window=yes',
      '--background-color=#000000',
      // 解码：硬解优先（d3d11va 零拷贝），失败自动回落
      '--hwdec=auto-safe',
      // 渲染内核：gpu-next（libplacebo）画质/色彩管理/HDR 映射最好，走 D3D11 直出 + flip 低延迟
      '--vo=gpu-next',
      '--gpu-api=d3d11',
      '--gpu-context=d3d11',
      '--d3d11-flip=yes',
      // 画质全开：4K 源缩小到窗口时默认降采样是 hermite（偏软），改用 ewa_lanczossharp + 抗振铃；
      // 色度平面同样用高质量采样，去色带，保证观感接近/超过 B 站网页播放器。
      '--profile=high-quality',
      '--dscale=ewa_lanczossharp',
      '--dscale-antiring=0.6',
      '--cscale=ewa_lanczossharp',
      '--cscale-antiring=0.6',
      '--deband=yes',
      // HDR 显示器直通 HDR 元数据；SDR 显示器下无副作用
      '--target-colorspace-hint=auto',
      '--hdr-compute-peak=yes',
      // 帧同步到显示器刷新率，避免 24/30fps 在 60Hz 屏上抖动显得“糊”
      '--video-sync=display-resample',
      '--cache=yes',
      '--demuxer-max-bytes=512MiB',
      '--demuxer-readahead-secs=60',
      // 键盘/鼠标全归渲染层，mpv 只当解码器
      '--osc=no',
      '--osd-level=0',
      '--input-default-bindings=no',
      '--input-vo-keyboard=no',
      '--no-window-dragging',
      '--title=bilidown 播放器',
      '--audio-client-name=bilidown',
      // 音质全开：WASAPI 独占模式（绕过 Windows 混音器重采样，原生采样率 bit-perfect 输出）；
      // 设备被其他程序独占占用时 mpv 会自动回退到备用音频输出
      '--audio-exclusive=yes',
      '--audio-channels=auto-safe',
      '--audio-pitch-correction=yes',
      '--volume-max=100',
      // 在线直链也走 mpv，带 referer 才能稳定取流。
      '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
      '--http-header-fields=Referer: https://www.bilibili.com/',
      `--input-ipc-server=${this.pipe}`,
      // 播放时不要把声音/画面之外的东西画到父窗口外面
      '--no-border',
      // 不传 --focus-on-open / --no-focus-on-open：这个选项在某些构建上会让 mpv 直接退出，
      // 焦点由 surface 窗口的 focusable:false 保证。
    ];
    // --no-terminal 会把报错也吞掉，排查问题时用 BILIDOWN_MPV_DEBUG=1 落日志
    if (process.env.BILIDOWN_MPV_DEBUG) {
      try {
        const logFile = path.join(os.tmpdir(), `idy-mpv-${process.pid}.log`);
        args.push(`--log-file=${logFile}`);
        this.logFile = logFile;
      } catch { }
    }
    if (this.inputConf) args.push(`--input-conf=${this.inputConf}`);
    if (this.opt.headless) args.push('--vo=null', '--ao=null', '--force-window=no');
    if (wid) args.push(`--wid=${wid}`);
    if (Array.isArray(this.opt.extraArgs)) args.push(...this.opt.extraArgs);

    if (process.env.BILIDOWN_MPV_DEBUG) this.emit('log', this.bin + ' ' + args.join(' '));
    try {
      this.child = spawn(this.bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      this.startError = '启动 mpv 失败：' + e.message;
      return false;
    }

    let stderrTail = '';
    this.child.stderr.on('data', (d) => {
      const s = String(d);
      stderrTail = (stderrTail + s).slice(-800);
      if (/error|failed|not found/i.test(s)) this.emit('log', s.trim());
    });
    this.child.on('error', (e) => {
      this.startError = 'mpv 进程异常：' + e.message;
      this.emit('state', this.snapshot());
    });
    this.child.on('exit', (code) => {
      this.started = false;
      this.child = null;
      this.closeSocket();
      this.state.ready = false;
      this.state.playing = false;
      this.emit('state', this.snapshot());
      if (code && code !== 0) {
        this.startError = `mpv 退出（code ${code}）：${stderrTail.slice(-200)}`;
        this.emit('fatal', this.startError);
      }
    });

    const ok = await this.connectPipe();
    if (!ok) {
      this.startError = 'mpv IPC 连接失败' + (stderrTail ? '：' + stderrTail.slice(-200) : '');
      this.kill();
      return false;
    }
    this.started = true;
    this.state.ready = true;
    // mpv 启动前渲染层可能已经设置过静音/音量（set_property 在未启动时不会生效），启动后立刻补一次
    await this.command('set_property', 'volume', Math.round(Math.min(1, Math.max(0, Number(this.state.volume) || 0)) * 100));
    await this.command('set_property', 'mute', !!this.state.muted);
    for (let i = 0; i < PROPS.length; i++) await this.command('observe_property', i + 1, PROPS[i]);
    this.emit('state', this.snapshot());
    return true;
  }

  connectPipe() {
    return new Promise((resolve) => {
      let tries = 0;
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(ok);
      };
      const guard = setTimeout(() => done(false), START_TIMEOUT);
      const attempt = () => {
        const sock = net.connect(this.pipe);
        const onErr = () => {
          sock.destroy();
          if (++tries > PIPE_CONNECT_RETRY) return done(false);
          setTimeout(attempt, 120);
        };
        sock.once('error', onErr);
        sock.once('connect', () => {
          sock.removeListener('error', onErr);
          this.attach(sock);
          done(true);
        });
      };
      attempt();
    });
  }

  attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => this.onData(chunk));
    sock.on('error', () => { });
    sock.on('close', () => {
      if (this.sock === sock) this.sock = null;
    });
  }

  closeSocket() {
    try { if (this.sock) this.sock.destroy(); } catch { }
    this.sock = null;
    this.replies.clear();
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.request_id !== undefined && this.replies.has(msg.request_id)) {
        const fn = this.replies.get(msg.request_id);
        this.replies.delete(msg.request_id);
        fn(msg);
        continue;
      }
      if (msg.event) this.onEvent(msg);
    }
  }

  onEvent(msg) {
    switch (msg.event) {
      case 'property-change':
        this.onProp(msg.name, msg.data);
        break;
      case 'file-loaded':
        this.state.loaded = true;
        this.state.ended = false;
        this.state.error = '';
        this.push(true);
        this.emit('loaded');
        if (this._pendingSeek >= 0) {
          const ms = this._pendingSeek;
          this._pendingSeek = -1;
          this.seek(ms);
        }
        // 外置音轨/弹幕/本地同名字幕必须在 file-loaded 之后挂，loadfile 才清不掉
        this._afterFileLoaded().catch(() => { });
        break;
      case 'end-file':
        // reason: eof / stop / quit / error / redirect
        if (msg.reason === 'eof') {
          this.state.ended = true;
          this.state.playing = false;
          this.state.paused = true;
          this.push(true);
        } else if (msg.reason === 'error') {
          this.state.error = '解码失败' + (msg.file_error ? '：' + msg.file_error : '');
          this.push(true);
        }
        break;
      case 'start-file':
        this.state.loaded = false;
        this.state.ended = false;
        this.state.timePos = 0;
        this.state.duration = 0;
        this.state.error = '';
        this.push(true);
        break;
      // input.conf 里的 script-message 会以 client-message 推给 IPC 客户端
      case 'client-message': {
        const a = msg.args || [];
        if (a[0] !== 'idy-input' || !a[1]) break;
        // mouse-pos 是 mpv 窗口内坐标，渲染层按画面矩形换算成页面坐标
        this.command('get_property', 'mouse-pos').then((r) => {
          const p = r && r.ok && Array.isArray(r.data) ? r.data : null;
          this.emit('input', {
            type: a[1],
            x: p && Number.isFinite(p[0]) ? Math.round(p[0]) : 0,
            y: p && Number.isFinite(p[1]) ? Math.round(p[1]) : 0,
          });
        });
        break;
      }
      default:
        break;
    }
  }

  onProp(name, value) {
    const s = this.state;
    switch (name) {
      case 'time-pos':
        s.timePos = typeof value === 'number' ? value : 0;
        this.push(false);
        return;
      case 'duration':
        s.duration = typeof value === 'number' ? value : 0;
        break;
      case 'pause':
        s.paused = value !== false;
        s.playing = !s.paused && !s.ended;
        break;
      case 'eof-reached':
        s.ended = value === true;
        break;
      case 'video-params/w':
        s.videoW = typeof value === 'number' ? value : 0;
        break;
      case 'video-params/h':
        s.videoH = typeof value === 'number' ? value : 0;
        break;
      case 'seeking':
        s.seeking = value === true;
        break;
      case 'paused-for-cache':
        s.buffering = value === true;
        break;
      case 'speed':
        s.speed = typeof value === 'number' ? value : 1;
        break;
      case 'volume':
        s.volume = typeof value === 'number' ? Math.min(1, Math.max(0, value / 100)) : 0;
        break;
      case 'mute':
        s.muted = value === true;
        break;
      case 'idle-active':
        if (value === true) { s.loaded = false; s.playing = false; }
        break;
      default:
        return;
    }
    this.push(true);
  }

  // time-pos 每秒会来几十次，节流：
  //   · 位置变化最多 120ms 推一次（对应 <video> 的 timeupdate 频率）
  //   · 其余状态立刻推
  push(force) {
    const now = Date.now();
    if (!force && now - this._lastEmit < 120) {
      if (this._emitTimer) return;
      this._emitTimer = setTimeout(() => { this._emitTimer = 0; this.emit('state', this.snapshot()); this._lastEmit = Date.now(); }, 120);
      return;
    }
    if (this._emitTimer) { clearTimeout(this._emitTimer); this._emitTimer = 0; }
    this._lastEmit = now;
    this.emit('state', this.snapshot());
  }

  snapshot() {
    const s = this.state;
    return { ...s, id: this._currentId, available: this.started };
  }

  command(...args) {
    return new Promise((resolve) => {
      if (!this.sock) return resolve({ ok: false, error: 'no-ipc' });
      const id = ++this.seq;
      // mpv 用 error:"success" 表示成功，这里统一成 { ok, data, error }
      this.replies.set(id, (msg) => {
        if (msg.error === 'success') resolve({ ok: true, data: msg.data });
        else resolve({ ok: false, error: msg.error || 'unknown' });
      });
      const payload = JSON.stringify({ command: args, request_id: id }) + '\n';
      try { this.sock.write(payload); } catch { this.replies.delete(id); resolve({ ok: false, error: 'write-failed' }); }
      // 首次启动/切换画质时 gpu-next 编译着色器会阻塞 mpv 主循环数秒，4s 会误判超时
      setTimeout(() => {
        if (this.replies.has(id)) { this.replies.delete(id); resolve({ ok: false, error: 'timeout' }); }
      }, 20000);
    });
  }

  // ---------------- 播放控制 ----------------

  /** @param {string} id 视频 id */
  async load(id, startMs = 0) {
    const file = this.opt.resolveFile ? this.opt.resolveFile(id) : '';
    if (!file) return { error: '找不到本地文件' };
    if (!fs.existsSync(file)) return { error: '文件不存在：' + path.basename(file) };
    this._pendingAudio = '';
    this._pendingSub = '';
    return this._loadFile(file, String(id), startMs);
  }

  /** B站点赞/收藏里没有落盘的视频：直接把在线地址交给 mpv，避免浏览器自带播放器卡顿 */
  async loadUrl(url, startMs = 0, subFile = '') {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return { error: '不是有效的在线地址' };
    this._pendingAudio = '';
    this._pendingSub = String(subFile || '');
    return this._loadFile(u, u, startMs);
  }

  /** 在线 DASH 双流：视频轨先载入，file-loaded 后再挂独立音轨与弹幕 */
  async loadDash(videoUrl, audioUrl, startMs = 0, subFile = '') {
    const v = String(videoUrl || '');
    const a = String(audioUrl || '');
    if (!/^https?:\/\//i.test(v)) return this.loadUrl(v || a, startMs, subFile);
    this._pendingAudio = /^https?:\/\//i.test(a) ? a : '';
    this._pendingSub = String(subFile || '');
    const r = await this._loadFile(v, v, startMs);
    return r;
  }

  async _loadFile(file, id, startMs) {
    if (!this.started && !(await this.start())) return { error: this.startError || 'mpv 不可用' };
    this._loadSeq++;
    this._currentId = id;
    this._currentFile = file;
    this.state.loaded = false;
    this.state.ended = false;
    this.state.timePos = startMs / 1000;
    this.state.duration = 0;
    this.state.error = '';
    this.push(true);
    // 等 file-loaded 再跳，否则 seek 会落到 0（mpv 收到 seek 时还没解析完）
    this._pendingSeek = startMs > 0 ? startMs : -1;
    const r = await this.command('loadfile', file, 'replace');
    if (!r.ok) {
      this.state.error = '打开失败：' + r.error;
      this.push(true);
      return { error: r.error };
    }
    return { ok: true, file };
  }

  async _afterFileLoaded() {
    const seq = this._loadSeq;
    const a = this._pendingAudio;
    this._pendingAudio = '';
    if (/^https?:\/\//i.test(a)) {
      for (let i = 0; i < 3; i++) {
        if (seq !== this._loadSeq) return;
        let ar = null;
        try { ar = await this.command('audio-add', a, 'select', '在线音轨'); } catch { }
        if (ar && ar.ok) break;
        await new Promise((res) => setTimeout(res, 650 + i * 650));
      }
    }
    if (seq !== this._loadSeq) return;
    const sub = this._pendingSub;
    this._pendingSub = '';
    if (sub && fs.existsSync(sub) && fs.statSync(sub).size > 0) {
      try { await this.command('sub-add', sub, 'select', 'B站弹幕'); } catch { }
    }
    if (seq === this._loadSeq) await this._loadSidecars();
  }

  /** 在线弹幕晚于视频到达时手动挂载（换集前由 loadfile 清掉） */
  async addSub(file, title = 'B站弹幕') {
    const f = String(file || '');
    if (!f || !fs.existsSync(f) || !fs.statSync(f).size) return { ok: false, error: '弹幕文件不存在' };
    if (!this.started) return { ok: false, error: 'mpv 未启动' };
    return this.command('sub-add', f, 'select', String(title || 'B站弹幕'));
  }

  async setSubVisible(on) {
    // 只开关 B 站弹幕轨，避免把同屏的 CC 字幕一起隐藏（B 站弹幕与字幕互相独立）
    try {
      const list = await this.tracks();
      const dm = list.filter((t) => t.type === 'sub' && /B站弹幕/.test(String(t.title || '')));
      if (dm.length) {
        if (on) {
          await this.command('set_property', 'sub-visibility', 'yes');
          return await this.command('set_property', 'sid', dm[0].id);
        }
        return await this.command('set_property', 'sid', 'no');
      }
    } catch { }
    return this.command('set_property', 'sub-visibility', on ? 'yes' : 'no');
  }

  /** 追加 CC 字幕作为副字幕轨（不抢 B 站弹幕主字幕轨），可与弹幕同时显示 */
  async addSecondarySub(file, title = 'CC字幕') {
    const f = String(file || '');
    if (!f || !fs.existsSync(f) || !fs.statSync(f).size) return { ok: false, error: '字幕文件不存在' };
    if (!this.started) return { ok: false, error: 'mpv 未启动' };
    const t = String(title || 'CC字幕');
    let list = await this.tracks();
    let hit = list.find((x) => x.type === 'sub' && x.external && x.title === t);
    if (!hit) {
      const r = await this.command('sub-add', f, 'auto', t);
      if (!r.ok) return r;
      list = await this.tracks();
      hit = list.filter((x) => x.type === 'sub' && x.external && x.title === t).pop()
        || list.filter((x) => x.type === 'sub' && x.external).pop();
    }
    if (!hit) return { ok: false, error: '未找到字幕轨' };
    const s = await this.command('set_property', 'secondary-sid', hit.id);
    if (!s.ok) return s;
    await this.command('set_property', 'sub-visibility', 'yes');
    return { ok: true, id: hit.id };
  }

  clearSecondarySub() {
    return this.command('set_property', 'secondary-sid', 'no');
  }

  /** 仅换音质：热替换外置音轨，不重载视频画面，不丢当前进度 */
  async swapAudio(url, title = '在线音轨') {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: '音频地址无效' };
    if (!this.started) return { ok: false, error: 'mpv 未启动' };
    try { await this.command('audio-remove'); } catch { }
    let ar = null;
    for (let i = 0; i < 3; i++) {
      ar = await this.command('audio-add', u, 'select', String(title || '在线音轨'));
      if (ar && ar.ok) break;
      await new Promise((res) => setTimeout(res, 450 + i * 550));
    }
    return ar && ar.ok ? { ok: true } : { ok: false, error: (ar && ar.error) || '切换音轨失败' };
  }

  // 自动挂载同目录外置字幕与 ASS 弹幕（字幕同名由 mpv sub-auto 自动加载，弹幕 .danmaku.ass 手动挂载）
  async _loadSidecars() {
    try {
      const file = String(this._currentFile || '');
      if (!file || /^https?:\/\//i.test(file) || !fs.existsSync(file)) return;
      const base = file.replace(/\.[^.\\/]+$/, '');
      const dm = base + '.danmaku.ass';
      if (fs.existsSync(dm) && fs.statSync(dm).size > 0) {
        await this.command('sub-add', dm, 'select', 'B站弹幕');
      }
    } catch { }
  }

  async tracks() {
    const r = await this.command('get_property', 'track-list');
    if (!r.ok || !Array.isArray(r.data)) return [];
    return r.data.map((t) => ({
      id: t.id, type: t.type, title: t.title || t.description || '', lang: t.lang || '',
      codec: t.codec || '', selected: !!t.selected, external: !!t.external, isDefault: !!t.default,
    }));
  }

  setTrack(kind, id) {
    const prop = kind === 'audio' ? 'aid' : kind === 'video' ? 'vid' : 'sid';
    const val = (id === 'no' || id === null || id === undefined || id === '') ? 'no' : Number(id);
    return this.command('set_property', prop, val);
  }

  play() {
    this.command('set_property', 'pause', false);
    this.state.paused = false;
    this.state.playing = true;
    this.push(true);
  }

  pause() {
    this.command('set_property', 'pause', true);
    this.state.paused = true;
    this.state.playing = false;
    this.push(true);
  }

  seek(ms, exact = true) {
    const sec = Math.max(0, ms) / 1000;
    this.state.timePos = sec;
    this.command('seek', sec, exact ? 'absolute+exact' : 'absolute+keyframes');
    this.push(true);
  }

  setSpeed(n) {
    const v = Math.min(16, Math.max(0.01, Number(n) || 1));
    this.state.speed = v;
    this.command('set_property', 'speed', v);
    this.push(true);
  }

  // 精确逐帧（暂停状态下前进/后退一帧）
  async frameStep(dir) {
    this.pause();
    const r = await this.command(dir < 0 ? 'frame-back-step' : 'frame-step');
    setTimeout(() => {
      this.command('get_property', 'time-pos').then((q) => {
        if (q && q.ok && typeof q.data === 'number') {
          this.state.timePos = q.data;
          this.push(true);
        }
      });
    }, 80);
    return r;
  }

  setVolume(v) {
    const n = Math.min(1, Math.max(0, Number(v) || 0));
    this.state.volume = n;
    this.command('set_property', 'volume', Math.round(n * 100));
    this.push(true);
  }

  setMute(on) {
    this.state.muted = !!on;
    this.command('set_property', 'mute', !!on);
    this.push(true);
  }

  stop() {
    this._loadSeq++;
    this._currentId = '';
    this._currentFile = '';
    this._pendingAudio = '';
    this._pendingSub = '';
    this._pendingSeek = -1;
    this.state.loaded = false;
    this.state.playing = false;
    this.state.paused = true;
    this.state.ended = false;
    this.state.timePos = 0;
    this.state.duration = 0;
    this.push(true);
    if (this.started) this.command('stop');
  }

  /** 当前画面存成图片，返回 { path } 或 { error } */
  async screenshot(file) {
    if (!this.started) return { error: 'mpv 未启动' };
    const out = file || path.join(os.tmpdir(), `idy-shot-${Date.now()}.png`);
    try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch { }
    const r = await this.command('screenshot-to-file', out, 'video');
    if (!r.ok) return { error: r.error };
    // screenshot-to-file 是异步落盘的，等一小会儿
    for (let i = 0; i < 20; i++) {
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return { path: out };
      await new Promise((res) => setTimeout(res, 50));
    }
    return { error: '截图未生成' };
  }

  // ---------------- 画面：独立子窗口 ----------------

  // 画面窗口：只放 mpv 的原生画面，尺寸=视频实际显示区域
  ensureSurface() {
    if (this.surface && !this.surface.isDestroyed()) return this.surface;
    const { BrowserWindow } = require('electron');
    const parent = this.opt.getWindow ? this.opt.getWindow() : null;
    if (!parent || parent.isDestroyed()) return null;
    const html = this.opt.surfaceHtml;
    this.surface = new BrowserWindow({
      parent,
      frame: false,
      // 画面必须透明：mpv 的子窗口画在网页内容下面，黑色网页会把它整个盖住。
      // 先放到屏幕外并保持"已显示"，让 mpv 启动时就能拿到一个有效的 HWND。
      transparent: true,
      backgroundColor: '#00000000',
      x: -32000, y: -32000, width: 320, height: 320,
      show: true,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'mpv-surface-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    this.surface.loadFile(html);
    this.surface.on('closed', () => { this.surface = null; });
    return this.surface;
  }

  // 浮层窗口：压在画面之上，自己接收鼠标（mpv 的原生窗口会吞掉鼠标，
  // 所以浮层必须有一块独立的透明窗口才能点得动）
  ensureOverlay() {
    if (this.overlay && !this.overlay.isDestroyed()) return this.overlay;
    const { BrowserWindow } = require('electron');
    const parent = this.opt.getWindow ? this.opt.getWindow() : null;
    if (!parent || parent.isDestroyed()) return null;
    const html = this.opt.overlayHtml || this.opt.surfaceHtml;
    this.overlay = new BrowserWindow({
      parent,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      x: -32000, y: -32000, width: 320, height: 320,
      show: true,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'mpv-surface-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    this.overlay.loadFile(html);
    this.overlay.on('closed', () => { this.overlay = null; });
    return this.overlay;
  }

  setSurfaceRect(rect, clip) {
    const s = this.ensureSurface();
    if (!s || !rect) return;
    this.setRectOf(s, rect, clip);
  }

  // 浮层窗口铺满整个画面区（比视频窗口大），这样浮层既能盖住画面又能接收鼠标
  setOverlayRect(rect, clip) {
    const o = this.ensureOverlay();
    if (!o || !rect) return;
    this.ovRect = rect;
    this.ovClip = clip || null;
    // 隐藏时只记矩形，等 applySurface(true) 再摆出来
    if (!this.wantShown || this.hostMinimized) { this.ovParked = true; return; }
    const wasParked = this.ovParked || !o.__idyRect;
    this.ovParked = false;
    if (wasParked) { o.__idyRect = null; o.__idyShape = ''; }
    // 平时只改几何不改 z-order（moveTop 每帧调会卡）；刚显示/首次定位时才把浮层抬回画面之上
    this.setRectOf(o, rect, clip);
    if (wasParked) this.raiseOverlay();
  }

  setRectOf(win, rect, clip) {
    const w = Math.max(2, Math.round(rect.width));
    const h = Math.max(2, Math.round(rect.height));
    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    // 用自己缓存的上一帧几何，省掉每次 getBounds 的同步跨进程调用
    const cur = win.__idyRect;
    if (!cur || cur.x !== x || cur.y !== y || cur.width !== w || cur.height !== h) {
      win.__idyRect = { x, y, width: w, height: h };
      try { win.setBounds({ x, y, width: w, height: h }); } catch { }
    }
    // 原生画面窗口不会被主窗口的滚动容器裁剪，滚出窗口时会浮到外面；按 #player 可见区域裁窗口形状
    let shape = [{ x: 0, y: 0, width: w, height: h }];
    if (clip) {
      const x0 = Math.max(0, Math.round(clip.x - x));
      const y0 = Math.max(0, Math.round(clip.y - y));
      const x1 = Math.min(w, Math.round(clip.x + clip.width - x));
      const y1 = Math.min(h, Math.round(clip.y + clip.height - y));
      shape = (x1 > x0 && y1 > y0) ? [{ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }] : [{ x: 0, y: 0, width: 1, height: 1 }];
    }
    const key = shape.map((r) => r.x + ',' + r.y + ',' + r.width + ',' + r.height).join(';');
    if (win.__idyShape !== key) {
      win.__idyShape = key;
      try { if (typeof win.setShape === 'function') win.setShape(shape); } catch { }
    }
  }

  setSurfaceVisible(on) {
    this.wantShown = !!on;
    this.applySurface();
  }

  // 主窗口最小化/恢复：原生画面和浮层要跟着收放，
  // 否则最小化后两个透明窗口可能留在桌面上（浮层会一直吞鼠标）。
  setHostMinimized(min) {
    this.hostMinimized = !!min;
    this.applySurface();
  }

  applySurface() {
    const on = this.wantShown && !this.hostMinimized;
    const s = this.ensureSurface();
    if (s) {
      if (on && !s.isVisible()) s.showInactive();
      else if (!on && s.isVisible()) s.hide();
    }
    // 浮层窗口不能用 hide()/show() 来开关！
    // 透明窗口被 hide 之后再 show，Chromium 的渲染子窗口(Chrome_RenderWidgetHostHWND)
    // 会一直停在 hidden 状态：窗口还在、z-order 也对，但既不绘制也收不到鼠标，
    // 表现就是"退出视频再进去，画面上所有点击都没反应"。
    // 所以改成"停到屏外"代替隐藏，渲染子窗口全程保持可见。
    const o = this.overlay;
    if (o && !o.isDestroyed()) {
      if (on) {
        const wasParked = this.ovParked;
        this.ovParked = false;
        if (wasParked) { o.__idyRect = null; o.__idyShape = ''; }
        if (this.ovRect) this.setRectOf(o, this.ovRect, this.ovClip || null);
        try { o.moveTop(); } catch { }
      } else if (!this.ovParked) {
        this.ovParked = true;
        // 直接挪到屏外后缓存作废，恢复显示时 setRectOf 才会真的把位置写回去
        o.__idyRect = null;
        o.__idyShape = '';
        try { o.setBounds({ x: -32000, y: -32000, width: 320, height: 320 }); } catch { }
      }
    }
    // 画面窗口被再次抬起时，浮层窗口必须重新压上去，否则画面会盖住浮层、鼠标也进不去
    if (on) this.raiseOverlay();
  }

  // 把浮层窗口提到最上层（它必须一直在画面窗口之上）
  raiseOverlay() {
    const o = this.overlay;
    if (!o || o.isDestroyed() || !o.isVisible()) return;
    try { o.moveTop(); } catch { }
  }

  // 中间浮层画在浮层窗口里（原生画面之上），由渲染层把 HTML 推过来
  sendOverlay(html) {
    const o = this.ensureOverlay();
    if (!o || o.isDestroyed()) return;
    try { o.webContents.send('surface:overlay', String(html || '')); } catch { }
  }

  // 进度条/时间/播放状态这类高频状态，走轻量消息
  sendState(state) {
    const o = this.overlay;
    if (!o || o.isDestroyed()) return;
    try { o.webContents.send('surface:state', state || {}); } catch { }
  }

  // 进度条悬停预览（位置/时间/缩略图）单独走轻量通道，缩略图不用跟着 250ms 状态反复发
  sendPreview(preview) {
    const o = this.overlay;
    if (!o || o.isDestroyed()) return;
    try { o.webContents.send('surface:preview', preview || {}); } catch { }
  }

  // 右键菜单也要画在浮层窗口这一层，否则会被原生画面盖住
  sendCtx(menu) {
    const o = this.overlay;
    if (!o || o.isDestroyed()) return;
    try { o.webContents.send('surface:ctx', menu || null); } catch { }
  }

  kill() {
    if (this._emitTimer) { clearTimeout(this._emitTimer); this._emitTimer = 0; }
    this.closeSocket();
    try { if (this.child) this.child.kill(); } catch { }
    this.child = null;
    this.started = false;
  }

  destroy() {
    this.kill();
    if (this.inputConf) {
      try { fs.unlinkSync(this.inputConf); } catch { }
      this.inputConf = '';
    }
    if (this.surface && !this.surface.isDestroyed()) {
      try { this.surface.destroy(); } catch { }
    }
    this.surface = null;
    if (this.overlay && !this.overlay.isDestroyed()) {
      try { this.overlay.destroy(); } catch { }
    }
    this.overlay = null;
    this.removeAllListeners();
  }
}

module.exports = { MpvEngine, locateMpv, hwndOf, PROPS };
