const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare('select id,name,sec_uid from author where length(sec_uid)>0 limit 5').all());
console.log(d.prepare("select id,author_name,douyin_id from work where author_name='幺妹儿吖' and douyin_id<>'' limit 2").all());
