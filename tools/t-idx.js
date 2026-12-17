const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const name = process.argv[2] || '青子吃不胖';
const a = d.prepare('select id,sec_uid from author where name=?').get(name);
const ids = d.prepare("select douyin_id from work where author_id=? and douyin_id<>'' order by mtime desc limit 3").all(a.id).map((x) => x.douyin_id);
console.log(JSON.stringify({ sec: a.sec_uid, ids }));
