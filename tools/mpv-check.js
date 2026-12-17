'use strict';

// mpv 引擎自检：不启动界面，直接把 src/main/mpv.js 跑一遍。
// 用法：node tools/mpv-check.js <视频文件>
// 检查项：进程启动 / IPC / 加载 / 播放推进 / 暂停 / 跳转 / 倍速 / 音量 / 截帧 / 停止
const path = require('node:path');
const fs = require('node:fs');
const { MpvEngine, locateMpv } = require('../src/main/mpv');

const file = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('mpv 路径：', locateMpv() || '(未找到)');
  if (!file || !fs.existsSync(file)) {
    console.error('用法：node tools/mpv-check.js <本地视频文件>');
    process.exitCode = 1;
    return;
  }

  const eng = new MpvEngine({
    headless: true,
    resolveFile: () => file,
    extraArgs: ['--no-config'],
  });
  const states = [];
  eng.on('state', (s) => states.push(s));
  eng.on('log', (m) => console.log('[mpv] ', m));

  const fail = [];
  const check = (name, ok, detail) => {
    console.log(`${ok ? '通过' : '失败'}  ${name}${detail ? '  ' + detail : ''}`);
    if (!ok) fail.push(name);
  };

  const started = await eng.start();
  check('引擎启动', started, eng.info.error || '');
  if (!started) { eng.destroy(); process.exitCode = 1; return; }

  const r = await eng.load('demo');
  check('加载文件', !!r.ok, r.error || path.basename(r.file || ''));

  await new Promise((res) => { eng.once('loaded', res); setTimeout(res, 4000); });
  eng.play();
  await sleep(700);
  const s1 = eng.snapshot();
  check('播放推进', s1.timePos > 0.2, `time-pos=${s1.timePos.toFixed(2)}s duration=${s1.duration.toFixed(2)}s ${s1.videoW}x${s1.videoH}`);

  eng.pause();
  await sleep(250);
  check('暂停', eng.snapshot().paused === true);

  eng.seek(1500);
  await sleep(400);
  const pos = eng.snapshot().timePos;
  check('跳转 1.5s', Math.abs(pos - 1.5) < 0.35, `time-pos=${pos.toFixed(2)}s`);

  eng.setSpeed(1.5);
  await sleep(200);
  check('倍速', Math.abs(eng.snapshot().speed - 1.5) < 0.01);

  eng.setVolume(0.42);
  await sleep(200);
  check('音量', Math.abs(eng.snapshot().volume - 0.42) < 0.05);

  eng.setMute(true);
  await sleep(200);
  check('静音', eng.snapshot().muted === true);

  const shot = await eng.screenshot(path.join(process.env.TEMP || '.', 'bidy-mpv-check.png'));
  check('截帧', !!shot.path && fs.statSync(shot.path).size > 1000, shot.path ? path.basename(shot.path) + ' ' + fs.statSync(shot.path).size + 'B' : shot.error);

  eng.stop();
  await sleep(300);
  check('停止', eng.snapshot().loaded === false);

  check('状态事件流', states.length > 5, `${states.length} 次`);

  eng.destroy();
  console.log(fail.length ? `\n${fail.length} 项失败：${fail.join('、')}` : '\n全部通过');
  process.exitCode = fail.length ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
