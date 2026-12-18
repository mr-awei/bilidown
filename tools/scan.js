'use strict';

// 命令行扫描（npm run scan）：不启动窗口，直接复用 Library
// 默认增量；npm run scan:full 走全量重建
const fs = require('node:fs');
const path = require('node:path');
const { Library } = require('../src/main/library');
const { Config } = require('../src/main/config');

const DATA_DIR = process.env.BILIDOWN_DATA_DIR || path.join(__dirname, '..', 'data');
const mode = process.argv.includes('--full') ? 'full' : 'incremental';

(async () => {
  const cfg = new Config(DATA_DIR);
  const lib = new Library(DATA_DIR, { sourceRoot: cfg.get('sourceRoot', '') });
  if (!lib.sourceRoot || !fs.existsSync(lib.sourceRoot)) {
    console.error('素材根目录不存在：' + (lib.sourceRoot || '未设置'));
    console.error('请先在软件设置页选择素材目录，或设置环境变量 BILIDOWN_SOURCE_ROOT。');
    lib.close();
    process.exitCode = 1;
    return;
  }
  console.log(`扫描模式：${mode}\n根目录：${lib.sourceRoot}`);
  const t0 = Date.now();
  const stats = await lib.scan((p) => {
    if (p.phase === 'done') return;
    if (p.current) process.stdout.write(`\r[${p.phase}] ${p.current} · 作者 ${p.authors} · 作品 ${p.works}        `);
  }, { incremental: mode === 'incremental' });
  process.stdout.write('\n');
  console.log(`完成：${stats.authors} 作者 / ${stats.works} 视频 / ${stats.albums} 图集，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  lib.close();
})().catch((e) => {
  console.error('扫描失败：', e.message);
  process.exitCode = 1;
});
