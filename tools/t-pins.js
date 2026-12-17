const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare("select count(*) total, sum(length(sec_uid)>0) has_sec from author").get());
console.log(d.prepare('select count(*) tops, count(distinct author_id) au from work where dy_top=1').get());
console.log(d.prepare('select name, length(sec_uid) sec, work_count from author order by work_count desc limit 12').all());
