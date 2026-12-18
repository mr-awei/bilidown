'use strict';
// 验证备用线路/协议/并发线程逻辑：3 条小视频并发下载
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  const tmp = path.join(ROOT, '.verify-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library } = require(path.join(ROOT, 'src/main/library'));
  const bvs = (process.env.BVS || 'BV1ZZJ26mEmH,BV1SsHF6rEX7,BV1HLnR6VEbj').split(',');
  let code = 0;
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    const lib = new Library(path.join(tmp, 'data'), { sourceRoot: path.join(tmp, 'out') });
    const run = async (bv) => {
      const det = await bili.detail(bv);
      if (!det) return console.log('FAIL detail null', bv);
      // 打印备用线路构成（主地址 / backup / 镜像 / http）
      const dash = await bili.playUrl(bv, det.cid, 127).catch((e) => { console.log('playUrl err', e.message); return null; });
      const v0 = dash && dash.videos && dash.videos[0];
      if (v0) {
        const urls = bili.withMirrors([v0.url, ...(v0.backupUrls || []), v0.backupUrl].filter(Boolean), 12);
        console.log(bv, '线路数', urls.length, urls.map((u) => (u.startsWith('http://') ? 'http:' : '') + new URL(u).hostname).join(' '));
      }
      const t0 = Date.now();
      try {
        const res = await lib.downloadAweme({ ...det }, (p) => { if (p && p.qualityLabel && !global['_m' + bv]) { global['_m' + bv] = 1; console.log(bv, '早期元数据:', p.qualityLabel, p.audioLabel); } }, { quality: 127, mediaMode: 'all', codecPriority: 'avc', audioPrefer: 'dolby', threads: 4, retries: 3, dirRel: 't', shouldStop: () => false });
        console.log('OK', bv, (res.size / 1048576).toFixed(1) + 'MB', Math.round((Date.now() - t0) / 1000) + 's', res.qualityLabel + '/' + res.audioLabel, 'activeFiles', bili.activeFiles);
      } catch (e) { code = 1; console.log('FAIL', bv, e.message); }
    };
    await Promise.all(bvs.map((bv) => run(bv)));
    lib.db.close();
  } catch (e) { code = 1; console.log('FATAL', e && e.message); }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  app.exit(code);
});