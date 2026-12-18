'use strict';
// 重新拉取单个 BV 的视频+音频，校验可完整解码后替换原文件
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FFMPEG = 'D:\\ffmpeg\\bin\\ffmpeg.exe';
const BVID = process.argv[2] || 'BV1Ps19zREpT';
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));

function run(args, timeout = 600000) {
  try { return { ok: true, out: execFileSync(FFMPEG, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }) }; }
  catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') }; }
}

app.whenReady().then(async () => {
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library, DEFAULT_SOURCE_ROOT } = require(path.join(ROOT, 'src/main/library'));
  const report = { bvid: BVID };
  let lib;
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    lib = new Library(DATA, { sourceRoot: DEFAULT_SOURCE_ROOT });
    const row = lib.db.prepare("SELECT * FROM work WHERE douyin_id=? AND kind='video' LIMIT 1").get(BVID);
    if (!row) throw new Error('库里没有这个 BV');
    report.target = row.abs_path;
    const det = await bili.detail(BVID);
    const dash = await bili.playUrl(det.awemeId, det.cid);
    const vList = (dash.videos || []).slice().sort((a, b) => {
      const ha = Number(a.height) || 0, hb = Number(b.height) || 0;
      if (hb !== ha) return hb - ha;
      const aa = /^avc1/i.test(String(a.codecs || '')) ? 1 : 0, ab = /^avc1/i.test(String(b.codecs || '')) ? 1 : 0;
      if (ab !== aa) return ab - aa;
      return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
    });
    // 选 720P/1080P AVC 里稳妥的一路：优先 AVC 最高分辨率
    const v = vList.find((x) => /^avc1/i.test(String(x.codecs || ''))) || vList[0];
    const aList = (dash.audios || []).slice().sort((a, b) => {
      const sc = (x) => { const c = String(x.codecs || '').toLowerCase(); let s = 0; if (c.includes('mp4a') || c.includes('aac')) s += 1e9; if (/flac|ec-3|ac-3|eac3/.test(c)) s -= 1e9; return s + (Number(x.bandwidth) || 0); };
      return sc(b) - sc(a);
    });
    const a = aList[0];
    report.pick = { v: `${v.height}p ${v.codecs}`, a: `${a.codecs} ${a.bandwidth}` };
    const tmp = row.abs_path + '.redl';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const vFile = path.join(tmp, 'v.m4s'), aFile = path.join(tmp, 'a.m4s'), outFile = path.join(tmp, 'out.mp4');
    report.vSize = await bili.download([v.url, ...(v.backupUrls || [])], vFile, { attempts: 3, timeoutMs: 300000 });
    report.aSize = await bili.download([a.url, ...(a.backupUrls || [])], aFile, { attempts: 3, timeoutMs: 180000 });
    const merged = await lib._mergeDash(vFile, aFile, outFile);
    report.merged = merged;
    if (!merged) throw new Error('合并失败');
    const probe = run(['-hide_banner', '-i', outFile]);
    report.streams = (probe.out.match(/Stream #.*$/gm) || []).join(' | ');
    const dec = run(['-v', 'error', '-i', outFile, '-f', 'null', '-']);
    report.decodeOk = dec.ok && !dec.out.trim();
    report.decodeErr = dec.out.trim().slice(0, 300);
    const full = run(['-hide_banner', '-i', outFile, '-f', 'null', '-']);
    report.lastProgress = (full.out.match(/frame=.*$/gm) || []).pop() || '';
    if (!report.decodeOk) throw new Error('重下后的视频解码仍有错误');
    fs.copyFileSync(outFile, row.abs_path);
    const size = fs.statSync(row.abs_path).size;
    lib.db.prepare('UPDATE work SET size=?, mtime=? WHERE id=?').run(size, Date.now(), row.id);
    fs.rmSync(tmp, { recursive: true, force: true });
    report.ok = true; report.size = size;
  } catch (e) {
    report.error = e.message;
  }
  try { lib && lib.db.close(); } catch { }
  console.log('REDL_RESULT ' + JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
});