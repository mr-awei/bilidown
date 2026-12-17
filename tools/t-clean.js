const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const id = 'import:E:/idy/data/_drop/拖入测试作者';
const rows = d.prepare("select id, author_id from work where id like 'import:%拖入测试作者%'").all();
console.log(rows);
for (const r of rows) {
  d.prepare('delete from work where id=?').run(r.id);
  d.prepare('delete from author where id=?').run(r.author_id);
}
d.exec("insert into work_fts(work_fts) values('rebuild')");
console.log('ok');
