'use strict';
// 采集回归：11 位作者 × 每人 N 条（挑时长最短的），验证 风控等待 / 备用CDN / 联合投稿 / 多P
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const LOG = path.join(process.env.TEMP || '.', 'repro2.log');
const LIMIT = Number(process.env.N || 1);
const CONC = Number(process.env.CONC || 3);
const AUTHORS = [
  ['-欣小萌-', '8366990'], ['-欣小萌有点亏-', '365135915'], ['GEM鄧紫棋', '1889545341'],
  ['仙女110', '6997378'], ['伢伢gagako', '632887'], ['小鹿Lawrence', '37029661'],
  ['期末77', '10534933'], ['超Carry的柴西', '383578614'], ['醋醋cucu', '2689967'],
  ['青衣才不是御姐呢', '1774758'], ['韩小沐', '642922'],
];
const log = (s) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`; fs.appendFileSync(LOG, line + '\n'); console.log(line); };
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  try { fs.rmSync(LOG, { force: true }); } catch { }
  const tmp = path.join(ROOT, '.repro2-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  const outRoot = path.join(tmp, 'out');
  const tmpData = path.join(tmp, 'data');
  fs.mkdirSync(tmpData, { recursive: true });
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library } = require(path.join(ROOT, 'src/main/library'));
  const stats = { ok: 0, fail: 0, collab: 0, multiP: 0, authors: 0, fails: [], mirrorSample: null };
  let lib = null;
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    log('login ' + JSON.stringify(await bili.loginState()));
    // 备用 CDN 地址生成自检
    const s = await bili.playUrl('BV1y2U8zAEP6', 0, 127).catch((e) => { log('playUrl selftest fail ' + e.message); return null; });
    const first = s && s.videos && s.videos[0];
    if (first) {
      const list = bili.withMirrors([first.url, ...(first.backupUrls || [])], 6);
      stats.mirrorSample = list.map((u) => new URL(u).hostname);
      log('mirrors ' + stats.mirrorSample.join(','));
    }
    lib = new Library(tmpData, { sourceRoot: outRoot });
    const opts = { quality: 127, mediaMode: 'all', codecPriority: 'avc', audioPrefer: 'dolby', threads: 4, concurrency: CONC, retries: 3, gap: 900 };
    const queue = AUTHORS.slice();
    const worker = async () => {
      while (queue.length) {
        const [name, mid] = queue.shift();
        stats.authors++;
        let list = null;
        for (let a = 0; a < 3 && !list; a++) { list = await bili.posts(mid, 0, 30).catch(() => null); if (!list) await new Promise((r) => setTimeout(r, 20000)); }
        if (!list || !list.items || !list.items.length) { log(`${name} 列表为空`); stats.fail++; stats.fails.push(name + ':列表为空'); continue; }
        const mine = list.items.filter((x) => String(x.secUid) === String(mid));
        const foreign = list.items.filter((x) => String(x.secUid) !== String(mid));
        stats.collab += foreign.length;
        log(`${name} 列表 ${list.items.length} 条，本UP ${mine.length}，联合/非本UP ${foreign.length}`);
        // 优先挑本UP 最短的；同时挑 1 条联合投稿验证是否可下
        const picks = mine.slice().sort((a, b) => (a.durationMs || 0) - (b.durationMs || 0)).slice(0, LIMIT);
        if (foreign.length) picks.push(foreign.slice().sort((a, b) => (a.durationMs || 0) - (b.durationMs || 0))[0]);
        for (const it of picks) {
          // 风控等待
          const left = bili.riskLeft();
          if (left > 0) { log(`风控冷却 ${Math.ceil(left / 1000)}s`); await new Promise((r) => setTimeout(r, left + 500)); }
          const t0 = Date.now();
          let pages = [];
          try { pages = await bili.pages(it.awemeId); } catch { }
          if (pages.length > 1) stats.multiP++;
          const units = pages.length > 1
            ? pages.map((pg) => ({ ...it, cid: pg.cid, partNo: pg.page, desc: `${it.desc || ''} P${pg.page}` }))
            : [{ ...it, cid: (pages[0] && pages[0].cid) || undefined }];
          for (const u of units) {
            try {
              const res = await lib.downloadAweme(u, () => { }, { ...opts, expectedSecUid: String(it.secUid || mid), requireAuthorMatch: true, dirRel: name, shouldStop: () => false });
              stats.ok++;
              log(`OK ${name} ${it.awemeId}${u.partNo ? ' P' + u.partNo : ''} ${(res.size / 1048576).toFixed(1)}MB ${Math.round((Date.now() - t0) / 1000)}s ${res.qualityLabel}/${res.audioLabel}`);
            } catch (e) {
              stats.fail++; stats.fails.push(`${name} ${it.awemeId}:${e.message}`.slice(0, 160));
              log(`FAIL ${name} ${it.awemeId} ${e.message}`);
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: CONC }, () => worker()));
  } catch (e) {
    log('FATAL ' + (e && e.stack || e));
  }
  log('RESULT ' + JSON.stringify(stats));
  try { lib && lib.db && lib.db.close(); } catch { }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  app.exit(stats.fail ? 1 : 0);
});