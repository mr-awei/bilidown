'use strict';
// 修复库里无声视频：扫描 work 视频，ffmpeg 检测无音轨的重新拉取 AAC 音频并 remux 回原文件
// 用法：node_modules\electron\dist\electron.exe tools\repair-silent.js
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FFMPEG = process.env.BILIDOWN_FFMPEG || 'D:\\ffmpeg\\bin\\ffmpeg.exe';
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));

function probe(file) {
  try {
    return execFileSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); }
}

app.whenReady().then(async () => {
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library, DEFAULT_SOURCE_ROOT } = require(path.join(ROOT, 'src/main/library'));
  const report = { scanned: 0, silent: 0, repaired: 0, failed: 0, items: [] };
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    const lib = new Library(DATA, { sourceRoot: DEFAULT_SOURCE_ROOT });
    const rows = lib.db.prepare("SELECT id, abs_path, douyin_id, size FROM work WHERE kind='video' AND status='ok'").all();
    for (const row of rows) {
      report.scanned++;
      if (!fs.existsSync(row.abs_path)) continue;
      const info = probe(row.abs_path);
      if (/Stream #\d+:\d+.*Audio:/.test(info)) continue;
      report.silent++;
      const bvid = String(row.douyin_id || '').trim();
      const entry = { id: row.id, bvid, file: path.basename(row.abs_path) };
      try {
        if (!bvid) throw new Error('缺少 BV 号');
        const det = await bili.detail(bvid);
        const dash = await bili.playUrl(det.awemeId, det.cid);
        const audios = (dash && dash.audios) || [];
        const pick = audios.slice().sort((a, b) => {
          const sc = (x) => {
            const c = String(x.codecs || '').toLowerCase();
            let s = 0;
            if (c.includes('mp4a') || c.includes('aac')) s += 1e9;
            if (/flac|ec-3|ac-3|eac3/.test(c)) s -= 1e9;
            return s + (Number(x.bandwidth) || 0);
          };
          return sc(b) - sc(a);
        })[0];
        if (!pick) throw new Error('没有音频流');
        const tmp = row.abs_path + '.repair';
        fs.mkdirSync(tmp, { recursive: true });
        const aFile = path.join(tmp, 'a.m4s');
        const outFile = path.join(tmp, 'out.mp4');
        let ok = false, lastErr = null;
        for (const cand of [pick, ...audios].slice(0, 3)) {
          const list = [cand.url, ...(cand.backupUrls || []), cand.backupUrl].filter(Boolean);
          try {
            const n = await bili.download(list, aFile, { attempts: 3, timeoutMs: 180000 });
            if (!n) continue;
            try {
              execFileSync(FFMPEG, ['-y', '-v', 'error', '-i', row.abs_path, '-i', aFile, '-c:v', 'copy', '-c:a', 'copy', '-map', '0:v:0', '-map', '1:a:0', '-movflags', '+faststart', outFile], { stdio: 'ignore', timeout: 300000 });
            } catch {
              execFileSync(FFMPEG, ['-y', '-v', 'error', '-i', row.abs_path, '-i', aFile, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-map', '0:v:0', '-map', '1:a:0', '-movflags', '+faststart', outFile], { stdio: 'ignore', timeout: 300000 });
            }
            if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0 && /Stream #\d+:\d+.*Audio:/.test(probe(outFile))) { ok = true; break; }
          } catch (e) { lastErr = e; }
        }
        if (!ok) throw lastErr || new Error('重封装后仍无音轨');
        fs.copyFileSync(outFile, row.abs_path); // 覆盖原文件，保留文件名与路径
        const size = fs.statSync(row.abs_path).size;
        lib.db.prepare('UPDATE work SET size=?, mtime=? WHERE id=?').run(size, Date.now(), row.id);
        fs.rmSync(tmp, { recursive: true, force: true });
        report.repaired++;
        entry.ok = true;
        entry.size = size;
      } catch (e) {
        report.failed++;
        entry.ok = false;
        entry.error = e.message;
      }
      report.items.push(entry);
    }
    lib.db.close();
  } catch (e) { report.error = e.message; }
  console.log('REPAIR_RESULT ' + JSON.stringify(report, null, 2));
  app.exit(report.failed || report.error ? 1 : 0);
});