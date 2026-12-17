const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
try { d.exec('ALTER TABLE author ADD COLUMN pin_synced_at INTEGER'); } catch { }
const dups = d.prepare("select sec_uid,count(*) n from author where length(sec_uid)>0 group by sec_uid having n>1").all();
console.log('dup groups', dups);
for (const g of dups) {
  const rows = d.prepare('select id,name from author where sec_uid=?').all(g.sec_uid);
  console.log(rows.map((r) => r.name).join(' / '));
  d.prepare('update author set sec_uid=null, pin_synced_at=null where sec_uid=?').run(g.sec_uid);
}
console.log(d.prepare('select count(*) n from author where pin_synced_at is null').get());
