const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare("select name,douyin_id,dy_nickname,last_aweme_id,sec_uid from author where name in ('何香蓓Betty','小星星','幺妹儿吖')").all());
