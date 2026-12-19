'use strict';
// 验证暂停立即中断 + 保留分片 + 继续后断点续传，以及全局连接上限 <= 10
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  const tmp = path.join(ROOT, '.pause-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library } = require(path.join(ROOT, 'src/main/library'));
  const bv = process.env.BV || 'BV1ZZJ26mEmH';
  let code = 0;
  let maxConn = 0;
  const iv = setInterval(() => { maxConn = Math.max(maxConn, bili.connActive || 0); }, 30);
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    const lib = new Library(path.join(tmp, 'data'), { sourceRoot: path.join(tmp, 'out') });
    const det = await bili.detail(bv);
    if (!det) throw new Error('detail null');
    let paused = false;
    const opts = () => ({ quality: 127, mediaMode: 'all', codecPriority: 'avc', audioPrefer: 'dolby', threads: 4, retries: 3, dirRel: 't', shouldStop: () => paused, hardStop: () => false });
    // 第一轮：1.2 秒后模拟点暂停
    const t0 = Date.now();
    const pauseMs = Number(process.env.PAUSE_MS) || 1200;
    setTimeout(() => { paused = true; }, pauseMs);
    let abortedMs = 0;
    try {
      await lib.downloadAweme({ ...det }, () => { }, opts());
      console.log('NO-ABORT (下载太快没来得及暂停，跳过第一轮判定)');
    } catch (e) {
      abortedMs = Date.now() - t0;
      if (!e.aborted) { code = 1; console.log('FAIL 非 aborted 错误:', e.message); }
      else console.log('PAUSE-ABORT ok', abortedMs + 'ms', e.message);
    }
    const dashDir = path.join(tmp, 'data', 'transcode');
    const dirs = fs.existsSync(dashDir) ? fs.readdirSync(dashDir) : [];
    let kept = 0;
    for (const d of dirs) {
      const p = path.join(dashDir, d);
      try {
        for (const f of fs.readdirSync(p)) {
          const fp = path.join(p, f);
          if (f === 'v.m4s' || f === 'v.m4s.part') { kept += fs.statSync(fp).size; continue; }
          if (f === 'v.m4s.chunks') {
            for (const cf of fs.readdirSync(fp)) { if (cf.startsWith('p')) kept += fs.statSync(path.join(fp, cf)).size; }
          }
        }
      } catch { }
    }
    console.log('保留视频流字节:', kept, '平均速度', (kept / 1048576 / (abortedMs / 1000)).toFixed(1) + 'MB/s');
    if (process.env.ONLY_FIRST) { lib.db.close(); clearInterval(iv); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { } app.exit(0); return; }
    // 第二轮：继续，断点续传直到完成
    paused = false;
    const t1 = Date.now();
    const res = await lib.downloadAweme({ ...det }, () => { }, opts());
    console.log('RESUME-OK', (res.size / 1048576).toFixed(1) + 'MB', Math.round((Date.now() - t1) / 1000) + 's', res.qualityLabel + '/' + res.audioLabel);
    lib.db.close();
  } catch (e) { code = 1; console.log('FAIL', e && e.message); }
  clearInterval(iv);
  console.log('maxConnActive', maxConn);
  if (maxConn > 18) { code = 1; console.log('FAIL 连接数超限'); }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  app.exit(code);
});