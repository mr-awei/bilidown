const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const rows = d.prepare('select id,name,sec_uid from author where pin_synced_at is not null and sec_uid is not null order by pin_synced_at desc limit 5').all();
console.log(JSON.stringify(rows.map((r) => ({ n: r.name, s: r.sec_uid }))));
