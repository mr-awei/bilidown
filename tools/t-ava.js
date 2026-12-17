const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const d = new DatabaseSync('data/library.db');
const rows = d.prepare('select id,name,avatar_path,sec_uid from author').all();
const miss = rows.filter((r) => !r.avatar_path || !fs.existsSync(r.avatar_path));
console.log('total', rows.length, 'missing', miss.length, 'missingWithSec', miss.filter((r) => r.sec_uid).length);
console.log(miss.slice(0, 12).map((r) => r.name).join(' | '));
