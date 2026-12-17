const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
try { d.exec('ALTER TABLE author ADD COLUMN pin_synced_at INTEGER'); } catch { }
d.exec("update author set pin_synced_at=strftime('%s','now')*1000 where exists(select 1 from work where work.author_id=author.id and work.dy_top=1)");
console.log(d.prepare('select count(*) n from author where pin_synced_at is not null').get());
console.log(d.prepare("select count(*) n from author where pin_synced_at is null").get());
