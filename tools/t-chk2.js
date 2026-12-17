const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
for (const n of ['小星星', '何香蓓Betty']) {
  const a = d.prepare('select id,name,sec_uid,pin_synced_at from author where name=?').get(n);
  console.log(n, a.id, a.sec_uid ? 'sec' : 'nosec', a.pin_synced_at ? 'synced' : 'pending');
}
console.log('synced', d.prepare('select count(*) n from author where pin_synced_at is not null').get().n);
console.log('tops', d.prepare('select count(*) n from work where dy_top=1').get().n);
