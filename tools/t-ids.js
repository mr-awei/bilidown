const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const name = process.argv[2] || '刘香桃';
const a = d.prepare('select id from author where name=?').get(name);
const ids = d.prepare("select douyin_id from work where author_id=? and douyin_id<>'' order by mtime desc limit 8").all(a.id).map((x) => x.douyin_id);
console.log(JSON.stringify(ids));
