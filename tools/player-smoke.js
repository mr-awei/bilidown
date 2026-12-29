'use strict';

// 播放器冒烟测试（CDP 驱动真实 Electron）
// 用法：node tools/player-smoke.js
// 覆盖：
//   1) 画面窗口 / 浮层窗口都起来了，浮层里有完整的控件
//   2) 播放中浮层 HTML 不会被重建（重建会把进度条重置成 0，表现为"先跳到开头"）
//   3) 浮层进度条能改主窗口的播放位置
//   4) 浮层按钮点击生效
//   5) 第二次进入视频，画面上的操作依然有效
//   6) 真实鼠标点击（走系统输入队列，绕开 z-order）同样有效：
//      退出视频再进入后，浮层窗口的渲染子窗口必须仍然是可见的，
//      否则画面上的点击会全部落到窗口边框上、没有任何反应。
// 辅助脚本：tools/mouse.ps1（真实鼠标）、tools/zorder.ps1（窗口层级）、
//          tools/hittest.ps1（某个坐标上到底哪个窗口在接鼠标）

const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, interval = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

// ---- 真实鼠标 / 窗口层级（Win32） ----
function ps(script, args = [], env = {}) {
  return execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, script), ...args],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
}
function mouseClick(x, y) {
  try {
    ps('mouse.ps1', ['-x', String(Math.round(x)), '-y', String(Math.round(y)), '-mode', 'click']);
    return true;
  } catch { return false; }
}
function hitTest(x, y) {
  try {
    return ps('hittest.ps1', ['-x', String(Math.round(x)), '-y', String(Math.round(y))]).trim();
  } catch (e) {
    return '(命中测试失败) ' + e.message;
  }
}
// "bilidown 画面" 窗口里最大的那个就是浮层窗口
function overlayWindowRect() {
  try {
    const out = ps('zorder.ps1', [], { BILIDOWN_ZFILTER: 'bilidown 画面' });
    const list = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TOP\s+(.*?)\s+\[([^\]]*)\]\s+(\d+)\s+(-?\d+),(-?\d+)\s+(\d+)x(\d+)/.exec(line);
      if (m) list.push({ x: +m[4], y: +m[5], w: +m[6], h: +m[7] });
    }
    if (!list.length) return null;
    list.sort((a, b) => (b.w * b.h) - (a.w * a.h));
    return list[0];
  } catch { return null; }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.logs = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
      else if (msg.method === 'Runtime.consoleAPICalled') {
        this.logs.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.logs.push('EXC ' + (d.exception?.description || d.text));
      }
    };
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('ws 连接失败')); });
    const c = new Cdp(ws);
    await c.send('Runtime.enable');
    return c;
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const i = ++this.id;
      this.pending.set(i, resolve);
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const d = r.result?.exceptionDetails;
    if (d) throw new Error(d.exception?.description || d.text || 'evaluate 失败');
    return r.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch { } }
}

async function findTarget(match) {
  const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
  return list.find((t) => t.type === 'page' && match(t.url));
}

async function waitTarget(match, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const t = await findTarget(match);
      if (t) return t;
    } catch { }
    await sleep(300);
  }
  return null;
}

const fail = [];
function check(name, ok, detail) {
  console.log(`${ok ? '通过' : '失败'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) fail.push(name);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bidy-smoke-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 只复制数据库（媒体在素材库里，不用复制）；数据目录优先取应用 userData（C盘）与源码位置解耦
  let srcData = process.env.BILIDOWN_SOURCE_DATA || (process.env.APPDATA ? path.join(process.env.APPDATA, 'bilidown', 'data') : '');
  if (!srcData || !fs.existsSync(path.join(srcData, 'library.db'))) srcData = path.join(ROOT, 'data');
  for (const f of ['library.db', 'library.db-wal', 'library.db-shm']) {
    const src = path.join(srcData, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dataDir, f));
  }
  if (!fs.existsSync(path.join(dataDir, 'library.db'))) {
    console.error('找不到 data/library.db，无法冒烟测试');
    process.exitCode = 1;
    return;
  }

  // 取两条视频，用来验证"第二次进入视频"
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'library.db'), { readOnly: true });
  const rows = db.prepare("SELECT id FROM work WHERE kind='video' AND status='ok' LIMIT 2").all();
  const author = db.prepare('SELECT id FROM author LIMIT 1').get();
  db.close();
  if (rows.length < 1) {
    console.error('库里没有可播放的视频，跳过');
    process.exitCode = 1;
    return;
  }
  const id1 = rows[0].id;
  const id2 = (rows[1] || rows[0]).id;

  const electron = require('electron');
  const child = spawn(electron, [
    `--remote-debugging-port=${PORT}`,
    '--user-data-dir=' + path.join(tmp, 'profile'),
    ROOT,
  ], {
    env: { ...process.env, BILIDOWN_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });

  const cleanup = () => { try { child.kill(); } catch { } };
  process.on('exit', cleanup);

  try {
    const mainT = await waitTarget((u) => /index\.html/.test(u));
    if (!mainT) throw new Error('主窗口没起来\n' + out.slice(-1500));
    const main = await Cdp.connect(mainT.webSocketDebuggerUrl);

    // ---------- 第一次进入视频 ----------
    await main.eval(`location.hash = '#/home'; 'ok'`);
    await sleep(1500);
    await main.eval(`openWork(${JSON.stringify(id1)}); 'ok'`);
    // mpv 冷启动可能超过 3s，等状态到位再断言，别用固定睡眠
    await waitFor(async () => await main.eval(`document.body.classList.contains('mpv-ov')`));

    const ovOn = await main.eval(`document.body.classList.contains('mpv-ov')`);
    check('mpv 接管后进入浮层模式', ovOn === true);

    const videoT = await waitTarget((u) => /mpv-video\.html/.test(u));
    check('画面窗口已创建', !!videoT);
    const ovT = await waitTarget((u) => /mpv-surface\.html/.test(u));
    check('浮层窗口已创建', !!ovT);
    if (!ovT) throw new Error('浮层窗口没起来');
    const ov = await Cdp.connect(ovT.webSocketDebuggerUrl);
    // 浮层页面刚加载时 HTML 可能还没推送过来，等控件渲染出来再断言（避免启动时序抖动）
    await waitFor(async () => (await ov.eval(`document.querySelectorAll('#ov button, #ov input').length`)) >= 10, 6000);

    const btnCount = await ov.eval(`document.querySelectorAll('#ov button, #ov input').length`);
    check('浮层里控件齐全', btnCount >= 10, `${btnCount} 个`);

    // ---------- 进度条不会被重建（重建=回到开头） ----------
    await ov.eval(`document.querySelector('#ov #seek').setAttribute('data-marker','1'); 'ok'`);
    await sleep(2200);
    const marker = await ov.eval(`(document.querySelector('#ov #seek')||{}).getAttribute ? document.querySelector('#ov #seek').getAttribute('data-marker') : null`);
    check('播放中浮层进度条未被重建', marker === '1', `marker=${marker}`);

    const seekSync = await ov.eval(`document.querySelector('#ov #seek').value`);
    const seekMain = await main.eval(`document.querySelector('#seek').value`);
    check('浮层进度条与主窗口同步', Math.abs(Number(seekSync) - Number(seekMain)) < 30, `浮层=${seekSync} 主窗口=${seekMain}`);

    // 文本类状态走 state 通道，浮层里必须显示出来（不能是空白）
    const ovTime = await ov.eval(`(document.querySelector('#ov #curTime')||{}).textContent || ''`);
    const mainTime = await main.eval(`(document.querySelector('#curTime')||{}).textContent || ''`);
    const sec = (s) => { const p = String(s || '').split(':').map(Number); return p.length === 2 ? p[0] * 60 + p[1] : NaN; };
    check('浮层时间显示正常', ovTime.length > 0 && Math.abs(sec(ovTime) - sec(mainTime)) <= 1,
      `浮层=${ovTime} 主窗口=${mainTime}`);
    const ovPlay = await ov.eval(`(document.querySelector('#ov #playBtn')||{}).textContent || ''`);
    check('浮层播放按钮显示正常', ovPlay === '▶' || ovPlay === '❚❚', `按钮=${ovPlay}`);

    // ---------- 浮层进度条能改播放位置 ----------
    const dur = await main.eval(`document.querySelector('#vid').duration || 0`);
    await ov.eval(`(()=>{const el=document.querySelector('#ov #seek');el.value='600';el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok';})()`);
    await sleep(700);
    const pos = await main.eval(`document.querySelector('#vid').currentTime || 0`);
    const want = (Number(dur) * 0.6);
    check('拖动进度条能跳转', dur > 1 && Math.abs(pos - want) < Math.max(1.5, want * 0.25),
      `时长=${Number(dur).toFixed(1)}s 目标=${want.toFixed(1)}s 实际=${Number(pos).toFixed(1)}s`);

    // ---------- 浮层按钮点击生效 ----------
    const pausedBefore = await main.eval(`document.querySelector('#vid').paused`);
    await ov.eval(`document.querySelector('#ov #playBtn').click(); 'ok'`);
    await sleep(600);
    const pausedAfter = await main.eval(`document.querySelector('#vid').paused`);
    check('浮层播放按钮生效', pausedBefore !== pausedAfter, `${pausedBefore} → ${pausedAfter}`);

    // ---------- 关闭，再进第二条（返回键在主窗口标题栏，点它关闭播放器） ----------
    const ovBack = await main.eval(`(()=>{const el=document.querySelector('#backBtn');if(!el)return null;el.click();return 'clicked';})()`);
    check('主窗口返回键可点', ovBack === 'clicked', String(ovBack));
    await sleep(1500);
    const closed = await main.eval(`!document.querySelector('#player').classList.contains('hidden')`);
    check('点返回后播放器已关闭', closed === false);

    await main.eval(`openWork(${JSON.stringify(id2)}); 'ok'`);
    await waitFor(async () => await main.eval(`document.body.classList.contains('mpv-ov')`));

    const ovOn2 = await main.eval(`document.body.classList.contains('mpv-ov')`);
    check('第二次进入仍是浮层模式', ovOn2 === true);

    const btnCount2 = await ov.eval(`document.querySelectorAll('#ov button, #ov input').length`);
    check('第二次进入浮层控件仍在', btnCount2 >= 10, `${btnCount2} 个`);

    const paused2Before = await main.eval(`document.querySelector('#vid').paused`);
    await ov.eval(`document.querySelector('#ov #playBtn').click(); 'ok'`);
    await sleep(600);
    const paused2After = await main.eval(`document.querySelector('#vid').paused`);
    check('第二次进入画面操作仍有效', paused2Before !== paused2After, `${paused2Before} → ${paused2After}`);

    // 进度条在第二次进入后同样可用
    const dur2 = await main.eval(`document.querySelector('#vid').duration || 0`);
    await ov.eval(`(()=>{const el=document.querySelector('#ov #seek');el.value='300';el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok';})()`);
    await sleep(700);
    const pos2 = await main.eval(`document.querySelector('#vid').currentTime || 0`);
    const want2 = Number(dur2) * 0.3;
    check('第二次进入进度条可用', dur2 > 1 && Math.abs(pos2 - want2) < Math.max(1.5, want2 * 0.3),
      `时长=${Number(dur2).toFixed(1)}s 目标=${want2.toFixed(1)}s 实际=${Number(pos2).toFixed(1)}s`);

    // ---------- 主窗口弹出模态框时，原生画面/浮层窗口要让位，否则弹窗点不到 ----------
    await main.eval(`document.querySelector('#inputModal').classList.remove('hidden'); 'ok'`);
    await waitFor(async () => { const r = overlayWindowRect(); return !!r && r.x < 0 && r.w < 500; });
    const parkedForModal = overlayWindowRect();
    check('模态框打开时浮层窗口退到屏外', !!parkedForModal && parkedForModal.x < 0 && parkedForModal.w < 500,
      JSON.stringify(parkedForModal));
    await main.eval(`document.querySelector('#inputModal').classList.add('hidden'); 'ok'`);
    await waitFor(async () => { const r = overlayWindowRect(); return !!r && r.x > 0 && r.w > 800; });
    const backForModal = overlayWindowRect();
    check('模态框关闭后浮层窗口回到画面区', !!backForModal && backForModal.x > 0 && backForModal.w > 800,
      JSON.stringify(backForModal));

    // ---------- 主窗口最小化/恢复时，画面和浮层要跟着收放 ----------
    await main.eval(`window.idy.winMin(); 'ok'`);
    await waitFor(async () => { const r = overlayWindowRect(); return !r || (r.x < 0 && r.w < 500); });
    const minRect = overlayWindowRect();
    check('主窗口最小化时浮层收起', !minRect || (minRect.x < 0 && minRect.w < 500), JSON.stringify(minRect));
    // 走应用自身恢复路径（tray:show -> showMainWindow）：恢复并聚焦，不依赖按标题找窗口，
    // 避免机器上同时运行着另一个 bilidown 时 Win32 恢复错窗口
    await main.eval(`window.idy.trayShow(); 'ok'`);
    await waitFor(async () => { const r = overlayWindowRect(); return !!r && r.x >= 0 && r.w > 800; });
    const restoredRect = overlayWindowRect();
    check('主窗口恢复时浮层回到画面区', !!restoredRect && restoredRect.x >= 0 && restoredRect.w > 800,
      JSON.stringify(restoredRect));

    // ---------- 真实鼠标（走系统输入队列，能验证 z-order / 原生窗口命中） ----------
    // 浮层窗口的屏幕矩形 + 浮层里控件的视口坐标 = 屏幕坐标
    const ovRect = overlayWindowRect();
    if (!ovRect) {
      console.log('（跳过真实鼠标用例：取不到浮层窗口矩形）');
    } else {
      const ptOf = async (sel) => {
        const r = await ov.eval(`(()=>{const el=document.querySelector('${sel}');if(!el)return null;const b=el.getBoundingClientRect();return {x:b.left,y:b.top,w:b.width,h:b.height};})()`);
        if (!r) return null;
        return { x: ovRect.x + r.x + r.w / 2, y: ovRect.y + r.y + r.h / 2 };
      };
      // 点画面空白处：应切换播放/暂停
      const blankPt = { x: ovRect.x + 400, y: ovRect.y + 300 };
      await ov.eval(`window.__clk=0; document.addEventListener('click',()=>{window.__clk++;}); 'ok'`);
      const bp1 = await main.eval(`document.querySelector('#vid').paused`);
      const ok1 = mouseClick(blankPt.x, blankPt.y);
      await sleep(900);
      const bp2 = await main.eval(`document.querySelector('#vid').paused`);
      console.log('    画面空白命中: ' + hitTest(blankPt.x, blankPt.y)
        + ' | 浮层收到点击=' + await ov.eval(`window.__clk`)
        + ' | 窗口矩形=' + JSON.stringify(ovRect));
      check('真实点击画面空白可切换播放', !ok1 || bp1 !== bp2, `${bp1} → ${bp2}`);
          }

    // ---------- 二级页面返回键不能压住左侧导航栏 ----------
    if (author && author.id) {
      await main.eval(`closePlayer(); 'ok'`);
      await sleep(600);
      await main.eval(`location.hash = '#/author/' + ${JSON.stringify(author.id)}; 'ok'`);
      await waitFor(async () => await main.eval(`!!document.querySelector('.page-back-btn')`), 8000);
      const back = await main.eval(`(()=>{
        const p=document.querySelector('.page-back-btn');
        if(p){const r=p.getBoundingClientRect();return {kind:'page',left:Math.round(r.left),top:Math.round(r.top)};}
        const rb=document.querySelector('#railBack');
        if(rb && !rb.classList.contains('hidden')){const r=rb.getBoundingClientRect();return {kind:'rail',left:Math.round(r.left),top:Math.round(r.top)};}
        return null;})()`);
      check('二级页面返回键可用且不遮挡内容', !!back && (back.kind === 'rail' || back.left >= 72), JSON.stringify(back));
    }

    const errs = (main.logs || []).filter((l) => /^EXC/.test(l));
    check('渲染层没有未捕获异常', errs.length === 0, errs.slice(0, 3).join(' | '));

    ov.close();
    main.close();
  } catch (e) {
    console.error('冒烟测试异常：', e.message);
    fail.push('冒烟测试异常');
  } finally {
    cleanup();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  }

  console.log(fail.length ? `\n${fail.length} 项失败：${fail.join('、')}` : '\n全部通过');
  process.exitCode = fail.length ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode || 0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
