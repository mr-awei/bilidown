const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare('select name,sec_uid,length(sec_uid) l from author where pin_synced_at is null and length(sec_uid)>0 limit 5').all());
console.log(d.prepare('select count(*) n from author where pin_synced_at is null').get());
