'use strict';
// 一次性端到端冒烟：登录态 → 作者资料 → 作品列表 → 详情 → DASH 取流 → ffmpeg 合并入库
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  const tmp = path.join(ROOT, '.e2e-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  const outRoot = path.join(tmp, 'out');
  const tmpData = path.join(tmp, 'data');
  fs.mkdirSync(tmpData, { recursive: true });
  const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
  const { Library } = require(path.join(ROOT, 'src/main/library'));
  const report = {};
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(DATA, 'bili-cookies.json'), 'utf8'));
    for (const c of cookies) await bili.restoreCookies([c]);
    report.login = await bili.loginState();
    const me = await bili.self();
    report.self = me ? { mid: me.uid || me.mid, name: me.nickname || me.name } : null;
    const MID = '474267806';
    const prof = await bili.profile(MID);
    report.profile = prof ? { name: prof.nickname || prof.name, works: prof.workCount || prof.awemeCount } : null;
    const list = await bili.posts(MID, 0, 30);
    report.posts = { count: (list.items || []).length, hasMore: list.hasMore, sample: (list.items || []).slice(0, 2).map((x) => ({ id: x.awemeId, title: (x.title || x.desc || '').slice(0, 30), ms: x.durationMs })) };
    const items = (list.items || []).filter((x) => x.awemeId && x.durationMs > 0).sort((a, b) => a.durationMs - b.durationMs);
    const pick = items[0] || (list.items || [])[0];
    if (!pick) throw new Error('列表为空');
    report.pick = { id: pick.awemeId, ms: pick.durationMs, title: (pick.title || pick.desc || '').slice(0, 40) };
    const det = await bili.detail(pick.awemeId);
    report.detail = { bvid: det.awemeId, aid: det.aid, cid: det.cid, ms: det.durationMs, streams: det.pages ? det.pages.length : 1 };
    const dash = await bili.playUrl(det.awemeId, det.cid);
    report.playUrl = { v: dash && dash.videos && dash.videos.length, a: dash && dash.audios && dash.audios.length, top: dash && dash.videos && dash.videos[0] ? `${dash.videos[0].height}p ${dash.videos[0].codecs}` : '' };
    const lib = new Library(tmpData, { sourceRoot: outRoot });
    const t0 = Date.now();
    const res = await lib.downloadAweme({ ...det, ...pick, cid: det.cid, aid: det.aid, secUid: String(MID) }, () => { }, { expectedSecUid: MID, requireAuthorMatch: true, cover: true });
    report.download = { ok: res.ok, kind: res.kind, size: res.size, ms: Date.now() - t0, file: path.basename(res.file || '') };
    if (res.file && fs.existsSync(res.file)) {
      let dur = '', streams = '';
      try {
        const probe = execFileSync('D:\\ffmpeg\\bin\\ffmpeg.exe', ['-hide_banner', '-i', res.file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        streams = probe;
      } catch (e) { streams = `${e.stdout || ''}\n${e.stderr || ''}`; }
      dur = (streams.match(/Duration: [^,]+/) || [''])[0];
      report.ffprobe = { duration: dur, video: /Video:/.test(streams), audio: /Audio:/.test(streams) };
    }
    const row = lib.db.prepare('SELECT id,kind,title,size,cover_path,abs_path FROM work LIMIT 1').get();
    report.db = row ? { id: row.id, kind: row.kind, size: row.size, cover: !!row.cover_path && fs.existsSync(row.cover_path), exists: fs.existsSync(row.abs_path) } : null;
    lib.db.close();
  } catch (e) {
    report.error = String(e && e.message || e);
  }
  console.log('E2E_RESULT ' + JSON.stringify(report, null, 2));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  app.exit(report.error ? 1 : 0);
});