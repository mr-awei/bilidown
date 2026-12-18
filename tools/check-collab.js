'use strict';
// 核对联合投稿：空间列表里非本UP主的条目，详情 staff 是否含本UP主 MID
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
app.setPath('userData', path.join(app.getPath('appData'), 'bilidown'));
app.whenReady().then(async () => {
  try {
    const cookies = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/bili-cookies.json'), 'utf8'));
    const bili = require(path.join(ROOT, 'src/main/bilibili')).default;
    for (const c of cookies) await bili.restoreCookies([c]);
    for (const [name, mid] of [['-欣小萌-', '8366990'], ['韩小沐', '642922']]) {
      const p = await bili.posts(mid, 0, 18).catch((e) => { console.log('posts err', e.message); return null; });
      if (!p) continue;
      const foreign = p.items.filter((x) => String(x.secUid) !== String(mid));
      console.log(name, 'items', p.items.length, 'foreign', foreign.length);
      for (const it of foreign.slice(0, 4)) {
        const d = await bili.detail(it.awemeId).catch(() => null);
        console.log(' ', it.awemeId, 'owner', d && d.secUid, 'staff', d && (d.staff || []).map((s) => s.mid + ':' + s.name).join(','), 'related', !!(d && ((d.staff || []).some((s) => String(s.mid) === String(mid)) || String(d.secUid) === String(mid))));
      }
    }
  } catch (e) { console.log('FATAL', e && e.message); }
  app.exit(0);
});