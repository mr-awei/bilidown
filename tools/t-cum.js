const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const aid = '3886fd89a8941b6a';
const rows = d.prepare(`select CAST(strftime('%Y', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) y,
 CAST(strftime('%m', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) m, COUNT(*) n,
 SUM(CASE WHEN pin_at>0 OR dy_top=1 THEN 1 ELSE 0 END) pins
 from work where author_id=? and status='ok' and COALESCE(NULLIF(dy_create_time,0),created_at)>0 group by y,m order by y desc,m desc`).all(aid);
let cum = 0;
for (const r of rows) { console.log(r.y + '-' + r.m, 'n', r.n, 'pins', r.pins, 'cum', cum); cum += Number(r.n) - Number(r.pins); }
console.log('total', cum);
