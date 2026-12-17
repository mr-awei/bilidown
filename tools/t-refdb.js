const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('F:/抖音工具x64/dy.db', { readOnly: true });
const t = d.prepare("select name,sql from sqlite_master where type='table'").all();
for (const r of t) console.log('##', r.name, '\n', String(r.sql).replace(/\s+/g,' ').slice(0,900));
for (const r of t) { try { console.log(r.name, d.prepare('select count(*) n from "'+r.name+'"').get().n); } catch(e){} }
