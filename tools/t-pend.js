const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const rows = d.prepare("select id,name,sec_uid from author where pin_synced_at is null and sec_uid is not null and sec_uid<>'' limit 5").all();
console.log(JSON.stringify(rows));
