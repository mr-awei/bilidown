const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
const mins = Number(process.argv[2] || 120);
const since = Date.now() - mins * 60000;
const rows = d.prepare('select id,name,pin_synced_at from author where pin_synced_at > ?').all(since);
for (const r of rows) d.prepare('update author set pin_synced_at=NULL where id=?').run(r.id);
console.log('reset', rows.length, rows.map((r) => r.name).join(' | '));
