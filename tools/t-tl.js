const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const aid = '3886fd89a8941b6a';
console.log(d.prepare("select count(*) n, sum(pin_at>0) p, sum(dy_top=1) t from work where author_id=? and status='ok'").get(aid));
const order = "COALESCE(NULLIF(dy_create_time,0),created_at) DESC, id";
const rows = d.prepare(`select id,dy_create_time,created_at,pin_at,dy_top from work where author_id=? and status='ok' order by (pin_at>0 OR dy_top=1) DESC, pin_at DESC, ${order}`).all(aid);
const tl = d.prepare(`select CAST(strftime('%Y', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) y,
 CAST(strftime('%m', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) m, COUNT(*) n
 from work where author_id=? and status='ok' and COALESCE(NULLIF(dy_create_time,0),created_at)>0 group by y,m order by y desc,m desc`).all(aid);
let cum = 0;
for (const t of tl) {
  // actual first index for this month
  const first = rows.findIndex((r) => {
    const ts = r.dy_create_time || r.created_at; const dt = new Date(ts);
    return dt.getFullYear() === t.y && dt.getMonth() + 1 === t.m;
  });
  console.log(t.y + '-' + t.m, 'n', t.n, 'cum', cum, 'actual', first, 'diff', first - cum);
  cum += t.n;
}
