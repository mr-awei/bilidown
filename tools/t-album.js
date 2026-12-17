const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('data/library.db');
console.log(d.prepare("select id,author_name,title,music_state from work where kind='album' and (music_state='gone' or music_state='nomusic' or music_state is null) limit 5").all());
console.log(d.prepare("select music_state,count(*) n from work where kind='album' group by 1").all());
