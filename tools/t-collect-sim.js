'use strict';
// 批量采集下载落地自测：mock electron.net.fetch，验证目录/命名/ID 与 scan 完全一致
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') {
    return {
      net: {
        fetch: async () => new Response(Buffer.from('FAKE-MEDIA-BYTES-0123456789'), { status: 200 }),
      },
    };
  }
  return origLoad.call(this, req, ...rest);
};
const { Library } = require('../src/main/library');

(async () => {
  const base = path.join(__dirname, '..', 'data', '_sim-collect');
  fs.rmSync(base, { recursive: true, force: true });
  const dataDir = path.join(base, 'data');
  const sourceRoot = path.join(base, 'media');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sourceRoot, { recursive: true });
  const lib = new Library(dataDir, { sourceRoot });
  const ct = new Date(2026, 10, 5, 12, 30, 0).getTime();
  const common = { createTime: ct, nickname: '测试作者', musicUrl: 'https://x/m.mp3', coverUrl: 'https://x/c.jpg' };
  const opts = { dirRel: '测试作者/2026年/第4季度', tpl: '%ID_%Desc', descLen: 20, strip: true, setFileTime: true, year: 2026, quarter: 4, music: true, cover: true };

  const v = await lib.downloadAweme({ ...common, awemeId: '7603908267895387569', desc: '#测试话题 @张三 这是一个很长的文案用来验证截断长度是否正确处理以及去符号功能是否生效啦啦啦', durationMs: 15000, videoUrl: 'https://x/v.mp4', width: 720, height: 1280 }, () => { }, opts);
  console.log('video ->', path.relative(sourceRoot, v.file), 'exists', fs.existsSync(v.file));
  const vd = new Date(v.file ? fs.statSync(v.file).mtimeMs : 0);
  console.log('  mtime matches createTime:', Math.abs(vd.getTime() - ct) < 2000, vd.toLocaleString());
  console.log('  mp3 beside:', fs.readdirSync(path.dirname(v.file)).filter((n) => n.endsWith('.mp3')));
  console.log('  cover:', v.workId, fs.existsSync(path.join(dataDir, 'cache', 'covers', '7603908267895387569.jpg')));

  const a = await lib.downloadAweme({ ...common, awemeId: '7600801227198895562', desc: '图集测试 来聚相散', durationMs: 0, imageUrls: ['https://x/1.jpg', 'https://x/2.jpg'] }, () => { }, opts);
  console.log('album ->', path.relative(sourceRoot, a.file), fs.readdirSync(a.file));
  console.log('  album workId:', a.workId);

  // 根目录（不分年季）旧行为
  const v2 = await lib.downloadAweme({ ...common, awemeId: '7590624028256329658', desc: '根目录视频', durationMs: 9000, videoUrl: 'https://x/v.mp4' }, () => { }, {});
  const a2 = await lib.downloadAweme({ ...common, awemeId: '7591309005072100593', desc: '根目录图集', durationMs: 0, imageUrls: ['https://x/1.jpg'] }, () => { }, {});
  console.log('root video ->', path.relative(sourceRoot, v2.file), 'root album ->', path.relative(sourceRoot, a2.file));

  // 模拟重启后增量全量扫描：ID 必须和下载写入的一致，不能多出重复作品
  lib.close();
  const lib2 = new Library(dataDir, { sourceRoot });
  const before = lib2.db.prepare('SELECT id,douyin_id,kind,rel_path,year,quarter FROM work ORDER BY douyin_id').all();
  await lib2.scan(() => { }, { deep: true });
  const after = lib2.db.prepare('SELECT id,douyin_id,kind,rel_path,year,quarter FROM work ORDER BY douyin_id').all();
  console.log('before scan works:', before.length, 'after scan works:', after.length);
  console.log('download ids:'); for (const r of before) console.log('   ', r.kind, r.douyin_id, r.rel_path, 'y' + r.year, 'q' + r.quarter);
  console.log('scan ids:'); for (const r of after) console.log('   ', r.kind, r.douyin_id, r.rel_path, 'y' + r.year, 'q' + r.quarter);
  const bIds = new Set(before.map((r) => r.id));
  const same = after.length === before.length && after.every((r) => bIds.has(r.id));
  const douyinIds = new Set(after.map((r) => r.douyin_id));
  console.log('ids identical after rescan:', same, '| distinct douyin_id:', douyinIds.size, '| mixes:', lib2.db.prepare('SELECT COUNT(*) n FROM mix').get().n);
  lib2.close();
  fs.rmSync(base, { recursive: true, force: true });
})().catch((e) => { console.error('FAIL', e); process.exit(1); });