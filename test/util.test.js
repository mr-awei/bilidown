'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

process.env.BILIDOWN_DATA_DIR = process.env.BILIDOWN_DATA_DIR || path.join(__dirname, '..', 'data');

const { Library, parseName, cleanTitle, idOf, isInside, collapseWorkParts, visionMetrics, computeSlimPlan } = require('../src/main/library');
const { isTopOf } = require('../src/main/bilibili');

test('parseName 识别稿件 ID 与标题', () => {
  assert.deepEqual(parseName('7585769948145290536_你好世界.mp4'), { id: '7585769948145290536', title: '你好世界' });
  assert.deepEqual(parseName('7585769948145290536.mp4'), { id: '7585769948145290536', title: '' });
  assert.deepEqual(parseName('随手拍.mp4'), { id: '', title: '随手拍' });
});

test('cleanTitle 去掉纯数字前缀', () => {
  assert.equal(cleanTitle('7585769948145290536_标题'), '标题');
  assert.equal(cleanTitle('7585769948145290536'), '7585769948145290536');
});

test('isTopOf 兼容多种置顶字段', () => {
  assert.equal(isTopOf({ is_top: 1 }), 1);
  assert.equal(isTopOf({ is_top: '1' }), 1);
  assert.equal(isTopOf({ is_top_aweme: true }), 1);
  assert.equal(isTopOf({ isTop: 1 }), 1);
  assert.equal(isTopOf({ label_text: '置顶' }), 1);
  assert.equal(isTopOf({ is_top: 0 }), 0);
  assert.equal(isTopOf(null), 0);
});

test('idOf 稳定且 16 位', () => {
  assert.equal(idOf('author:abc'), idOf('author:abc'));
  assert.equal(idOf('author:abc').length, 16);
});

test('isInside 防越界', () => {
  assert.equal(isInside('F:\\root', 'F:\\root\\a\\b.mp4'), true);
  assert.equal(isInside('F:\\root', 'F:\\other\\b.mp4'), false);
});

test('标题中的控制字符不能进入文件名', () => {
  const title = '好不容易逛个超市，跳个舞吧！\bRing Ring Ring 听到你说嗨！';
  const base = Library.fileBase({ desc: title, createTime: 0 }, 'BV1fv411A7FR', { descLen: 88 });
  const safe = Library.safeName(title);
  assert.equal(/[\x00-\x1f\x7f]/.test(base), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(safe), false);
  assert.equal(base, 'BV1fv411A7FR_好不容易逛个超市，跳个舞吧！ Ring Ring Ring 听到你说嗨！');
});

test('collapseWorkParts 按稿件合并分P并保留最小分P作代表', () => {
  const rows = [
    { id: 'p2', douyinId: 'BV1', partNo: 2, title: 'T_P2' },
    { id: 'solo', douyinId: '', partNo: 0, title: 'Solo' },
    { id: 'p1', douyinId: 'BV1', partNo: 1, title: 'T_P1' },
    { id: 'p3', douyinId: 'BV1', partNo: 3, title: 'T_P3' },
  ];
  const out = collapseWorkParts(rows);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'p1');
  assert.equal(out[0].partCount, 3);
  assert.deepEqual(out[0].partIds, ['p2', 'p1', 'p3']);
  assert.equal(out[1].id, 'solo');
  assert.equal(out[1].partIds, undefined);
});

test('listWorks 分页前按稿件聚合，同一视频的多分P只出现一张卡片', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bili-parts-'));
  const lib = new Library(dir);
  const base = {
    author_id: 'a1', author_name: 'UP', kind: 'video', rel_path: 'UP/1.mp4', abs_path: 'F:/UP/1.mp4',
    created_at: 1000, status: 'ok',
  };
  const ins = lib.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,filename,rel_path,abs_path,created_at,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [id, pno] of [['p1', 1], ['p2', 2], ['p3', 3], ['s1', 0]]) {
    ins.run(id, base.author_id, base.author_name, pno ? 'BV1' : '', base.kind,
      pno ? `标题 P${pno} 分P名_P${pno}` : '单P', `BV1_标题 P${pno} 分P名_P${pno}.mp4`,
      base.rel_path, base.abs_path, base.created_at, base.status);
  }
  const all = lib.listWorks({ limit: 1, offset: 0 });
  assert.equal(all.length, 1);
  assert.equal(all[0].partCount, 3);
  assert.equal(all[0].partIds.length, 3);
  const second = lib.listWorks({ limit: 1, offset: 1 });
  assert.equal(second.length, 1);
  assert.equal(second[0].id, 's1');
  lib.db.close();
  require('node:fs').rmSync(dir, { recursive: true, force: true });
});

test('storageStats 汇总总占用、磁盘剩余、作者存储与时长排行', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-stats-'));
  const dataDir = path.join(root, 'data');
  const sourceRoot = path.join(root, 'lib');
  fs.mkdirSync(dataDir); fs.mkdirSync(sourceRoot);
  const lib = new Library(dataDir, { sourceRoot });
  lib.db.prepare('INSERT INTO author(id,name,dir_rel) VALUES(?,?,?)').run('a1', '甲', '甲');
  lib.db.prepare('INSERT INTO author(id,name,dir_rel) VALUES(?,?,?)').run('a2', '乙', '乙');
  const ins = lib.db.prepare(`INSERT INTO work(id,author_id,author_name,kind,title,rel_path,abs_path,size,duration_ms,width,height,year,created_at,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('w1', 'a1', '旧名甲', 'video', '大文件', '甲/1.mp4', 'x', 4000, 7200000, 3840, 2160, 2025, 1766500000000, 'ok');
  ins.run('w2', 'a1', '旧名甲', 'video', '短', '甲/2.mp4', 'x', 1000, 60000, 1920, 1080, 2025, 1766500000000, 'ok');
  ins.run('w3', 'a2', '乙', 'video', '长', '乙/1.mp4', 'x', 2000, 9000000, 1280, 720, 2024, 1766500000000, 'ok');
  ins.run('w4', 'a2', '乙', 'video', '回收站', '乙/2.mp4', 'x', 9999, 1000, 1920, 1080, 2024, 1766500000000, 'trash');
  const s = await lib.storageStats(true);
  assert.equal(s.total.n, 3);
  assert.equal(s.total.bytes, 7000);
  assert.equal(s.total.durationMs, 16260000);
  assert.equal(s.byAuthor[0].id, 'a1');
  assert.equal(s.byAuthor[0].name, '甲');          // 取 author 表最新昵称
  assert.equal(s.byAuthor[0].bytes, 5000);
  assert.equal(s.byDuration[0].id, 'a2');          // 乙时长最多
  assert.equal(s.byDuration[0].durationMs, 9000000);
  assert.equal(s.byCount[0].n, 2);
  assert.equal(s.byResolution.find((r) => r.bucket === '4K 及以上').n, 1);
  assert.equal(s.trash.n, 1);
  assert.ok(s.disk && s.disk.total > 0 && s.disk.free >= 0);
  assert.ok(s.app && s.app.total >= 0 && s.app.cache);
  lib.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('storageStats 无损空间：缓存可删统计', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-slim-'));
  const dataDir = path.join(root, 'data');
  const sourceRoot = path.join(root, 'lib');
  fs.mkdirSync(dataDir); fs.mkdirSync(sourceRoot);
  const lib = new Library(dataDir, { sourceRoot });
  fs.writeFileSync(path.join(dataDir, 'cache', 'thumbs', 'w1.jpg'), Buffer.alloc(1024));
  const s = await lib.storageStats(true);
  assert.equal(s.slim.cache.thumbs, 1024);
  assert.ok(s.slim.cacheTotal >= 1024);
  assert.equal(s.slim.downgrade, undefined); // 降档不再用估算，改走 slim:plan 的 B站真实流
  lib.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('visionMetrics：人眼 60 ppd 极限与观看距离换算', () => {
  // 27 英寸 16:9 屏幕高 ≈ 33.6cm，110cm 观看距离：垂直视角 ≈ 17.4°，1080P ≈ 62 ppd ≥ 60，4K ≈ 124 ppd
  const v = visionMetrics(27, 110);
  assert.ok(Math.abs(v.screenHeightCm - 33.6) < 0.2);
  assert.ok(v.ppdAt['1080'] >= 60 && v.ppdAt['1080'] < 66);
  assert.ok(v.ppdAt['2160'] > 115);
  // 27 英寸 @ 60cm：1080P 只有 ~34 ppd，低于 60 ppd，不应推荐 4K→1080P
  const close = visionMetrics(27, 60);
  assert.ok(close.ppdAt['1080'] < 60 && close.ppdAt['2160'] > 60);
  // 55 英寸电视 @ 350cm：720P ≥ 60 ppd，480P < 60 ppd
  const tv = visionMetrics(55, 350);
  assert.ok(tv.ppdAt['720'] >= 60 && tv.ppdAt['480'] < 60);
});

test('computeSlimPlan：按 B站真实流带宽与人眼 ppd 计算降档，而不是估算码率', () => {
  const MB = 1024 * 1024;
  const works = [
    { id: 'w1', title: '4K 视频', height: 2160, width: 3840, size: 120 * MB, durationMs: 300000, qualityId: 120, authorName: 'UP' },
    { id: 'w2', title: '1080P 高码率', height: 1080, width: 1920, size: 100 * MB, durationMs: 300000, qualityId: 112, authorName: 'UP' },
  ];
  const probes = new Map([
    ['w1', { ok: true, audioBandwidth: 128000, streams: [
      { id: 120, height: 2160, width: 3840, bandwidth: 24000000, codecs: 'avc1.640033' },
      { id: 80, height: 1080, width: 1920, bandwidth: 1800000, codecs: 'avc1.640028' },
      { id: 64, height: 720, width: 1280, bandwidth: 800000, codecs: 'avc1.64001f' },
      { id: 80, height: 1080, width: 1920, bandwidth: 1200000, codecs: 'av01.0.08M.08' }, // 同档 AV1 更低码率，不选（优先 AVC）
    ] }],
    ['w2', { ok: true, audioBandwidth: 128000, streams: [
      { id: 112, height: 1080, width: 1920, bandwidth: 5500000, codecs: 'avc1.640028' },
      { id: 80, height: 1080, width: 1920, bandwidth: 1600000, codecs: 'avc1.640028' },
    ] }],
  ]);
  // 27″ @ 110cm：1080P ≈ 62 ppd ≥ 60；720P ≈ 41 ppd < 60 → w1 只降到 1080P
  const plan = computeSlimPlan(works, probes, { screenIn: 27, distCm: 110 });
  assert.equal(plan.count, 2);
  const d1 = plan.items.find((x) => x.id === 'w1');
  assert.equal(d1.targetQn, 80);
  assert.equal(d1.targetBandwidth, 1800000); // 取 B站真实流码率 1.8Mbps，不是估算
  assert.equal(d1.targetBytes, Math.round((1800000 + 128000) * 300 / 8));
  assert.equal(d1.save, 120 * MB - d1.targetBytes);
  assert.equal(d1.reason, 'resolution');
  assert.ok(d1.targetPpd >= 60);
  const d2 = plan.items.find((x) => x.id === 'w2');
  assert.equal(d2.reason, 'bitrate');
  assert.equal(d2.targetQn, 80);
  assert.equal(d2.targetBytes, Math.round((1600000 + 128000) * 300 / 8));
  // 同样数据，27″ @ 60cm：1080P ≈ 34 ppd < 60 → 4K 不再推荐降分辨率；w2 同分辨率降码率不受分辨率影响
  const near = computeSlimPlan(works, probes, { screenIn: 27, distCm: 60 });
  assert.equal(near.items.some((x) => x.id === 'w1'), false);
  assert.equal(near.skippedPoorPpd, 1);
  // 55″ @ 350cm：720P ≈ 64 ppd ≥ 60 → 4K 可直接降到 B站真实 720P 流，省更多
  const tv = computeSlimPlan(works, probes, { screenIn: 55, distCm: 350 });
  const d1tv = tv.items.find((x) => x.id === 'w1');
  assert.equal(d1tv.targetQn, 64);
  assert.equal(d1tv.targetBandwidth, 800000);
});

test('collect_decision 区分手动跳下载与主动不下载，并支持清除跳过', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dec-'));
  const lib = new Library(dir);
  const insStg = lib.db.prepare(`INSERT INTO staged_work(id,author_id,author_name,bvid,title,updated_at) VALUES(?,?,?,?,?,?)`);
  insStg.run('s1', 'a1', 'UP', 'b1', '1', 1);
  insStg.run('s2', 'a1', 'UP', 'b2', '2', 2);
  insStg.run('s3', 'a1', 'UP', 'b3', '3', 3);
  lib.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,rel_path,abs_path,status) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run('w3', 'a1', 'UP', 'b3', 'video', '3', 'a/3.mp4', 'x', 'ok');
  assert.equal(lib.stagedExists('a1', 'b1'), true);
  assert.equal(lib.stagedExists('a1', 'b2'), true);
  // 只勾选 b1：b1 记为手动下载，b2 记为主动不下载，b3 本地已有不记跳过
  const dec = lib.markStagedSelection('a1', ['b1']);
  assert.deepEqual(dec, { manual: 1, skipped: 1 });
  const list = lib.stagedList({ authorId: 'a1', limit: 10 });
  const by = Object.fromEntries(list.map((x) => [x.bvid, x]));
  assert.equal(by.b1.manual, true);
  assert.equal(by.b1.skipped, false);
  assert.equal(by.b2.skipped, true);
  assert.equal(by.b2.manual, false);
  assert.equal(by.b3.skipped, false);
  // 手动下载 b2：升级为 manual 且清除 skip
  lib.markCollectManual('a1', 'b2');
  const m = lib.collectDecisionMap('a1');
  assert.ok(m.get('b2').manualAt > 0);
  assert.equal(m.get('b2').skipAt, 0);
  assert.ok(lib.stagedStats('a1').decidedAt > 0);
  // 全量补漏包含跳过时清除 b1 的手动状态？“主动不下载”由 skip 控制
  lib.markStagedSelection('a1', []);
  assert.equal(lib.collectDecisionMap('a1').get('b2').skipAt > 0, true);
  lib.clearCollectSkip('a1', 'b2');
  assert.equal(lib.collectDecisionMap('a1').get('b2').skipAt, 0);
  lib.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collect_decision 边界：重复勾选升级 manual、取消勾选重记 skip、本地已有永不 skip、作者隔离与重开持久化', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dec2-'));
  let lib = new Library(dir);
  const ins = lib.db.prepare(`INSERT INTO staged_work(id,author_id,author_name,bvid,title,updated_at) VALUES(?,?,?,?,?,?)`);
  for (const [a, ids] of [['a1', ['b1', 'b2', 'b3', 'b4']], ['a2', ['b1']]]) {
    for (const bv of ids) ins.run(`stg:${a}:${bv}`, a, 'UP' + a, bv, bv, Date.now());
  }
  const insWork = lib.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,rel_path,abs_path,status) VALUES(?,?,?,?,?,?,?,?,?)`);
  insWork.run('w-b3-a1', 'a1', 'UPa1', 'b3', 'video', '3', 'a/3.mp4', 'x', 'ok');
  insWork.run('w-b1-a2', 'a2', 'UPa2', 'b1', 'video', '1', 'a/1.mp4', 'x', 'ok');

  // a1：选了 b1/b3（b3 本地已有），b2/b4 未选 → b2/b4 skip；b1 manual；b3 local 不记 skip
  assert.deepEqual(lib.markStagedSelection('a1', ['b1', 'b3']), { manual: 1, skipped: 2 });
  // a2：不选任何项 → b1 本地已有，不记 skip
  assert.deepEqual(lib.markStagedSelection('a2', []), { manual: 0, skipped: 0 });
  assert.equal(lib.collectDecisionMap('a2').get('b1'), undefined);

  let m = lib.collectDecisionMap('a1');
  assert.ok(m.get('b1').manualAt > 0 && m.get('b1').skipAt === 0);
  assert.ok(m.get('b2').skipAt > 0 && m.get('b2').manualAt === 0);
  assert.ok(m.get('b4').skipAt > 0 && m.get('b4').manualAt === 0);
  assert.equal(m.has('b3'), false); // 本地已有不写决策记录

  // 全量补漏「包含主动不下载」：清 skip 后 b2 变回无决策，后续可重新纳入
  lib.clearCollectSkip('a1', 'b2');
  assert.equal(lib.collectDecisionMap('a1').get('b2').skipAt, 0);

  // 再次未勾选：b2 重新 skip；手动 markCollectManual 升级为 manual 并清 skip
  assert.equal(lib.markStagedSelection('a1', ['b1']).skipped, 2); // b2、b4
  lib.markCollectManual('a1', 'b2');
  m = lib.collectDecisionMap('a1');
  assert.ok(m.get('b2').manualAt > 0 && m.get('b2').skipAt === 0);

  // clearSkip 不清 manual_at
  lib.markStagedSelection('a1', ['b1']); // b2 有 manual 但未勾选，重新 skip？
  lib.clearCollectSkip('a1', 'b2');
  assert.ok(lib.collectDecisionMap('a1').get('b2').manualAt > 0);
  assert.equal(lib.collectDecisionMap('a1').get('b2').skipAt, 0);

  // stagedList 带 manual/skipped 标记，本地 b3 有 localId/localCount
  const list = lib.stagedList({ authorId: 'a1', limit: 10 });
  const by = Object.fromEntries(list.map((x) => [x.bvid, x]));
  assert.equal(by.b1.manual, true);
  assert.equal(by.b2.manual, true);
  assert.equal(by.b2.skipped, false);
  assert.equal(by.b4.skipped, true);
  assert.ok(by.b3.localId);
  assert.equal(by.b3.localCount, 1);
  assert.ok(lib.stagedStats('a1').decidedAt > 0);
  assert.equal(lib.stagedStats('a2').decidedAt, 0);

  // 关闭重开数据库：表与决策持久化
  lib.db.close();
  lib = new Library(dir);
  const m2 = lib.collectDecisionMap('a1');
  assert.ok(m2.get('b1').manualAt > 0);
  assert.ok(m2.get('b4').skipAt > 0);
  lib.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collect_decision 选中的本地已有项会清除历史 skip', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dec3-'));
  const lib = new Library(dir);
  lib.db.prepare(`INSERT INTO staged_work(id,author_id,author_name,bvid,title,updated_at) VALUES(?,?,?,?,?,?)`)
    .run('s1', 'a1', 'UP', 'b1', '1', 1);
  lib.markStagedSelection('a1', []); // 未选 → skip
  assert.ok(lib.collectDecisionMap('a1').get('b1').skipAt > 0);
  // 文件稍后下载完成入库，再次勾选它（本地已有）→ 清 skip
  lib.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,rel_path,abs_path,status) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run('w1', 'a1', 'UP', 'b1', 'video', '1', 'a/1.mp4', 'x', 'ok');
  assert.deepEqual(lib.markStagedSelection('a1', ['b1']), { manual: 0, skipped: 0 });
  assert.equal(lib.collectDecisionMap('a1').get('b1').skipAt, 0);
  lib.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
