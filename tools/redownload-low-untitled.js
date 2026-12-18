'use strict';
// 维护工具：检查已下载作品，删除并重下「非最高画质 / 无标题 / 无音轨」视频。
// 用法：electron tools/redownload-low-untitled.js          仅检查并打印
//       electron tools/redownload-low-untitled.js --apply  执行删除并重下
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FF = process.env.BILIDOWN_FFMPEG || process.env.BILI_FFMPEG || 'D:\\ffmpeg\\bin\\ffmpeg.exe';
const APPLY = process.argv.includes('--apply');

app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));

function probe(file) {
  const r = spawnSync(FF, ['-hide_banner', '-i', file], { encoding: 'utf8' });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const vm = text.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
  const kb = text.match(/Video:.*?(\d+)\s*kb\/s/);
  const dur = text.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  return {
    w: vm ? Number(vm[1]) : 0, h: vm ? Number(vm[2]) : 0,
    kbps: kb ? Number(kb[1]) : 0,
    seconds: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
    audio: /Audio:/.test(text),
  };
}

function badTitle(title, filename) {
  const t = String(title || '').trim();
  if (!t || ['-', '无标题', 'null', 'undefined'].includes(t)) return true;
  return /_-\.mp4$/i.test(String(filename || ''));
}

function bestVideo(videos) {
  return (videos || []).slice().sort((a, b) => {
    const hb = Number(b.height) || 0, ha = Number(a.height) || 0;
    if (hb !== ha) return hb - ha;
    const bb = Number(b.bandwidth) || 0, ba = Number(a.bandwidth) || 0;
    if (bb !== ba) return bb - ba;
    const ab = /^avc1/i.test(String(b.codecs || '')) ? 1 : 0, aa = /^avc1/i.test(String(a.codecs || '')) ? 1 : 0;
    return ab - aa;
  })[0] || null;
}

app.whenReady().then(async () => {
  const report = [];
  try {
    const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
    const { Library, DEFAULT_SOURCE_ROOT } = require(path.join(ROOT, 'src/main/library'));
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    const lib = new Library(DATA, { sourceRoot: DEFAULT_SOURCE_ROOT });
    const rows = lib.db.prepare('SELECT * FROM work ORDER BY author_name, id').all();

    for (const row of rows) {
      const file = row.abs_path;
      const exists = !!(file && fs.existsSync(file));
      const cur = exists ? probe(file) : { w: 0, h: 0, kbps: 0, seconds: 0, audio: false };
      let det = null, top = null, apiErr = '';
      try {
        det = await bili.detail(row.douyin_id);
        if (det) top = bestVideo((await bili.playUrl(row.douyin_id, det.cid || 0) || {}).videos);
      } catch (e) { apiErr = e.message; }
      const topKbps = top ? Math.round((Number(top.bandwidth) || 0) / 1000) : 0;
      const reasons = [];
      if (!exists) reasons.push('文件缺失');
      if (badTitle(row.title, row.filename)) reasons.push('无标题');
      if (exists && !cur.audio) reasons.push('无音轨');
      if (top && exists) {
        const curSizeMismatch = (cur.w !== Number(top.width) || cur.h !== Number(top.height));
        if (curSizeMismatch) reasons.push(`分辨率低 ${cur.w}x${cur.h} < ${top.width}x${top.height}`);
        else if (cur.kbps && topKbps && cur.kbps < topKbps * 0.92) reasons.push(`码率低 ${cur.kbps}kbps < ${topKbps}kbps`);
      }
      const need = reasons.length > 0;
      report.push({ row, det, top, cur, topKbps, reasons, need });
    }

    const todo = report.filter((x) => x.need);
    console.log('SCAN', JSON.stringify({ total: rows.length, need: todo.length, apply: APPLY }));
    for (const x of report) {
      console.log('ITEM', JSON.stringify({
        bv: x.row.douyin_id, author: x.row.author_name, title: (x.row.title || '').slice(0, 24),
        cur: `${x.cur.w}x${x.cur.h}/${x.cur.kbps}kbps`, top: x.top ? `${x.top.width}x${x.top.height}/${x.topKbps}kbps` : '-',
        reasons: x.reasons, action: x.need ? (APPLY ? 'redownload' : 'would-fix') : 'ok',
      }));
    }
    if (APPLY) {
      let okCount = 0, failCount = 0;
      for (const x of todo) {
        const row = x.row;
        try {
          if (!x.det) throw new Error('拿不到稿件详情');
          const authorRow = lib.db.prepare('SELECT dir_rel FROM author WHERE id=?').get(row.author_id);
          const base = (authorRow && authorRow.dir_rel) || row.author_name || 'B站下载';
          let sub = path.dirname(String(row.rel_path || '')).replace(/\\/g, '/');
          if (sub === '.') sub = '';
          const dirRel = sub ? (sub.startsWith(base + '/') ? sub : `${base}/${sub}`) : base;
          const det = x.det;
          const item = { ...det, title: det.title || row.title, desc: det.title || det.desc || row.title, nickname: row.author_name || det.nickname, authorName: row.author_name || det.nickname, secUid: det.secUid };
          const res = await lib.downloadAweme(item, () => { }, {
            dirRel, tpl: '%ID_%Desc', descLen: 88, setFileTime: true, cover: false,
            expectedSecUid: det.secUid, requireAuthorMatch: true,
          });
          if (res.workId !== row.id) {
            lib.purgeWorks([row.id]);
            if (row.abs_path && path.resolve(row.abs_path) !== path.resolve(res.file)) {
              try { fs.rmSync(row.abs_path, { force: true }); } catch { }
              try { fs.rmSync(String(row.abs_path).replace(/\.mp4$/i, '.md'), { force: true }); } catch { }
            }
          }
          okCount++;
          console.log('DONE', JSON.stringify({ bv: row.douyin_id, title: (res.file ? path.basename(res.file) : '').slice(0, 40), sizeMB: +((res.size || 0) / 1048576).toFixed(1), workId: res.workId }));
        } catch (e) {
          failCount++;
          console.log('FAIL', JSON.stringify({ bv: row.douyin_id, error: e.message }));
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      try { lib.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')"); } catch { }
      lib.refreshCounts();
      console.log('SUMMARY', JSON.stringify({ ok: okCount, fail: failCount, total: todo.length }));
    }
    lib.db.close();
  } catch (e) {
    console.log('ERR', e.message);
  }
  app.exit(0);
});