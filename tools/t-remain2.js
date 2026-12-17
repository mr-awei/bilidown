const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const r = d.prepare("select name, length(sec_uid) l from author where pin_synced_at is null order by l desc").all();
console.log('remaining', r.length, 'no-sec', r.filter(x=>!x.l).length);
console.log(r.filter(x=>!x.l).map(x=>x.name).join(' | '));
