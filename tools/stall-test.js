'use strict';
// 单条卡死回归：验证 30 秒无数据看门狗 + 线路轮换是否能让 0 字节卡住的稿件下完
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const BV = process.env.BV || 'BV1bV411W7Jt';
const LOG = path.join(process.env.TEMP || '.', 'onelog.txt');
const log = (s) => { const l = `[${new Date().toISOString().slice(11, 19)}] ${s}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); };
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  try { fs.rmSync(LOG, { force: true }); } catch { }
  const tmp = path.join(ROOT, '.oneld-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library } = require(path.join(ROOT, 'src/main/library'));
  let code = 1;
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    const det = await bili.detail(BV);
    log(`detail ${BV} cid=${det.cid} owner=${det.secUid} ${Math.round((det.durationMs || 0) / 1000)}s`);
    const lib = new Library(path.join(tmp, 'data'), { sourceRoot: path.join(tmp, 'out') });
    const t0 = Date.now();
    const res = await lib.downloadAweme({ ...det }, (p) => { if (p && p.percent && Math.round(p.percent) % 20 === 0) log(`  ${p.phase} ${Math.round(p.percent)}%`); }, { quality: 127, mediaMode: 'all', codecPriority: 'avc', audioPrefer: 'dolby', threads: 4, retries: 3, dirRel: 'test', shouldStop: () => false });
    log(`OK ${(res.size / 1048576).toFixed(1)}MB ${Math.round((Date.now() - t0) / 1000)}s ${res.qualityLabel}/${res.audioLabel}`);
    lib.db.close();
    code = 0;
  } catch (e) {
    log('FAIL ' + (e && e.message));
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  app.exit(code);
});