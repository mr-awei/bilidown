const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync(':memory:');
d.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='trigram')");
d.exec("INSERT INTO t VALUES('护花使者粤语歌')");
for (const q of ['护花使', '粤语歌', '护花', '使者']) {
  try { console.log(q, JSON.stringify(d.prepare("SELECT x FROM t WHERE t MATCH ?").all('"' + q + '"'))); } catch (e) { console.log(q, 'ERR', e.message); }
}
