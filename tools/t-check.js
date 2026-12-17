const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare('select count(*) n, sum(dy_create_time>0) has, sum(pin_at>0) pins, sum(dy_top>0) tops from work').get());
console.log(d.prepare('select id,created_at,dy_create_time from work where dy_create_time>0 limit 3').all());
console.log(d.prepare("select sql from sqlite_master where name='work_fts'").get());
