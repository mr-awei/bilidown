'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Readable } = require('node:stream');
const { logError } = require('./log');

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function electronNet() { try { return require('electron').net; } catch { return null; } }

// 抽帧用的 ffmpeg：先认常见安装位置，最后才交给 PATH，免得打包版从快捷方式启动时找不到
let ffmpegBin = '';
function ffmpegBinPath() {
  if (ffmpegBin) return ffmpegBin;
  const cands = [process.env.BILIDOWN_FFMPEG, 'D:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\ffmpeg\\bin\\ffmpeg.exe'];
  for (const c of cands) {
    if (c && fs.existsSync(c)) { ffmpegBin = c; return ffmpegBin; }
  }
  ffmpegBin = 'ffmpeg';
  return ffmpegBin;
}

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.flv', '.ts', '.m2ts', '.m4v']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.heic']);
// 默认值只作为兜底，真实根目录来自 data/config.json
const DEFAULT_SOURCE_ROOT = process.env.BILI_SOURCE_ROOT || 'F:\\Bilibili工具x64\\作品\\作者作品';
const SOURCE_ROOT = DEFAULT_SOURCE_ROOT;
function isInside(root, file) {
  const r = path.resolve(root).toLowerCase();
  const f = path.resolve(file).toLowerCase();
  return f.startsWith(r + path.sep) || f === r;
}

function idOf(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}
function normAuthorKey(s) {
  return String(s || '').replace(/[\s_\-·.．（）()\u{1F300}-\u{1FAFF}]/gu, '').toLowerCase();
}

// 目录指纹：递归收集所有子目录的 mtime（只 readdir + stat 目录，不碰文件内容）。
// 只比UP主根目录 mtime 的话，往「合集 / 年份」子目录里加文件是看不出来的。
async function dirSignature(dir) {
  const parts = [];
  const walk = async (d, rel, depth) => {
    let es;
    try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (!e.isDirectory()) continue;
      const p = path.join(d, e.name);
      let m = 0;
      try { m = (await fsp.stat(p)).mtimeMs; } catch { }
      parts.push(rel + '/' + e.name + ':' + Math.round(m));
      if (depth < 3) await walk(p, rel + '/' + e.name, depth + 1);
    }
  };
  await walk(dir, '', 0);
  let rm = 0;
  try { rm = (await fsp.stat(dir)).mtimeMs; } catch { }
  parts.push('@' + Math.round(rm));
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

// 大文件分片复制：逐块 await，主进程事件循环不会被整块 copyFile 占满
async function copyThrottled(src, dst, onProgress) {
  const CHUNK = 4 * 1024 * 1024;
  const total = (await fsp.stat(src)).size;
  let done = 0;
  const rs = fs.createReadStream(src, { highWaterMark: CHUNK });
  const ws = fs.createWriteStream(dst);
  await new Promise((resolve, reject) => {
    rs.on('data', (buf) => {
      done += buf.length;
      if (onProgress) onProgress(Math.min(100, Math.round(done / Math.max(1, total) * 100)));
    });
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
  return total;
}

function isSqliteFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(16);
      fs.readSync(fd, buf, 0, 16, 0);
      return buf.toString('utf8', 0, 15) === 'SQLite format 3';
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function q(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

class Library {
  constructor(dataDir, opts = {}) {
    this.dataDir = dataDir;
    this.sourceRoot = String(opts.sourceRoot || DEFAULT_SOURCE_ROOT).trim();
    this.thumbDir = path.join(dataDir, 'cache', 'thumbs');
    this.avatarDir = path.join(dataDir, 'cache', 'avatars');
    this.dbPath = path.join(dataDir, 'library.db');
    fs.mkdirSync(this.thumbDir, { recursive: true });
    fs.mkdirSync(this.avatarDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.thumbQueue = [];
    this.thumbQueueLow = [];
    this.thumbRunning = 0;
    this.thumbWaiters = new Map();
    this.thumbDyTried = new Set();   // 本次进程里试过B站封面的视频，避免反复走网络
    this.thumbFailed = new Map();    // 抽帧失败的视频 → 失败时间，短时间内不再重试
    this.feeds = new Map();
    this.scanProgress = null;
    this.scanning = false;
    this.backingUp = false;
    this.storageCache = null;
    this.initSchema();
    this.autoPrune();
  }

  // 历史与扫描记录只增不减：启动时做一次保留，别等用户手动清理
  autoPrune() {
    const last = Number(this.meta('prune_at') || 0);
    if (last && Date.now() - last < 24 * 3600 * 1000) return null;
    const r = this.pruneLogs();
    this.meta('prune_at', Date.now());
    return r;
  }

  pruneLogs({ scans = 50, watch = 3000 } = {}) {
    const out = { scans: 0, watch: 0, trash: 0 };
    try {
      out.scans = this.db.prepare(`DELETE FROM scan_run WHERE id NOT IN
        (SELECT id FROM scan_run ORDER BY started_at DESC LIMIT ?)`).run(scans).changes;
      out.watch = this.db.prepare(`DELETE FROM watch WHERE work_id NOT IN
        (SELECT work_id FROM watch ORDER BY updated_at DESC LIMIT ?)`).run(watch).changes;
      // 回收站只保留 30 天，超期清掉索引记录（磁盘文件不动）
      out.trash = this.purgeTrash(30).n;
    } catch (e) { logError('pruneLogs', e); }
    return out;
  }

  // 老库平滑升级：补列，不重建
  ensureColumns(table, cols) {
    const have = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of cols) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }

  initSchema() {
    const db = this.db;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -65536;
      PRAGMA mmap_size = 2147483648;

      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS author(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, dir_rel TEXT NOT NULL UNIQUE,
        avatar_path TEXT, uid TEXT, douyin_id TEXT, signature TEXT,
        work_count INTEGER DEFAULT 0, like_count INTEGER DEFAULT 0,
        follower_count INTEGER DEFAULT 0, following_count INTEGER DEFAULT 0,
        last_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS ix_author_name ON author(name);

      CREATE TABLE IF NOT EXISTS mix(
        id TEXT PRIMARY KEY, author_id TEXT NOT NULL, title TEXT NOT NULL,
        dir_rel TEXT NOT NULL, cover_path TEXT, item_count INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS work(
        id TEXT PRIMARY KEY, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
        douyin_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, filename TEXT,
        rel_path TEXT NOT NULL, abs_path TEXT NOT NULL, size INTEGER DEFAULT 0,
        mtime INTEGER, duration_ms INTEGER, width INTEGER, height INTEGER,
        cover_path TEXT, mix_id TEXT, year INTEGER, quarter INTEGER,
        created_at INTEGER, status TEXT DEFAULT 'ok'
      );
      CREATE INDEX IF NOT EXISTS ix_work_author_time ON work(author_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_work_time ON work(created_at DESC, id);
      CREATE INDEX IF NOT EXISTS ix_work_title ON work(title);
      CREATE INDEX IF NOT EXISTS ix_work_douyin ON work(douyin_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS work_fts USING fts5(
        title, author_name, filename, dy_desc, content='work', content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS comment(
        id TEXT PRIMARY KEY, work_id TEXT NOT NULL, user_name TEXT,
        text TEXT NOT NULL, like_count INTEGER DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_comment_work ON comment(work_id, created_at);

      CREATE TABLE IF NOT EXISTS fav(work_id TEXT PRIMARY KEY, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS watch(
        work_id TEXT PRIMARY KEY, pos_ms INTEGER DEFAULT 0, dur_ms INTEGER DEFAULT 0,
        updated_at INTEGER, finished INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS like_state(work_id TEXT PRIMARY KEY, liked INTEGER DEFAULT 1, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS scan_run(
        id INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT, started_at INTEGER,
        finished_at INTEGER, files INTEGER, works INTEGER, authors INTEGER, status TEXT
      );

      CREATE TABLE IF NOT EXISTS collection(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT DEFAULT 'collection', created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS collection_item(
        collection_id TEXT NOT NULL, work_id TEXT NOT NULL, added_at INTEGER,
        PRIMARY KEY(collection_id, work_id)
      );
      -- UP主身份变更审计：MID / B站号 / 昵称的每次写入留痕，出事可回溯
      CREATE TABLE IF NOT EXISTS author_audit(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, author_id TEXT, author_name TEXT,
        action TEXT, field TEXT, old_value TEXT, new_value TEXT, source TEXT, result TEXT, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_author_audit ON author_audit(author_id, at DESC);
      -- 仅采集模式：只存UP主空间列表的元数据，不落视频文件；用户在采集列表里勾选后再下载
      CREATE TABLE IF NOT EXISTS staged_work(
        id TEXT PRIMARY KEY, author_id TEXT NOT NULL, author_name TEXT,
        bvid TEXT NOT NULL, cid INTEGER DEFAULT 0, title TEXT, cover_url TEXT,
        duration_ms INTEGER DEFAULT 0, create_time INTEGER DEFAULT 0,
        plays INTEGER DEFAULT 0, updated_at INTEGER,
        UNIQUE(author_id, bvid)
      );
      CREATE INDEX IF NOT EXISTS ix_staged_author_time ON staged_work(author_id, create_time DESC);
      -- 采集人工决策：区分“手动跳着下载”与“采集顺序覆盖”，并记录用户在采集列表里主动不下载的视频
      CREATE TABLE IF NOT EXISTS collect_decision(
        author_id TEXT NOT NULL, bvid TEXT NOT NULL,
        manual_at INTEGER DEFAULT 0, skip_at INTEGER DEFAULT 0,
        PRIMARY KEY(author_id, bvid)
      );
      -- 降档核算缓存：B站 playurl 当前账号实际返回的 DASH 视频流（真实 bandwidth）与音轨码率
      CREATE TABLE IF NOT EXISTS stream_probe(
        work_id TEXT PRIMARY KEY, bvid TEXT, cid INTEGER DEFAULT 0, at INTEGER,
        ok INTEGER DEFAULT 0, error TEXT, streams TEXT, audio_bw INTEGER DEFAULT 0
      );
    `);

    this.ensureColumns('author', [
      ['sec_uid', 'TEXT'], ['dy_nickname', 'TEXT'], ['dy_signature', 'TEXT'],
      ['dy_work_count', 'INTEGER DEFAULT 0'], ['dy_like_count', 'INTEGER DEFAULT 0'],
      ['dy_follower_count', 'INTEGER DEFAULT 0'], ['dy_following_count', 'INTEGER DEFAULT 0'],
      ['avatar_url', 'TEXT'], ['last_aweme_id', 'TEXT'], ['dy_synced_at', 'INTEGER'],
      ['subscribed', 'INTEGER DEFAULT 0'], ['dy_new_count', 'INTEGER DEFAULT 0'], ['pin_work_id', 'TEXT'],
      ['pin_synced_at', 'INTEGER'], ['hidden', 'INTEGER DEFAULT 0'], ['collect_removed', 'INTEGER DEFAULT 0'], ['collect_dismissed', 'INTEGER DEFAULT 0'], ['auto_download', 'INTEGER DEFAULT 0'],
      ['blocked', 'INTEGER DEFAULT 0'], ['alias', 'TEXT']
    ]);
    this.ensureColumns('work', [
      ['dy_desc', 'TEXT'], ['dy_likes', 'INTEGER DEFAULT 0'], ['dy_comments', 'INTEGER DEFAULT 0'],
      ['dy_collects', 'INTEGER DEFAULT 0'], ['dy_shares', 'INTEGER DEFAULT 0'], ['dy_plays', 'INTEGER DEFAULT 0'],
      ['dy_cover_url', 'TEXT'], ['dy_duration_ms', 'INTEGER DEFAULT 0'], ['dy_synced_at', 'INTEGER'],
      ['cover_from', 'TEXT'], ['dy_checked', 'INTEGER'],
      ['shown_at', 'INTEGER'], ['shown_count', 'INTEGER DEFAULT 0'], ['dy_top', 'INTEGER DEFAULT 0'],
      ['pin_at', 'INTEGER DEFAULT 0'], ['dy_create_time', 'INTEGER DEFAULT 0'],
      // 回收站：软删除只改状态，30 天后由 autoPrune 清理磁盘引用
      ['trashed_at', 'INTEGER'], ['video_url', 'TEXT'],
      ['quality_id', 'INTEGER DEFAULT 0'], ['audio_codec', 'TEXT']
    ]);
    // B站合集同步：source=bili 的合集不是目录扫描产物，dir_rel 允许为空，另存远程 ID/封面/总数
    this.ensureColumns('mix', [
      ['source', "TEXT DEFAULT 'dir'"], ['bili_kind', 'TEXT'], ['bili_id', 'TEXT'],
      ['cover_url', 'TEXT'], ['description', 'TEXT'], ['remote_total', 'INTEGER DEFAULT 0'], ['synced_at', 'INTEGER DEFAULT 0'],
    ]);
    // FTS 老表没有 dy_desc 列，重建一次（trigram 分词，3 字以上中文可直接 MATCH）
    let fts = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='work_fts'").get();
    if (fts && !String(fts.sql).includes('dy_desc')) {
      this.db.exec("DROP TABLE IF EXISTS work_fts");
      this.db.exec(`CREATE VIRTUAL TABLE work_fts USING fts5(title, author_name, filename, dy_desc, content='work', content_rowid='rowid', tokenize='trigram')`);
      this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')");
    }
    // FTS 索引必须跟着 work 表自动同步；之前没有触发器、也没在启动时校验，
    // 索引一直是空的（docsize=0），导致所有 3 字以上搜索都「找到 0 条视频」
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS work_ai AFTER INSERT ON work BEGIN
        INSERT INTO work_fts(rowid,title,author_name,filename,dy_desc) VALUES (new.rowid,new.title,new.author_name,new.filename,new.dy_desc);
      END;
      CREATE TRIGGER IF NOT EXISTS work_ad AFTER DELETE ON work BEGIN
        INSERT INTO work_fts(work_fts,rowid,title,author_name,filename,dy_desc) VALUES('delete',old.rowid,old.title,old.author_name,old.filename,old.dy_desc);
      END;
      CREATE TRIGGER IF NOT EXISTS work_au AFTER UPDATE OF title,author_name,filename,dy_desc ON work BEGIN
        INSERT INTO work_fts(work_fts,rowid,title,author_name,filename,dy_desc) VALUES('delete',old.rowid,old.title,old.author_name,old.filename,old.dy_desc);
        INSERT INTO work_fts(rowid,title,author_name,filename,dy_desc) VALUES (new.rowid,new.title,new.author_name,new.filename,new.dy_desc);
      END;
    `);
    try {
      const nWork = this.db.prepare('SELECT COUNT(*) n FROM work').get().n;
      const nFts = this.db.prepare('SELECT COUNT(*) n FROM work_fts_docsize').get().n;
      if (nWork !== nFts) this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')");
    } catch { try { this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')"); } catch { } }
    // 旧的单条 pin_work_id 迁移成本地置顶标记（新逻辑用 work.pin_at，每位UP主最多 10 条）
    this.db.exec("UPDATE work SET pin_at=1 WHERE pin_at=0 AND id IN (SELECT pin_work_id FROM author WHERE pin_work_id IS NOT NULL AND pin_work_id<>'')");
    // 纯数字文件名标题没有意义，清掉（一次性，代价很小）
    this.db.exec("UPDATE work SET title='' WHERE length(title)>0 AND title NOT GLOB '*[^0-9]*'");
  }

  meta(key, value) {
    if (value === undefined) {
      const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
      return row ? row.value : null;
    }
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
    return value;
  }

  stats() {
    const one = (sql) => this.db.prepare(sql).get().n;
    return {
      authors: one('SELECT COUNT(*) n FROM author WHERE COALESCE(hidden,0)=0'),
      works: one("SELECT COUNT(*) n FROM work WHERE kind='video' AND status='ok'"),
      mixes: one('SELECT COUNT(*) n FROM mix'),
      comments: one('SELECT COUNT(*) n FROM comment'),
      favs: one('SELECT COUNT(*) n FROM fav'),
      trash: one("SELECT COUNT(*) n FROM work WHERE status='trash'"),
      missing: one("SELECT COUNT(*) n FROM work WHERE status='missing'"),
      bytes: this.db.prepare("SELECT COALESCE(SUM(size),0) s FROM work WHERE status='ok'").get().s,
      root: this.sourceRoot,
      rootExists: !!(this.sourceRoot && fs.existsSync(this.sourceRoot)),
      lastScan: this.meta('last_scan'),
      lastReconcile: this.meta('last_reconcile'),
      dbPath: this.dbPath
    };
  }

  // UP主/合集的条数是缓存列，增量扫描和下载不会全量重算，久了必然对不上。
  // 统一按 work 表现状回算，显示层也可以直接查，不再信过期缓存。
  refreshCounts() {
    this.db.exec(`UPDATE author SET work_count=(
      SELECT COUNT(*) FROM work w WHERE w.author_id=author.id AND w.status='ok')`);
    this.db.exec(`UPDATE mix SET item_count=(
      SELECT COUNT(*) FROM work w WHERE w.mix_id=mix.id AND w.status='ok')`);
    this.storageCache = null;
    this._playableCache = null;
  }

  // “本地已有”只算真正完整可播放的文件：DB 状态 ok + 文件存在 + 非 0 字节 + 大小和入库时一致 + 音视频扩展名。
  // 扫描/建库/半截文件都不能算本地已有（之前采集页把“本轮已扫”当成本地数，虚高严重）。
  playableWorkCounts() {
    const now = Date.now();
    if (this._playableCache && now - this._playableCache.at < 1500) return this._playableCache.map;
    const map = new Map();
    let rows = [];
    try { rows = this.db.prepare("SELECT author_id, abs_path, size FROM work WHERE status='ok'").all(); } catch { rows = []; }
    for (const r of rows) {
      const p = String(r.abs_path || '');
      if (!r.author_id || !p) continue;
      if (!/\.(mp4|mkv|flv|webm|mov|m4v|ts|m4a|mp3|aac|flac|wav|ogg)$/i.test(p)) continue;
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size <= 0) continue;
        if (Number(r.size) > 0 && Number(r.size) !== st.size) continue;   // 文件被截断/正在写入/与索引不一致
      } catch { continue; }
      map.set(r.author_id, (map.get(r.author_id) || 0) + 1);
    }
    this._playableCache = { at: now, map };
    return map;
  }

  // 单个 UP 主的可播放本地作品数：下载完成一条就回算一次，采集页本地数即时增长
  playableAuthorCount(authorId) {
    if (!authorId) return 0;
    let rows = [];
    try { rows = this.db.prepare("SELECT abs_path, size FROM work WHERE author_id=? AND status='ok'").all(authorId); } catch { return 0; }
    let n = 0;
    for (const r of rows) {
      const p = String(r.abs_path || '');
      if (!p || !/\.(mp4|mkv|flv|webm|mov|m4v|ts|m4a|mp3|aac|flac|wav|ogg)$/i.test(p)) continue;
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size <= 0) continue;
        if (Number(r.size) > 0 && Number(r.size) !== st.size) continue;
        n++;
      } catch { }
    }
    return n;
  }

  authorWorkCount(id) {
    return this.db.prepare("SELECT COUNT(*) n FROM work WHERE author_id=? AND status='ok'").get(id).n;
  }

  mixItemCount(id) {
    return this.db.prepare("SELECT COUNT(*) n FROM work WHERE mix_id=? AND status='ok'").get(id).n;
  }

  // incremental=true 时按「目录指纹」跳过；deep=true 时强制遍历全部文件，用于校验原地覆盖
  async scan(onProgress = () => {}, { incremental = false, deep = false } = {}) {
    this.scanStop = false;
    this.scanning = true;
    const started = Date.now();
    if (!this.sourceRoot) throw new Error('尚未设置素材根目录');
    if (!fs.existsSync(this.sourceRoot)) throw new Error('素材根目录不存在：' + this.sourceRoot);
    // 上次扫描如果是被强杀/关机打断的，会留下 running 记录，先结掉，避免体检页一直报「上次扫描中断」
    try {
      this.db.prepare("UPDATE scan_run SET status='aborted', finished_at=? WHERE status='running'").run(started);
    } catch { }
    const run = this.db.prepare('INSERT INTO scan_run(root,started_at,status) VALUES(?,?,?)').run(this.sourceRoot, started, 'running');
    const runId = run.lastInsertRowid;
    const emit = (p) => {
      this.scanProgress = p;
      try { onProgress(p); } catch { }
    };
    let files = 0;
    try {
      const authors = [];
      const works = [];
      const mixes = [];
      // 指纹没变 / 扫描被打断的UP主：只登记「保留」，不重写行。
      // 之前这些UP主会把整批视频再写一遍（5.7 万行），增量扫描等于全量，WAL 也一直涨。
      const keep = { authors: new Set(), mixes: new Set() };
      let carriedWorks = 0;
      const prevSigs = incremental ? (() => { try { return JSON.parse(this.meta('author_sigs') || '{}'); } catch { return {}; } })() : {};
      const sigs = {};
      // 用户在界面上删掉的UP主不再自动收录（文件还在，但已被明确隐藏）
      // 按目录相对路径记隐藏，避免「同名UP主」在点赞/收藏分组里被连带隐藏
      const hiddenNames = new Set(this.db.prepare('SELECT dir_rel,name FROM author WHERE COALESCE(hidden,0)=1').all().map((r) => r.dir_rel || r.name));

      const rootEntries = await fsp.readdir(this.sourceRoot, { withFileTypes: true });
      // 「我的点赞 / 我的收藏」按普通UP主目录处理：下载直接落这一层，不再套一层UP主目录
      const entries = rootEntries
        .filter((e) => e.isDirectory())
        .map((e) => ({ name: e.name, dir: path.join(this.sourceRoot, e.name), key: e.name }));
      const totalDirs = entries.length;
      let doneDirs = 0;
      let stopped = false;
      emit({ phase: 'start', done: 0, total: totalDirs, percent: 0, incremental });
      for (const ae of entries) {
        const authorName = ae.name;
        const relPrefix = '';        // 保留变量名，ID 公式与历史库完全一致
        const authorKey = ae.key;
        if (hiddenNames.has(authorKey)) continue;
        const authorDir = ae.dir;
        const sig = await dirSignature(authorDir);
        sigs[authorKey] = sig;
        doneDirs++;
        // 取消后不再遍历，但把未处理UP主从库里原样带回，避免整体重建时丢UP主
        if (this.scanStop) {
          stopped = true;
          const n = this.carryAuthor(keep, relPrefix + authorName);
          if (n > 0) { carriedWorks += n; files += n; }
          continue;
        }
        if (incremental && !deep && prevSigs[authorKey] && prevSigs[authorKey] === sig) {
          const n = this.carryAuthor(keep, relPrefix + authorName);
          if (n >= 0) {
            carriedWorks += n;
            files += n;
            emit({ phase: 'skip', authors: keep.authors.size + authors.length, works: carriedWorks + works.length, current: authorName, done: doneDirs, total: totalDirs, percent: Math.round(doneDirs / Math.max(1, totalDirs) * 100) });
            continue;
          }
        }
        const info = await this.readAuthorInfo(path.join(authorDir, '作者信息.txt'));
        const avatar = await this.pickFile(authorDir, ['作者头像.jpg', '作者头像.png', 'avatar.jpg']);
        const authorId = idOf('author:' + relPrefix + authorName);
        let authorLastAt = 0;

        const walk = async (dir, rel, ctx) => {
          if (this.scanStop) return;   // 目录内部也响应取消，大UP主目录不会卡住取消操作
          let entries;
          try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
          const directVideos = [];
          for (const e of entries) {
            if (e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())) directVideos.push(e.name);
          }

          for (const v of directVideos) {
            const vRel = path.join(rel, v);
            const vId = idOf('video:' + relPrefix + vRel);
            const st = await fsp.stat(path.join(dir, v)).catch(() => null);
            const meta = parseName(v);
            const t = st ? st.mtimeMs : Date.now();
            authorLastAt = Math.max(authorLastAt, t);
            works.push({
              id: vId, author_id: authorId, author_name: authorName, douyin_id: meta.id,
              kind: 'video', title: meta.title, filename: v, rel_path: relPrefix + vRel,
              abs_path: path.join(dir, v), size: st ? st.size : 0, mtime: t,
              duration_ms: 0, width: 0, height: 0, cover_path: null, mix_id: ctx.mixId || null,
              year: ctx.year || 0, quarter: ctx.quarter || 0, created_at: t, status: 'ok'
            });
            files++;
          }

          for (const e of entries) {
            if (!e.isDirectory()) continue;
            const name = e.name;
            const subRel = path.join(rel, name);
            const year = (name.match(/^(\d{4})年/) || [])[1];
            const quarter = (name.match(/第(\d)季度/) || [])[1];
            if (year) {
              await walk(path.join(dir, name), subRel, { ...ctx, year: Number(year), quarter: Number(quarter || 0) });
            } else if (quarter) {
              await walk(path.join(dir, name), subRel, { ...ctx, quarter: Number(quarter) });
            } else if (path.dirname(rel) === '' && !ctx.isYear) {
              // UP主根下的非年份目录 = 合集
              const mixId = idOf('mix:' + relPrefix + authorName + '/' + subRel);
              mixes.push({ id: mixId, author_id: authorId, title: name, dir_rel: subRel, cover_path: null, item_count: 0 });
              await walk(path.join(dir, name), subRel, { ...ctx, mixId, isYear: false });
            } else {
              await walk(path.join(dir, name), subRel, ctx);
            }
          }
        };

        // UP主根：年份目录按年/季度下钻；非年份目录作为合集
        const authorEntries = await fsp.readdir(authorDir, { withFileTypes: true });
        for (const e of authorEntries) {
          if (e.isDirectory()) {
            const name = e.name;
            const year = (name.match(/^(\d{4})年/) || [])[1];
            if (year) {
              await walk(path.join(authorDir, name), name, { year: Number(year), quarter: 0, isYear: true });
            } else if (name !== '作者头像.jpg') {
              const mixId = idOf('mix:' + relPrefix + authorName + '/' + name);
              mixes.push({ id: mixId, author_id: authorId, title: name, dir_rel: name, cover_path: null, item_count: 0 });
              await walk(path.join(authorDir, name), name, { mixId, isYear: false });
            }
          } else {
            const ext = path.extname(e.name).toLowerCase();
            if (VIDEO_EXT.has(ext)) {
              const st = await fsp.stat(path.join(authorDir, e.name)).catch(() => null);
              const meta = parseName(e.name);
              const t = st ? st.mtimeMs : Date.now();
              authorLastAt = Math.max(authorLastAt, t);
              works.push({
                id: idOf('video:' + relPrefix + authorName + '/' + e.name), author_id: authorId, author_name: authorName,
                douyin_id: meta.id, kind: 'video', title: meta.title, filename: e.name,
                rel_path: relPrefix + e.name, abs_path: path.join(authorDir, e.name), size: st ? st.size : 0,
                mtime: t, duration_ms: 0, width: 0, height: 0, cover_path: null, mix_id: null,
                year: 0, quarter: 0, created_at: t, status: 'ok'
              });
              files++;
            }
          }
        }
        authors.push({
          id: authorId, name: authorName, dir_rel: relPrefix + authorName, avatar_path: avatar,
          uid: info['作者UID'] || '', douyin_id: info['作者B站号'] || '', signature: info['签名'] || '',
          work_count: 0, like_count: Number(info['获赞数'] || 0),
          follower_count: Number(info['粉丝数'] || 0), following_count: Number(info['关注数'] || 0),
          sec_uid: info['作者MID'] || info['作者SEC_UID'] || '', avatar_url: info['头像地址'] || '',
          dy_work_count: Number(info['作品数'] || 0), last_aweme_id: info['最后作品ID'] || '',
          last_at: authorLastAt
        });
        if (this.scanStop) stopped = true;
        emit({ phase: 'scan', authors: authors.length, works: works.length, current: authorName, done: doneDirs, total: totalDirs, percent: Math.round(doneDirs / Math.max(1, totalDirs) * 100) });
      }

      const deduped = [];
      const byId = new Map();
      for (const w of works) {
        const prev = byId.get(w.id);
        if (prev) {
          if (prev.rel_path === w.rel_path) continue;
          w.id = idOf(w.id + ':' + w.rel_path);
        }
        byId.set(w.id, w);
        deduped.push(w);
      }
      const mixSeen = new Set();
      for (let i = mixes.length - 1; i >= 0; i--) {
        if (mixSeen.has(mixes[i].id)) mixes.splice(i, 1); else mixSeen.add(mixes[i].id);
      }
      works.length = 0;
      works.push(...deduped);
      // 增量扫描且目录全没变：一行都不用写，直接收尾（原来是重刷 5 万多行）
      const nothingChanged = !authors.length && !works.length && !mixes.length && keep.authors.size > 0;
      if (!nothingChanged) {
        // 写库阶段可能几秒到几十秒，必须给进度，否则界面看着就是「卡在 100%」
        await this.writeAll(authors, works, mixes, (done, total) => {
          emit({ phase: 'write', done, total, percent: total ? Math.round(done / total * 100) : 0, current: '写入索引' });
        }, keep);
      }
      this.meta('needs_rescan', '0');
      this.db.prepare("UPDATE scan_run SET finished_at=?,files=?,works=?,authors=?,status='ok' WHERE id=?")
        .run(Date.now(), files, works.length, authors.length, runId);
      this.meta('last_scan', new Date().toISOString());
      this.meta('source_root', this.sourceRoot);
      this.meta('author_sigs', JSON.stringify(sigs));
      this.meta('author_mtimes', JSON.stringify(sigs)); // 兼容老版本字段
      emit({ phase: 'done', authors: authors.length, works: works.length, incremental, deep, stopped, done: doneDirs, total: totalDirs, percent: 100 });
      return { ...this.stats(), stopped, deep, incremental };
    } catch (err) {
      this.db.prepare("UPDATE scan_run SET finished_at=?,status='error' WHERE id=?").run(Date.now(), runId);
      logError('scan', err);
      throw err;
    } finally {
      this.scanStop = false;
      this.scanning = false;
    }
  }

  // 用「插入或更新 + 保留表」代替「整表删除后重插」：
  // 中途失败最多留下多余数据（不会变成空库），因此可以按批提交并让出事件循环，
  // 几万条视频也不会把主进程卡住几秒。
  async writeAll(authors, works, mixes, onProgress = () => {}, keep = null) {
    const db = this.db;
    const totalRows = Math.max(1, authors.length + works.length);
    let wroteRows = 0;
    const rwIds = new Set(works.map((w) => w.id));
    // 重扫会清表，订阅状态要保住；顺手算出本次新增量给订阅UP主
    const subs = new Map(db.prepare('SELECT id,subscribed,dy_new_count FROM author WHERE subscribed=1').all().map((a) => [a.id, a]));
    // 重扫会 DELETE author，B站侧补来的头像缓存 / MID / 同步时间必须原样带回去，否则每扫一次就丢一次
    const oldAuthors = new Map(db.prepare('SELECT * FROM author').all().map((a) => [a.id, a]));
    const prevScan = Date.parse(this.meta('last_scan') || '') || 0;
    const newBy = new Map();
    if (prevScan) for (const w of works) if ((w.created_at || 0) > prevScan) newBy.set(w.author_id, (newBy.get(w.author_id) || 0) + 1);
    // B站置顶与UP主手动置顶同样不能被重扫清掉
    const tops = db.prepare("SELECT douyin_id FROM work WHERE dy_top=1 AND douyin_id<>''").all().map((r) => r.douyin_id);
    const pins = db.prepare('SELECT id,pin_at FROM work WHERE pin_at>0').all();
    // B站真实发布时间/置顶一样要跨重扫保留
    const dates = db.prepare('SELECT id,dy_create_time FROM work WHERE dy_create_time>0').all();
    // 已进回收站的视频重扫不复活：文件还在，但用户已经删过
    const trashed = new Set(db.prepare("SELECT id FROM work WHERE status='trash'").all().map((r) => r.id));
    db.exec('CREATE TEMP TABLE IF NOT EXISTS keep_work(id TEXT PRIMARY KEY)');
    db.exec('CREATE TEMP TABLE IF NOT EXISTS keep_author(id TEXT PRIMARY KEY)');
    db.exec('CREATE TEMP TABLE IF NOT EXISTS keep_mix(id TEXT PRIMARY KEY)');
    db.exec('DELETE FROM keep_work; DELETE FROM keep_author; DELETE FROM keep_mix;');
    const insKA = db.prepare('INSERT OR IGNORE INTO keep_author(id) VALUES(?)');
    const insKW = db.prepare('INSERT OR IGNORE INTO keep_work(id) VALUES(?)');
    const insKM = db.prepare('INSERT OR IGNORE INTO keep_mix(id) VALUES(?)');
    let batch = 0;
    // 每 800 行提交一次并让出事件循环，UI 不会整段卡死
    const tick = async () => {
      wroteRows++;
      if (++batch % 800 !== 0) return;
      db.exec('COMMIT');
      await new Promise((r) => setImmediate(r));
      db.exec('BEGIN IMMEDIATE');
      // 每 800 行汇报一次写库进度，界面才不会像卡死
      try { onProgress(wroteRows, totalRows); } catch { }
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      // 「原样保留」的UP主：登记到 keep_author（+ 它们的合集），后面的 DELETE 就不会碰它们
      if (keep) {
        for (const id of keep.authors) insKA.run(id);
        for (const id of keep.mixes) insKM.run(id);
      }
      const insA = db.prepare(`INSERT INTO author(id,name,dir_rel,avatar_path,uid,douyin_id,signature,work_count,like_count,follower_count,following_count,sec_uid,avatar_url,dy_work_count,last_aweme_id,last_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, dir_rel=excluded.dir_rel,
          avatar_path=COALESCE(excluded.avatar_path, author.avatar_path),
          uid=COALESCE(NULLIF(excluded.uid,''), author.uid),
          douyin_id=COALESCE(NULLIF(excluded.douyin_id,''), author.douyin_id),
          signature=CASE WHEN excluded.signature<>'' THEN excluded.signature ELSE author.signature END,
          sec_uid=COALESCE(NULLIF(excluded.sec_uid,''), author.sec_uid),
          avatar_url=COALESCE(NULLIF(excluded.avatar_url,''), author.avatar_url),
          work_count=excluded.work_count, like_count=excluded.like_count,
          follower_count=excluded.follower_count, following_count=excluded.following_count,
          dy_work_count=CASE WHEN author.dy_synced_at IS NOT NULL THEN author.dy_work_count ELSE excluded.dy_work_count END,
          last_aweme_id=CASE WHEN author.dy_synced_at IS NOT NULL THEN author.last_aweme_id ELSE excluded.last_aweme_id END,
          last_at=excluded.last_at`);
      const resetDyProfileOnIdentityChange = db.prepare(`UPDATE author
        SET dy_nickname=NULL, dy_signature='', dy_like_count=0, dy_follower_count=0, dy_following_count=0,
          dy_work_count=?, last_aweme_id=?, dy_synced_at=NULL WHERE id=?`);
      for (const a of authors) {
        const o = oldAuthors.get(a.id) || {};
        const avatarPath = a.avatar_path || (o.avatar_path && fs.existsSync(o.avatar_path) ? o.avatar_path : null);
        const nextSec = a.sec_uid || o.sec_uid || '';
        const nextUid = a.uid || o.uid || '';
        const nextDouyinId = a.douyin_id || o.douyin_id || '';
        const secChanged = !!(o.sec_uid && nextSec && o.sec_uid !== nextSec);
        const uidChanged = !!(o.uid && nextUid && String(o.uid) !== String(nextUid));
        const douyinChanged = !!(o.douyin_id && nextDouyinId && String(o.douyin_id) !== String(nextDouyinId));
        const identityChanged = secChanged || uidChanged || douyinChanged;
        insKA.run(a.id);
        insA.run(a.id, a.name, a.dir_rel, avatarPath,
          nextUid, nextDouyinId, a.signature || o.signature || '',
          0, a.like_count || o.like_count || 0, a.follower_count || o.follower_count || 0, a.following_count || o.following_count || 0,
          nextSec, a.avatar_url || o.avatar_url || '',
          a.dy_work_count || o.dy_work_count || 0, a.last_aweme_id || o.last_aweme_id || '', a.last_at);
        if (identityChanged) {
          resetDyProfileOnIdentityChange.run(Number(a.dy_work_count) || 0, a.last_aweme_id || '', a.id);
          this.auditAuthor(a.id, secChanged ? 'rebind-sec' : 'identity-reconcile', {
            field: 'sec_uid|uid|douyin_id',
            old: `${o.sec_uid || ''}|${o.douyin_id || ''}|${o.uid || ''}`,
            next: `${nextSec}|${nextDouyinId}|${nextUid}`,
            source: 'author-info-txt',
            detail: '扫描作者信息.txt 校正身份，并清空上一绑定的B站资料缓存；本地视频不删除。',
          });
        }
        await tick();
      }

      const insW = db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,filename,rel_path,abs_path,size,mtime,duration_ms,width,height,cover_path,mix_id,year,quarter,created_at,status)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET author_id=excluded.author_id, author_name=excluded.author_name,
          douyin_id=excluded.douyin_id, kind=excluded.kind, title=excluded.title, filename=excluded.filename,
          rel_path=excluded.rel_path, abs_path=excluded.abs_path, size=excluded.size, mtime=excluded.mtime,
          duration_ms=CASE WHEN excluded.duration_ms>0 THEN excluded.duration_ms ELSE work.duration_ms END,
          width=CASE WHEN excluded.width>0 THEN excluded.width ELSE work.width END,
          height=CASE WHEN excluded.height>0 THEN excluded.height ELSE work.height END,
          cover_path=COALESCE(work.cover_path, excluded.cover_path), mix_id=excluded.mix_id,
          year=excluded.year, quarter=excluded.quarter, created_at=excluded.created_at, status='ok'`);
      const counts = new Map();
      for (const w of works) {
        insKW.run(w.id);
        // 回收站里的视频只保留索引占位，不再回写成正常视频
        if (trashed.has(w.id)) { counts.set(w.author_id, (counts.get(w.author_id) || 0) + 1); continue; }
        insW.run(w.id, w.author_id, w.author_name, w.douyin_id, w.kind, w.title, w.filename, w.rel_path, w.abs_path, w.size, w.mtime, w.duration_ms, w.width, w.height, w.cover_path, w.mix_id, w.year, w.quarter, w.created_at, w.status);
        counts.set(w.author_id, (counts.get(w.author_id) || 0) + 1);
        await tick();
      }
      const updA = db.prepare('UPDATE author SET work_count=? WHERE id=?');
      for (const [id, n] of counts) updA.run(n, id);
      const subA = db.prepare('UPDATE author SET subscribed=1, dy_new_count=? WHERE id=?');
      for (const [id, a] of subs) if (counts.has(id)) subA.run((a.dy_new_count || 0) + (newBy.get(id) || 0), id);
      // 这两类只可能出现在「本次重写过」的行上（新 id 对不上旧记录），
      // 所以只回填本次扫描到的行，别再对全库几万行空跑一遍 UPDATE
      if (pins.length) {
        const setPin = db.prepare('UPDATE work SET pin_at=? WHERE id=?');
        for (const p of pins) if (rwIds.has(p.id)) setPin.run(p.pin_at, p.id);
      }
      if (tops.length) {
        const setTop = db.prepare('UPDATE work SET dy_top=1 WHERE douyin_id=?');
        for (const t of tops) setTop.run(t);
      }
      if (dates.length) {
        const setDate = db.prepare('UPDATE work SET dy_create_time=? WHERE id=?');
        for (const d of dates) if (rwIds.has(d.id)) setDate.run(d.dy_create_time, d.id);
      }

      const insM = db.prepare(`INSERT INTO mix(id,author_id,title,dir_rel,cover_path,item_count) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET author_id=excluded.author_id, title=excluded.title,
          dir_rel=excluded.dir_rel, item_count=excluded.item_count`);
      const mixCount = new Map();
      for (const w of works) if (w.mix_id) mixCount.set(w.mix_id, (mixCount.get(w.mix_id) || 0) + 1);
      for (const m of mixes) {
        insKM.run(m.id);
        insM.run(m.id, m.author_id, m.title, m.dir_rel, m.cover_path, mixCount.get(m.id) || 0);
      }

      // 清理磁盘上已不存在的记录（回收站里的视频除外）：
      // 整个UP主被跳过时它的视频没进 keep_work，靠 keep_author 兜住，不能当成「文件已删」
      db.exec(`DELETE FROM work WHERE id NOT IN (SELECT id FROM keep_work)
        AND author_id NOT IN (SELECT id FROM keep_author) AND status<>'trash'`);
      // 隐藏/已移出采集列表的UP主不随重扫消失，否则下次扫描会以默认标记重新 INSERT，删了又回来
      db.exec(`DELETE FROM author WHERE id NOT IN (SELECT id FROM keep_author)
        AND COALESCE(hidden,0)=0 AND COALESCE(collect_removed,0)=0 AND COALESCE(collect_dismissed,0)=0`);
      db.exec('DELETE FROM mix WHERE id NOT IN (SELECT id FROM keep_mix) AND author_id NOT IN (SELECT id FROM keep_author)');
      // 增量扫描会跳过未变动的UP主，必须按全库重算一次，否则UP主页继续显示 0
      this.refreshCounts();

      db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')");
      db.exec('COMMIT');
      // 扫描完把 WAL 并回主库：不并的话 -wal 会一直涨（之前积到 30MB+）
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { }
      this.storageCache = null;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { }
      // 半途失败：标记一次全量重扫，数据体检里会提示
      try { this.meta('needs_rescan', '1'); } catch { }
      throw e;
    }
  }

  async readAuthorInfo(file) {
    const out = {};
    let text = '';
    try { text = await fsp.readFile(file, 'utf8'); } catch { return out; }
    let lastKey = null;
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^([^：:]+)[：:](.*)$/);
      if (m) {
        lastKey = m[1].trim();
        out[lastKey] = m[2].trim();
      } else if (lastKey && line.trim()) {
        out[lastKey] = (out[lastKey] ? out[lastKey] + '\n' : '') + line.trim();
      }
    }
    return out;
  }

  authorInfoPath(dirRel) {
    return path.join(this.sourceRoot, String(dirRel || ''), '作者信息.txt');
  }

  formatAuthorInfo(a) {
    const oneLine = (v) => String(v == null ? '' : v).replace(/\s*\r?\n+\s*/g, ' ').trim();
    const num = (...vals) => {
      for (const v of vals) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) return Math.round(n);
      }
      return 0;
    };
    const signature = String(a.dy_signature || a.signature || '').trim();
    return [
      `UP主昵称：${oneLine(a.dy_nickname || a.name)}`,
      `作者MID：${oneLine(a.sec_uid)}`,
      `作者SEC_UID：${oneLine(a.sec_uid)}`,
      `作者UID：${oneLine(a.uid)}`,
      `作者B站号：${oneLine(a.douyin_id)}`,
      `作品数：${num(a.dy_work_count, a.local_work_count)}`,
      `获赞数：${num(a.dy_like_count, a.like_count)}`,
      `粉丝数：${num(a.dy_follower_count, a.follower_count)}`,
      `关注数：${num(a.dy_following_count, a.following_count)}`,
      `头像地址：${oneLine(a.avatar_url)}`,
      `最后作品ID：${oneLine(a.last_aweme_id)}`,
      `签名：${signature}`,
      '',
    ].join('\r\n');
  }

  // 只补不存在或 0 字节的 作者信息.txt，绝不覆盖下载器/用户已有文件。
  writeMissingAuthorInfoFile(authorId) {
    const a = this.db.prepare(`SELECT a.*,
      (SELECT COUNT(*) FROM work w WHERE w.author_id=a.id AND w.status='ok') AS local_work_count
      FROM author a WHERE a.id=?`).get(authorId);
    if (!a) return { skipped: 'author-missing' };
    if (/^(我的点赞|我的收藏)(?:\/|$)/.test(a.dir_rel || '')) return { skipped: 'virtual-group' };
    const dir = path.join(this.sourceRoot, a.dir_rel || a.name);
    if (!isInside(this.sourceRoot, dir)) return { skipped: 'bad-dir' };
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { skipped: 'dir-missing' };
    const file = path.join(dir, '作者信息.txt');
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return { skipped: 'exists', file };
    fs.writeFileSync(file, this.formatAuthorInfo(a), 'utf8');
    if (fs.statSync(file).size <= 0) throw new Error('作者信息.txt 写入为空');
    return { written: true, file };
  }

  backfillAuthorInfoFiles(opt = {}) {
    const rows = this.db.prepare(`SELECT id,name,dir_rel FROM author
      WHERE dir_rel NOT LIKE '我的点赞%' AND dir_rel NOT LIKE '我的收藏%'
      ORDER BY name COLLATE NOCASE`).all();
    const result = { total: rows.length, written: 0, skipped: 0, errors: [] };
    for (const a of rows) {
      try {
        if (opt.dryRun) {
          const file = this.authorInfoPath(a.dir_rel);
          const dir = path.dirname(file);
          const need = fs.existsSync(dir) && (!fs.existsSync(file) || fs.statSync(file).size === 0);
          if (need) result.written++;
          else result.skipped++;
          continue;
        }
        const r = this.writeMissingAuthorInfoFile(a.id);
        if (r.written) result.written++;
        else result.skipped++;
      } catch (e) {
        result.errors.push({ name: a.name, error: e.message });
      }
    }
    return result;
  }

  authorAvatarPath(dirRel, ext = 'jpg') {
    return path.join(this.sourceRoot, String(dirRel || ''), `作者头像.${ext}`);
  }

  // 旧采集工具会在UP主目录放「作者头像.jpg/png」。只补缺失文件，不覆盖用户已有头像。
  saveAvatarToAuthorDir(authorId, sourceFile = '') {
    const a = this.db.prepare('SELECT id,name,dir_rel,avatar_path FROM author WHERE id=?').get(authorId);
    if (!a) return { skipped: 'author-missing' };
    if (/^(我的点赞|我的收藏)(?:\/|$)/.test(a.dir_rel || '')) return { skipped: 'virtual-group' };
    const dir = path.join(this.sourceRoot, a.dir_rel || a.name);
    if (!isInside(this.sourceRoot, dir)) return { skipped: 'bad-dir' };
    const existing = ['作者头像.jpg', '作者头像.png']
      .map((n) => path.join(dir, n))
      .find((f) => fs.existsSync(f) && fs.statSync(f).size > 0);
    if (existing) return { skipped: 'exists', file: existing };

    const cacheFile = path.join(this.avatarDir, a.id + '.jpg');
    const src = [sourceFile, a.avatar_path, cacheFile].find((f) => f && fs.existsSync(f) && fs.statSync(f).size > 0);
    if (!src) return { skipped: 'source-missing' };
    fs.mkdirSync(dir, { recursive: true });
    const target = this.authorAvatarPath(a.dir_rel || a.name, 'jpg');
    fs.copyFileSync(src, target);
    if (!fs.existsSync(target) || fs.statSync(target).size <= 0) throw new Error('作者头像.jpg 写入为空');
    return { written: true, file: target };
  }

  backfillAuthorAvatarFiles(opt = {}) {
    const rows = this.db.prepare(`SELECT id,name,dir_rel,avatar_path FROM author
      WHERE dir_rel NOT LIKE '我的点赞%' AND dir_rel NOT LIKE '我的收藏%'
      ORDER BY name COLLATE NOCASE`).all();
    const result = { total: rows.length, written: 0, skipped: 0, missing: 0, errors: [] };
    for (const a of rows) {
      try {
        if (opt.dryRun) {
          const dir = path.join(this.sourceRoot, a.dir_rel || a.name);
          const has = ['作者头像.jpg', '作者头像.png'].some((n) => {
            const f = path.join(dir, n);
            return fs.existsSync(f) && fs.statSync(f).size > 0;
          });
          if (has) result.skipped++;
          else if ((a.avatar_path && fs.existsSync(a.avatar_path)) || fs.existsSync(path.join(this.avatarDir, a.id + '.jpg'))) result.written++;
          else result.missing++;
          continue;
        }
        const r = this.saveAvatarToAuthorDir(a.id);
        if (r.written) result.written++;
        else if (r.skipped === 'source-missing') result.missing++;
        else result.skipped++;
      } catch (e) {
        result.errors.push({ name: a.name, error: e.message });
      }
    }
    return result;
  }

  // 把「目录指纹没变」的UP主整体标记为保留：只记 ID，不读整行，
  // 扫描结束时这些行原样留在库里（原来会把它们再写一遍，增量扫描等于全量）
  carryAuthor(keep, dirRel) {
    const a = this.db.prepare('SELECT id FROM author WHERE dir_rel=?').get(dirRel);
    if (!a) return -1;                    // 库里没有这个UP主（新目录/清过库）→ 老实走完整扫描
    keep.authors.add(a.id);
    for (const r of this.db.prepare('SELECT id FROM mix WHERE author_id=?').all(a.id)) keep.mixes.add(r.id);
    // 只返回条数用于统计；视频行本身不动，不必把上万个 ID 读出来再写一遍
    return this.db.prepare('SELECT COUNT(*) n FROM work WHERE author_id=?').get(a.id).n;
  }

  cancelScan() {
    this.scanStop = true;
    if (this.scanProgress) this.scanProgress = { ...this.scanProgress, phase: 'cancelling' };
    return true;
  }

  async pickFile(dir, names) {
    for (const n of names) {
      try { await fsp.access(path.join(dir, n)); return path.join(dir, n); } catch { }
    }
    return null;
  }

  listWorks({ offset = 0, limit = 40, sort = 'new', authorId = null, kind = null, mixId = null, res = null, dur = null, year = null, groupParts = true } = {}) {
    const where = ["w.status='ok'"];
    const args = [];
    if (authorId) { where.push('w.author_id=?'); args.push(authorId); }
    if (kind) { where.push('w.kind=?'); args.push(kind); }
    if (mixId) { where.push('w.mix_id=?'); args.push(mixId); }
    addWorkFilters(where, args, { res, dur, year });
    const order = authorId
      ? `(w.pin_at>0 OR w.dy_top=1) DESC, w.pin_at DESC, COALESCE(NULLIF(w.dy_create_time,0),w.created_at) ${sort === 'old' ? 'ASC' : 'DESC'}, w.id`
      : sort === 'hot'
        ? '(COALESCE(w.dy_plays,0) + COALESCE(w.dy_likes,0) * 5 + COALESCE(w.dy_collects,0) * 8) DESC, COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC, w.id'
        : (sort === 'old' ? 'COALESCE(NULLIF(w.dy_create_time,0),w.created_at) ASC, w.id' : 'COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC, w.id');
    let rows;
    if (groupParts) {
      // 在分页前按稿件聚合：同一 BV 的多个本地分P只出一张卡片（取最小分P作代表），
      // 避免同一视频占多个卡片，也避免分P被分页边界拆到两页。
      const key = partGroupKeySql('w');
      const pno = workPartNoSql('w');
      rows = this.db.prepare(`WITH filtered AS (SELECT w.* FROM work w WHERE ${where.join(' AND ')}),
        groups AS (SELECT ${key} AS gkey, COUNT(*) AS part_count, GROUP_CONCAT(w.id) AS part_ids FROM filtered w GROUP BY gkey),
        ranked AS (SELECT w.*, g.part_count AS part_count, g.part_ids AS part_ids,
          ROW_NUMBER() OVER (PARTITION BY ${key}
            ORDER BY (CASE WHEN ${pno}>0 THEN 0 ELSE 1 END), ${pno}, w.id) AS rn
          FROM filtered w JOIN groups g ON g.gkey=${key})
        SELECT w.* FROM ranked w WHERE w.rn=1 ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset);
    } else {
      rows = this.db.prepare(`SELECT w.* FROM work w WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...args, limit, offset);
    }
    return rows.map((w) => {
      const out = { ...mapWork(w), pinned: !!(w.dy_top || w.pin_at > 0), dyTop: !!w.dy_top, userPin: !!w.pin_at };
      if (Number(w.part_count) > 1) {
        out.partCount = Number(w.part_count);
        out.partIds = String(w.part_ids || '').split(',').filter(Boolean);
      }
      return out;
    });
  }

  listFeatured(limit = 40, offset = 0) {
    const rows = this.db.prepare(`
      WITH ranked AS (
        SELECT w.*, ROW_NUMBER() OVER (PARTITION BY w.author_id, ${partGroupKeySql('w')}
          ORDER BY COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC, ${workPartNoSql('w')}, w.id) rn
        FROM work w WHERE w.status='ok'
      )
      SELECT * FROM ranked WHERE rn<=4 ORDER BY COALESCE(NULLIF(dy_create_time,0),created_at) DESC LIMIT ? OFFSET ?`).all(limit, offset);
    return rows.map(mapWork);
  }

  // 首页信息流：每次进入重新洗牌。没展示过的优先，24h 内展示过的、看过（尤其看完的）降权
  startFeed({ mode = 'home', kind = null, limit = 60, res = null, dur = null, year = null } = {}) {
    const wt = `(CASE WHEN h.finished=1 THEN 0.10
                      WHEN h.work_id IS NOT NULL AND h.updated_at > ? THEN 0.45
                      WHEN h.work_id IS NOT NULL THEN 0.9 ELSE 1 END)
                * (CASE WHEN w.shown_count IS NULL OR w.shown_count=0 THEN 1.0
                        WHEN w.shown_at > ? THEN 0.35 ELSE 0.8 END)`;
    const now = Date.now();
    const wtArgs = [now - 72 * 3600 * 1000, now - 24 * 3600 * 1000];
    const where = ["w.status='ok'"];
    const fargs = [];
    if (kind) { where.push('w.kind=?'); fargs.push(kind); }
    addWorkFilters(where, fargs, { res, dur, year });
    let rows;
    if (mode === 'featured') {
      // 注意占位符先后：CTE 里的 WHERE 在 SQL 文本中先于外层 SELECT 的权重表达式
      rows = this.db.prepare(`WITH ranked AS (SELECT w.*, ROW_NUMBER() OVER (PARTITION BY w.author_id ORDER BY COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC) rn
        FROM work w WHERE ${where.join(' AND ')})
        SELECT w.id AS id, ${wt} AS wt FROM ranked w LEFT JOIN watch h ON h.work_id=w.id WHERE w.rn<=4`).all(...fargs, ...wtArgs);
    } else {
      rows = this.db.prepare(`SELECT w.id AS id, w.douyin_id AS douyin_id, w.filename AS filename, ${wt} AS wt FROM work w LEFT JOIN watch h ON h.work_id=w.id
        WHERE ${where.join(' AND ')}`).all(...wtArgs, ...fargs);
    }
    // 首页推荐按稿件去重：同一 BV 的多个分P只留最小分P，避免重复封面/标题刷屏
    const byBv = new Map();
    for (const r of rows) {
      const k = r.douyin_id || ('row:' + r.id);
      const prev = byBv.get(k);
      const pn = workPartNo(r);
      if (!prev || (pn > 0 && (!prev._pn || pn < prev._pn))) {
        r._pn = pn;
        byBv.set(k, r);
      }
    }
    rows = [...byBv.values()];
    const keyed = rows.map((r) => [Math.pow(Math.random(), 1 / Math.max(r.wt, 0.001)), r.id]);
    keyed.sort((a, b) => b[0] - a[0]);
    const feedId = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.feeds.set(feedId, { ids: keyed.map((k) => k[1]), at: now });
    for (const [k, v] of this.feeds) if (this.feeds.size > 6 || now - v.at > 900000) this.feeds.delete(k);
    return { feedId, total: rows.length, items: this.feedPage(feedId, 0, limit) };
  }

  feedPage(feedId, offset = 0, limit = 60) {
    const f = this.feeds.get(feedId);
    if (!f) return [];
    const ids = f.ids.slice(offset, offset + limit);
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM work WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    this.db.prepare(`UPDATE work SET shown_at=?, shown_count=COALESCE(shown_count,0)+1
      WHERE id IN (${ids.map(() => '?').join(',')})`).run(Date.now(), ...ids);
    return ids.map((i) => byId.get(i)).filter(Boolean).map(mapWork);
  }

  getWork(id) {
    const row = this.db.prepare('SELECT * FROM work WHERE id=?').get(id);
    if (!row) return null;
    const work = mapWork(row);
    work.dyTop = !!row.dy_top;
    work.userPin = !!row.pin_at;
    work.pinned = !!(row.dy_top || row.pin_at);
    return work;
  }

  // 同一稿件的全部分 P 本地文件（按 P 序号排序），作品页选集切换本地文件用
  workParts(bvid) {
    const id = String(bvid || '').trim();
    if (!id) return [];
    const rows = this.db.prepare("SELECT * FROM work WHERE douyin_id=? AND status='ok' AND kind='video'").all(id);
    return rows.map(mapWork).sort((a, b) => (Number(a.partNo) || 0) - (Number(b.partNo) || 0) || String(a.filename || '').localeCompare(String(b.filename || '')));
  }

  // UP主库：支持搜索、排序、只看已关注、只看有新视频，并返回真实总数（虚拟分组「我的点赞/我的收藏」不算UP主）
  listAuthors({ offset = 0, limit = 60, q: kw = '', sort = 'recent', subscribedOnly = false, hasNew = false } = {}) {
    const like = '%' + String(kw || '').trim() + '%';
    const where = ["COALESCE(hidden,0)=0", "dir_rel <> '我的点赞'", "dir_rel NOT LIKE '我的点赞/%'", "dir_rel <> '我的收藏'", "dir_rel NOT LIKE '我的收藏/%'"];
    const args = [];
    if (String(kw || '').trim()) { where.push('(name LIKE ? OR dy_nickname LIKE ? OR douyin_id LIKE ? OR sec_uid LIKE ? OR uid LIKE ?)'); args.push(like, like, like, like, like); }
    if (subscribedOnly) where.push('subscribed=1');
    if (hasNew) where.push('dy_new_count>0');
    const order = sort === 'works' ? "(SELECT COUNT(*) FROM work w WHERE w.author_id=author.id AND w.status='ok') DESC, last_at DESC"
      : sort === 'fans' ? 'COALESCE(dy_follower_count,follower_count) DESC, last_at DESC'
        : sort === 'name' ? 'name COLLATE NOCASE ASC'
          : 'last_at DESC';
    const rows = this.db.prepare(`SELECT * FROM author WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, Math.max(1, limit), Math.max(0, offset));
    const counts = this.playableWorkCounts();
    const items = rows.map((a) => ({ ...mapAuthor(a), workCount: counts.get(a.id) || 0 }));
    const total = this.db.prepare(`SELECT COUNT(*) n FROM author WHERE ${where.join(' AND ')}`).get(...args).n;
    return { items, total };
  }

  // 多选采集用：把当前筛选条件下的全部UP主 ID 一次取出来（不受分页限制）
  authorIds({ q: kw = '', sort = 'recent', subscribedOnly = false, hasNew = false, limit = 5000 } = {}) {
    const like = '%' + String(kw || '').trim() + '%';
    const where = ["COALESCE(hidden,0)=0", "dir_rel <> '我的点赞'", "dir_rel NOT LIKE '我的点赞/%'", "dir_rel <> '我的收藏'", "dir_rel NOT LIKE '我的收藏/%'"];
    const args = [];
    if (String(kw || '').trim()) { where.push('(name LIKE ? OR dy_nickname LIKE ? OR douyin_id LIKE ? OR sec_uid LIKE ? OR uid LIKE ?)'); args.push(like, like, like, like, like); }
    if (subscribedOnly) where.push('subscribed=1');
    if (hasNew) where.push('dy_new_count>0');
    const order = sort === 'works' ? "(SELECT COUNT(*) FROM work w WHERE w.author_id=author.id AND w.status='ok') DESC, last_at DESC"
      : sort === 'fans' ? 'COALESCE(dy_follower_count,follower_count) DESC, last_at DESC'
        : sort === 'name' ? 'name COLLATE NOCASE ASC'
          : 'last_at DESC';
    return this.db.prepare(`SELECT id FROM author WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
      .all(...args, Math.max(1, limit)).map((r) => r.id);
  }

  getAuthor(id) {
    const a = this.db.prepare('SELECT * FROM author WHERE id=?').get(id);
    if (!a) return null;
    const mixes = this.db.prepare('SELECT * FROM mix WHERE author_id=?').all(id).map((m) => ({
      id: m.id, authorId: m.author_id, title: m.title, itemCount: this.mixItemCount(m.id), cover: m.cover_path,
      coverUrl: m.cover_url || '', source: m.source || 'dir', biliKind: m.bili_kind || '', biliId: m.bili_id || '',
      description: m.description || '', remoteTotal: Number(m.remote_total) || 0, syncedAt: Number(m.synced_at) || 0,
    })).sort((x, y) => (x.source === 'bili' ? 1 : 0) - (y.source === 'bili' ? 1 : 0) || y.itemCount - x.itemCount);
    // 本人在「本地创建合集」里的合集（和 B站同步合集、本地目录合集完全分开）
    const collections = this.db.prepare(`SELECT c.id, c.name, c.kind, c.created_at,
        (SELECT COUNT(*) FROM collection_item i WHERE i.collection_id=c.id) count,
        (SELECT COUNT(*) FROM collection_item i JOIN work w ON w.id=i.work_id
          WHERE i.collection_id=c.id AND w.status='ok' AND w.author_id=?) authorCount
      FROM collection c WHERE COALESCE(c.kind,'collection')='collection'
      ORDER BY c.created_at DESC`).all(id).filter((c) => c.authorCount > 0)
      .map((c) => ({ id: c.id, name: c.name, kind: 'collection', count: c.count || 0, authorCount: c.authorCount || 0, at: c.created_at }));
    return {
      ...mapAuthor(a),
      workCount: this.authorWorkCount(id),
      pinCount: this.db.prepare("SELECT COUNT(*) c FROM work WHERE author_id=? AND status='ok' AND (pin_at>0 OR dy_top=1)").get(id).c,
      userPinCount: this.db.prepare('SELECT COUNT(*) c FROM work WHERE author_id=? AND status=\'ok\' AND pin_at>0').get(id).c,
      pins: this.db.prepare(`SELECT w.* FROM work w
        WHERE w.author_id=? AND w.status='ok' AND (w.pin_at>0 OR w.dy_top=1)
        ORDER BY w.pin_at DESC, w.dy_top DESC, COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC LIMIT 12`)
        .all(id)
        .map((w) => ({ ...mapWork(w), pinned: true, userPin: !!w.pin_at })),
      mixes,
      collections
    };
  }

  listAllMixes() {
    const rows = this.db.prepare(`SELECT m.*, a.name author_name, a.alias author_alias
      FROM mix m LEFT JOIN author a ON a.id=m.author_id ORDER BY m.synced_at DESC, m.title`).all();
    return rows.map((m) => ({
      id: m.id, authorId: m.author_id, authorName: m.author_alias || m.author_name || '',
      title: m.title, source: m.source || 'dir', biliKind: m.bili_kind || '', biliId: m.bili_id || '',
      itemCount: this.mixItemCount(m.id), remoteTotal: Number(m.remote_total) || 0,
      coverUrl: m.cover_url || '', cover: m.cover_path || '', description: m.description || '', syncedAt: Number(m.synced_at) || 0,
    }));
  }

  getMix(id) {
    const m = this.db.prepare(`SELECT m.*, a.name author_name, a.alias author_alias, a.sec_uid
      FROM mix m LEFT JOIN author a ON a.id=m.author_id WHERE m.id=?`).get(id);
    if (!m) return null;
    return {
      id: m.id, authorId: m.author_id, authorName: m.author_alias || m.author_name || '', title: m.title,
      source: m.source || 'dir', biliKind: m.bili_kind || '', biliId: m.bili_id || '',
      itemCount: this.mixItemCount(m.id), remoteTotal: Number(m.remote_total) || 0,
      coverUrl: m.cover_url || '', cover: m.cover_path || '', description: m.description || '', syncedAt: Number(m.synced_at) || 0,
    };
  }

  // 本地置顶：每位UP主最多 10 条，on=false 取消
  setAuthorPin(authorId, workId, on) {
    const w = this.db.prepare('SELECT id,author_id,pin_at FROM work WHERE id=?').get(workId);
    if (!w || w.author_id !== authorId) return { ok: false, msg: '视频不属于该UP主' };
    const count = this.db.prepare('SELECT COUNT(*) c FROM work WHERE author_id=? AND pin_at>0').get(authorId).c;
    const want = on === undefined ? !w.pin_at : !!on;
    if (want && !w.pin_at && count >= 10) return { ok: false, msg: '每位UP主最多置顶 10 条' };
    this.db.prepare('UPDATE work SET pin_at=? WHERE id=?').run(want ? Date.now() : 0, workId);
    const n = this.db.prepare('SELECT COUNT(*) c FROM work WHERE author_id=? AND pin_at>0').get(authorId).c;
    return { ok: true, pinned: want, count: n };
  }

  // UP主时间线：按月聚合，供右侧时间轴快速跳转（cum 为比该月新的作品数）
  timeline(authorId) {
    const rows = this.db.prepare(`SELECT CAST(strftime('%Y', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) y,
      CAST(strftime('%m', COALESCE(NULLIF(dy_create_time,0),created_at)/1000,'unixepoch','localtime') AS INTEGER) m, COUNT(*) n,
      SUM(CASE WHEN pin_at>0 OR dy_top=1 THEN 1 ELSE 0 END) pins,
      MAX(COALESCE(NULLIF(dy_create_time,0),created_at)) ts
      FROM work WHERE author_id=? AND status='ok' AND COALESCE(NULLIF(dy_create_time,0),created_at)>0
      GROUP BY y,m ORDER BY y DESC,m DESC`).all(authorId);
    let cum = 0;
    return rows.map((r) => { const out = { year: r.y, month: r.m, n: r.n, pins: r.pins, cum, ts: r.ts }; cum += r.n - r.pins; return out; });
  }

  // 分页 + 真实总数 + 排序/过滤，避免「找到 N 条」其实是截断后的条数
  search(text, { offset = 0, limit = 60, kind = null, authorId = null, sort = 'new', only = null } = {}) {
    const s = String(text || '').trim();
    if (!s) return { total: 0, items: [], authors: [], collections: [] };
    const like = '%' + s + '%';
    const order = sort === 'old' ? 'COALESCE(NULLIF(w.dy_create_time,0),w.created_at) ASC'
      : sort === 'like' ? 'w.dy_likes DESC, COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC'
        : sort === 'size' ? 'w.size DESC'
          : 'COALESCE(NULLIF(w.dy_create_time,0),w.created_at) DESC';
    const scope = authorId ? 'AND w.author_id=?' : '';
    const scArgs = authorId ? [authorId] : [];
    const onlySql = only === 'fav' ? "AND EXISTS(SELECT 1 FROM fav f WHERE f.work_id=w.id)"
      : only === 'watched' ? "AND EXISTS(SELECT 1 FROM watch h WHERE h.work_id=w.id)"
        : only === 'pinned' ? 'AND (w.pin_at>0 OR w.dy_top=1)' : '';
    try {
      const likeSql = `(w.title LIKE ? OR w.dy_desc LIKE ? OR w.filename LIKE ? OR w.author_name LIKE ?
        OR EXISTS(SELECT 1 FROM collection_item ci JOIN collection c ON c.id=ci.collection_id
                  WHERE ci.work_id=w.id AND c.name LIKE ?))`;
      const likeArgs = [like, like, like, like, like];
      const run = (matchSql, matchArgs) => {
        const where = `${matchSql} AND w.status='ok' ${kind ? 'AND w.kind=?' : ''} ${scope} ${onlySql}`;
        const args = [...matchArgs, ...(kind ? [kind] : []), ...scArgs];
        const total = this.db.prepare(`SELECT COUNT(DISTINCT ${partGroupKeySql('w')}) n FROM work w WHERE ${where}`).get(...args).n;
        const rows = this.db.prepare(`SELECT w.* FROM work w WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
          .all(...args, Math.max(1, limit), Math.max(0, offset));
        return { total, rows };
      };
      let res;
      // 3 字以上走 FTS5 trigram（标题/简介/文件名/UP主），短词退化 LIKE；
      // FTS 出错或 0 命中时退回 LIKE，索引偶尔没跟上也不会把内容搜没
      if ([...s].length >= 3) {
        try { res = run('w.rowid IN (SELECT rowid FROM work_fts WHERE work_fts MATCH ?)', ['"' + s.replace(/"/g, '""') + '"']); }
        catch { res = run(likeSql, likeArgs); }
        if (!res.total) {
          const fb = run(likeSql, likeArgs);
          if (fb.total) res = fb;
        }
      } else {
        res = run(likeSql, likeArgs);
      }
      const { total, rows } = res;
      const authors = authorId ? [] : this.db.prepare('SELECT * FROM author WHERE (name LIKE ? OR dy_nickname LIKE ? OR sec_uid LIKE ? OR uid LIKE ?) AND COALESCE(hidden,0)=0 LIMIT 12')
        .all(like, like, like, like).map((a) => ({ id: a.id, name: a.name, dyName: a.dy_nickname || '', avatar: a.avatar_path, workCount: this.authorWorkCount(a.id) }));
      const collections = authorId ? [] : this.db.prepare(`SELECT c.id,c.name,c.kind,(SELECT COUNT(*) FROM collection_item i WHERE i.collection_id=c.id) n
        FROM collection c WHERE c.name LIKE ? LIMIT 12`).all(like)
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind, count: c.n }));
      return { total, items: collapseWorkParts(rows.map(mapWork)), authors, collections, offset, limit };
    } catch (e) {
      return { total: 0, items: [], error: e.message, authors: [], collections: [] };
    }
  }

  // DASH 音视频合并：视频流 + 音频流 → 单个 mp4；合并后校验音轨是否真的写入，失败返回 false
  // 只做无损封装（视频流原样拷贝，画质零损失）；音轨复制失败才单独把音频转 AAC 兜底
  // 播放流地址：主地址 + backupUrl + 镜像 CDN 主机替换，任一线路能连通即可
  _streamUrls(list = []) {
    const base = (list || []).filter(Boolean);
    if (!base.length) return base;
    try {
      const b = require('./bilibili').default;
      return b && b.withMirrors ? b.withMirrors(base, 12) : base;
    } catch { return base; }
  }

  async _mergeDash(vFile, aFile, outFile, shouldStop = null) {
    const hasA = !!(aFile && fs.existsSync(aFile) && fs.statSync(aFile).size > 0);
    this._mergeErr = '';
    const run = (args) => new Promise((resolve) => {
      if (shouldStop && shouldStop()) { this._mergeErr = '下载已停止'; return resolve(false); }
      let done = false;
      const finish = (ok) => { if (done) return; done = true; if (stopIv) clearInterval(stopIv); resolve(ok); };
      let stopIv = null;
      const child = execFile(ffmpegBinPath(), args, { timeout: 1800000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, so, se) => {
        const ok = !err && fs.existsSync(outFile) && fs.statSync(outFile).size > 0;
        if (!ok) {
          const tail = String(se || err && err.message || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
          this._mergeErr = tail || (err && err.killed ? 'ffmpeg 超时' : 'ffmpeg 无输出');
        }
        finish(ok);
      });
      // 点「停止」时立即结束 ffmpeg，别让 30 分钟超时的合并把停止按钮卡死
      if (shouldStop) {
        stopIv = setInterval(() => {
          if (!shouldStop()) return;
          this._mergeErr = '下载已停止';
          try { child.kill(); } catch { }
        }, 250);
      }
    });
    const base = ['-y', '-v', 'error', '-i', vFile];
    if (hasA) base.push('-i', aFile);
    // 首选无损拷贝；音轨复制失败再转 AAC 兜底
    const copyArgs = [...base, '-c:v', 'copy'];
    if (hasA) copyArgs.push('-c:a', 'copy', '-map', '0:v:0', '-map', '1:a:0');
    copyArgs.push('-movflags', '+faststart', outFile);
    if (await run(copyArgs) && await this._hasAudio(outFile, hasA)) return true;
    try { fs.rmSync(outFile, { force: true }); } catch { }
    if (!hasA) return false;
    const aacArgs = [...base, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-map', '0:v:0', '-map', '1:a:0', '-movflags', '+faststart', outFile];
    const aacOk = await run(aacArgs) && await this._hasAudio(outFile, true);
    if (!aacOk) { try { fs.rmSync(outFile, { force: true }); } catch { } }
    return aacOk;
  }

  // 用 ffmpeg 读输出文件，确认音频流存在
  _hasAudio(file, need = true) {
    if (!fs.existsSync(file) || fs.statSync(file).size <= 0) return Promise.resolve(false);
    if (!need) return Promise.resolve(true);
    return new Promise((resolve) => {
      execFile(ffmpegBinPath(), ['-hide_banner', '-i', file], { timeout: 20000, windowsHide: true }, (err, so, se) => {
        resolve(/Stream #\d+:\d+.*Audio:/.test(String(se || '')));
      });
    });
  }

  // ---------- B 站稿件下载到素材根 ----------
  static qualityLabel(id, width, height) {
    const q = Number(id) || 0;
    const map = { 127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60', 112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };
    if (map[q]) return map[q];
    const h = Number(height) || 0;
    return h >= 4320 ? '8K' : h >= 2160 ? '4K' : h >= 1080 ? '1080P' : h > 0 ? h + 'P' : '';
  }

  static safeName(s) {
    return String(s || '').replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  // 文件名基础名：按模板生成（默认 %ID_%Desc），标题按 descLen 截断、可选去掉 # @ 符号
  static fileBase(item, awemeId, opts = {}) {
    const tpl = String(opts.tpl || '%ID_%Desc');
    const d = new Date(item.createTime || Date.now());
    const p2 = (n) => String(n).padStart(2, '0');
    let desc = String(item.desc || item.title || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (opts.strip !== false) desc = desc.replace(/[#@]/g, ' ');
    desc = desc.replace(/\s+/g, ' ').trim();
    const len = Math.max(0, Math.min(200, opts.descLen === undefined ? 88 : Number(opts.descLen) || 0));
    if (len) desc = desc.slice(0, len);
    const map = {
      ID: awemeId, Desc: desc || '无标题', Author: item.nickname || item.authorName || '',
      Date: `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`, date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
      Year: d.getFullYear(), year: d.getFullYear(), Month: p2(d.getMonth() + 1), Day: p2(d.getDate()),
      Time: `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`, Hour: p2(d.getHours()), Min: p2(d.getMinutes()), Sec: p2(d.getSeconds()),
      Ratio: item.width && item.height ? (item.width / item.height).toFixed(2) : '',
      Digg: item.likes || 0, Comment: item.comments || 0, Collect: item.collects || 0, Share: item.shares || 0,
    };
    let s = tpl.replace(/%(ID|Desc|Author|Date|date|Year|year|Month|Day|Time|Hour|Min|Sec|Ratio|Digg|Comment|Collect|Share)/g, (_, k) => String(map[k]));
    s = s.replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
    return s.slice(0, 110) || awemeId;
  }

  // ffmpeg 通用执行
  _ff(args, timeout = 180000) {
    return new Promise((resolve) => {
      execFile(ffmpegBinPath(), args, { timeout, windowsHide: true }, (err) => resolve(!err));
    });
  }

  // 字幕 → 指定格式
  static subtitleText(list, fmt = 'srt') {
    const ts = (v, comma = true) => {
      v = Math.max(0, Number(v) || 0);
      const h = Math.floor(v / 3600), m = Math.floor(v % 3600 / 60), sec = Math.floor(v % 60), ms = Math.round((v - Math.floor(v)) * 1000);
      const p = (n, w = 2) => String(n).padStart(w, '0');
      return `${p(h)}:${p(m)}:${p(sec)}${comma ? ',' : '.'}${p(ms, 3)}`;
    };
    const f = String(fmt || 'srt').toLowerCase();
    if (f === 'json') return JSON.stringify(list, null, 2);
    if (f === 'lrc') return list.map((x) => `[${ts(x.from, false).replace(/^00:/, '').slice(0, 8)}]${String(x.text).replace(/\r?\n/g, ' ')}`).join('\n');
    if (f === 'txt') return list.map((x) => x.text).join('\n');
    if (f === 'ass') {
      const hdr = '[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Microsoft YaHei,54,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,42,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
      const tsA = (v) => ts(v, false).replace(/\.(\d{3})$/, (_, ms) => '.' + String(Math.floor(Number(ms) / 10)).padStart(2, '0'));
      return hdr + list.map((x) => `Dialogue: 0,${tsA(x.from)},${tsA(x.to)},Default,,${String(x.text).replace(/\r?\n/g, '\\N').replace(/[{}]/g, '')}`).join('\n');
    }
    return list.map((x, i) => `${i + 1}\n${ts(x.from)} --> ${ts(x.to)}\n${x.text}\n`).join('\n');
  }

  // 弹幕 → XML / JSON / ASS（支持字号、透明度、颜色、滚动/顶部/底部）
  static danmakuText(list, fmt = 'xml', style = {}) {
    const f = String(fmt || 'xml').toLowerCase();
    const esc = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    if (f === 'json') return JSON.stringify(list.map((x) => ({ t: x.time, m: x.mode, s: x.size, c: x.color, text: x.text })), null, 2);
    if (f === 'xml') return '<?xml version="1.0" encoding="UTF-8"?><i>' + list.map((x) => `<d p="${x.time},${x.mode},${x.size},${x.color},0,0,0,0">${esc(x.text)}</d>`).join('') + '</i>';
    const fs = Math.max(14, Math.min(96, Number(style.fontSize) || 36));
    const alpha = Math.max(0, Math.min(100, style.opacity === undefined ? 85 : Number(style.opacity) || 0));
    const fontName = String(style.font || 'Microsoft YaHei').replace(/[,{}\r\n]/g, '').trim().slice(0, 40) || 'Microsoft YaHei';
    const area = Math.max(20, Math.min(100, Number(style.area) || 100));
    const hex = String(style.color || '#ffffff').replace('#', '').padStart(6, 'f').slice(0, 6);
    const bb = hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2);
    const aHex = Math.round((1 - alpha / 100) * 255).toString(16).padStart(2, '0').toUpperCase();
    // ASS 弹幕排版：按 B 站观感分泳道（顶部依次往下排、不按全局序号乱跳），滚动速度一致，从屏幕外完整滑入滑出；
// 顶部/底部固定弹幕各自占道并避开底部控制条；描边改为不透明黑，彩色弹幕保留 B 站原色。
    const hdr = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${fontName},${fs},&H${aHex}${bb},&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,7,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    const ts = (v) => { v = Math.max(0, Number(v) || 0); const h = Math.floor(v / 3600), m = Math.floor(v % 3600 / 60), sec = Math.floor(v % 60), cs = Math.floor((v - Math.floor(v)) * 100); return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`; };
    const rowH = Math.max(24, Math.round(fs * 1.38));
    const marginTop = Math.round(1080 * 0.03);
    const usableBottom = Math.max(marginTop + rowH, Math.round(1080 * area / 100) - 80);
    const scrollLanes = Math.max(1, Math.floor((usableBottom - marginTop) / rowH));
    const fixedLanes = Math.max(1, Math.min(4, Math.floor(scrollLanes / 4)));
    const scrollNext = new Array(scrollLanes).fill(0);
    const topNext = new Array(fixedLanes).fill(0);
    const botNext = new Array(fixedLanes).fill(0);
    const pickLane = (arr, t) => {
      for (let i = 0; i < arr.length; i++) if (arr[i] <= t + 0.001) return i;
      let k = 0;
      for (let i = 1; i < arr.length; i++) if (arr[i] < arr[k]) k = i;
      return k;
    };
    const measure = (s) => {
      let w = 0;
      for (const ch of String(s)) w += (ch.codePointAt(0) > 0x2e7f ? 1 : 0.56) * fs;
      return Math.max(fs, Math.ceil(w + 10));
    };
    const colorOf = (x) => {
      const c = Number(x.color);
      if (x.color !== undefined && x.color !== null && Number.isFinite(c) && c >= 0 && c <= 0xffffff) {
        return [c & 255, (c >> 8) & 255, (c >> 16) & 255].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
      }
      return bb;
    };
    const rows = list.filter((x) => x && String(x.text || '').trim()).map((x, idx) => ({ ...x, time: Math.max(0, Number(x.time) || 0), idx })).sort((a, b) => (a.time - b.time) || (a.idx - b.idx));
    const speed = 240; // PlayRes 像素/秒：1920 宽约 8~9 秒滑完，接近 B 站观感
    const out = rows.map((x) => {
      const mode = Number(x.mode) || 1;
      const text = String(x.text).replace(/\r?\n/g, ' ').replace(/[{}]/g, '');
      const w = measure(text);
      const col = colorOf(x);
      const colorTag = `\\c&H${col}&`;
      let tags = '', dur = 4.5;
      if (mode === 4) {
        const lane = pickLane(botNext, x.time);
        const y = Math.max(marginTop + fs, 1080 - 100 - lane * rowH);
        tags = `{\\an2\\pos(960,${y})${colorTag}}`;
        botNext[lane] = x.time + dur;
      } else if (mode === 5) {
        const lane = pickLane(topNext, x.time);
        tags = `{\\an8\\pos(960,${marginTop + lane * rowH})${colorTag}}`;
        topNext[lane] = x.time + dur;
      } else {
        const lane = pickLane(scrollNext, x.time);
        dur = Math.max(4.5, Math.min(14, (1920 + w + 80) / speed));
        const y = marginTop + lane * rowH;
        tags = mode === 6
          ? `{\\an7\\move(${-w - 20},${y},1960,${y})${colorTag}}`
          : `{\\an7\\move(1960,${y},${-w - 20},${y})${colorTag}}`;
        // 同一泳道：上一条完全进入屏幕后再留 70px 间距，下一条才出发，避免追尾/重叠
        scrollNext[lane] = x.time + (w + 70) / speed;
      }
      // Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
      // 旧代码写成 Default,,{tags}text：少 4 个字段，text 被当成 MarginL，libass 解析不到正文 → 所有 ASS 弹幕/字幕都不显示
      return `Dialogue: 1,${ts(x.time)},${ts(x.time + dur)},Default,,0,0,0,,${tags}${text}`;
    });
    return hdr + out.join('\n');
  }

  // 把章节 / 封面写入 mp4（失败保留外置文件，不影响视频）
  async _embedChapters(file, chapters) {
    if (!chapters || !chapters.length || !/\.mp4$/i.test(file)) return false;
    const lines = [';FFMETADATA1'];
    for (const c of chapters) {
      const from = Math.max(0, Math.round(Number(c.from) * 1000));
      const to = Math.max(from + 1000, Math.round(Number(c.to) * 1000));
      lines.push('[CHAPTER]', 'TIMEBASE=1/1000', 'START=' + from, 'END=' + to, 'title=' + String(c.content || c.title || '章节').replace(/[=\r\n]/g, ' '));
    }
    const meta = file + '.chapters.txt';
    const tmp = file + '.chap.mp4';
    try {
      await fsp.writeFile(meta, lines.join('\n'), 'utf8');
      const ok = await this._ff(['-y', '-v', 'error', '-i', file, '-i', meta, '-map_metadata', '1', '-codec', 'copy', tmp], 120000);
      if (ok && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) { await fsp.rm(file, { force: true }); await fsp.rename(tmp, file); return true; }
    } catch { } finally { try { fs.rmSync(meta, { force: true }); fs.rmSync(tmp, { force: true }); } catch { } }
    return false;
  }

  async _embedCover(file, cover) {
    if (!cover || !fs.existsSync(cover) || !/\.mp4$/i.test(file)) return false;
    const tmp = file + '.cover.mp4';
    try {
      const ok = await this._ff(['-y', '-v', 'error', '-i', file, '-i', cover, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:1', 'attached_pic', tmp], 120000);
      if (ok && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) { await fsp.rm(file, { force: true }); await fsp.rename(tmp, file); return true; }
    } catch { } finally { try { fs.rmSync(tmp, { force: true }); } catch { } }
    return false;
  }

  // 下载一条 B 站稿件到 素材根/【分组/】UP主/[年份/季度/]…
  //   group = '我的点赞' | '我的收藏' | ''（不分组，直接落UP主目录）
  //   opts.dirRel：完整相对目录（如 UP主/2026年/第4季度），采集设置勾了分年/分季时传入
  // 视频：UP主/ID_标题.mp4（DASH 音视频 ffmpeg 合并）
  // 目录与 ID 规则必须和 scan() 完全一致，否则下次扫描会多出一条重复视频
  // 下载期间阻止系统进入睡眠/待机（屏幕可正常息屏）：避免后台下载被系统挂起限速
  async downloadAweme(item, onProgress = () => { }, opts = {}) {
    let blocker = 0;
    try { const e = require('electron'); if (e && e.powerSaveBlocker) blocker = e.powerSaveBlocker.start('prevent-app-suspension'); } catch { }
    try { return await this._downloadAweme(item, onProgress, opts); }
    finally { if (blocker) { try { require('electron').powerSaveBlocker.stop(blocker); } catch { } } }
  }

  async _downloadAweme(item, onProgress = () => { }, opts = {}) {
    const { pipeline } = require('node:stream/promises');
    if (!this.sourceRoot) throw new Error('尚未设置素材根目录');
    // B 站视频标识：bvid 为主键，aid 为纯数字；保留原样，不再剔除非数字字符
    const awemeId = String(item.awemeId || item.bvid || item.dyId || '').trim();
    const aid = String(item.aid || '').trim();
    if (!awemeId) throw new Error('缺少视频 ID');
    // 采集防串UP主：UP主采集必须拿到接口返回的稿件 MID，且与目标 MID 完全一致。
    // 缺 MID 也拒绝落盘（fail closed），避免接口结构异常或风控降级时把陌生视频写进UP主目录。
    const expectSec = String(opts.expectedSecUid || '').trim();
    const itemSec = String(item.secUid || '').trim();
    // 联合投稿：主投稿人/主 UP 可能不是采集目标，只要 staff 参投名单里有目标 MID 就允许下载
    const staffMids = (Array.isArray(item.staff) ? item.staff : [])
      .map((s) => String((s && s.mid) || s || '').trim()).filter(Boolean);
    const inStaff = !!expectSec && staffMids.includes(expectSec);
    if (opts.requireAuthorMatch) {
      if (!expectSec) throw new Error('缺少目标UP主 MID，已拒绝下载');
      if (!itemSec && !inStaff) throw new Error('接口稿件未返回UP主 MID，已拒绝下载');
      if (itemSec && itemSec !== expectSec && !inStaff) throw new Error('稿件UP主与目标 MID 不一致，已拒绝下载');
    } else if (expectSec && itemSec && itemSec !== expectSec && !inStaff) {
      throw new Error('UP主身份不一致，已拒绝下载');
    }
    const group = ['我的点赞', '我的收藏'].includes(opts.group) ? opts.group : '';
    const relPrefix = '';
    const dirRel = String(opts.dirRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const subParts = dirRel ? dirRel.split('/').slice(1) : [];
    const relSub = subParts.length ? path.join(...subParts) : '';
    // 不再按UP主再分一层：我的点赞 / 我的收藏 本身就是UP主目录，稿件直接铺在里面
    // opts.authorDir：库里已有的UP主目录，采集时沿用它，避免同一个UP主出现两个文件夹
    const authorName = dirRel ? dirRel.split('/')[0] : (group
      || (opts.authorDir ? String(opts.authorDir) : (Library.safeName(item.nickname || item.authorName || 'B站下载') || 'B站下载')));
    const authorDir = path.join(this.sourceRoot, authorName);
    const outDir = relSub ? path.join(authorDir, relSub) : authorDir;
    if (!isInside(this.sourceRoot, authorDir) || !isInside(this.sourceRoot, outDir)) throw new Error('UP主目录不合法');
    await fsp.mkdir(outDir, { recursive: true });
    const rawDesc = String(item.desc || item.title || '').trim();
    const title = Library.safeName(rawDesc) || '无标题';
    let base = Library.fileBase(item, awemeId, opts) + (item.partNo ? '_P' + item.partNo : '');
    const mediaMode = ['all', 'video', 'audio', 'cover'].includes(opts.mediaMode) ? opts.mediaMode : (item.audioOnly ? 'audio' : 'all');
    const coverMode = ['none', 'cache', 'save', 'embed'].includes(opts.coverMode) ? opts.coverMode : (opts.cover ? 'cache' : 'none');
    const stamp = Date.now();
    const authorId = idOf('author:' + relPrefix + authorName);
    this.db.prepare(`INSERT INTO author(id,name,dir_rel,work_count,like_count,follower_count,following_count,dy_work_count,last_at)
      VALUES(?,?,?,0,0,0,0,0,?) ON CONFLICT(id) DO UPDATE SET last_at=excluded.last_at`)
      .run(authorId, authorName, relPrefix + authorName, stamp);

    const bili = require('./bilibili').default;
    if (!bili || typeof bili.download !== 'function') throw new Error('当前环境不支持下载');
    // 统一走 Node https 多线路重试下载（带分区 Cookie / Referer），失败返回 0 由上层决定是否中止
    const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : null;
    // hardStop 只在「停止」时为真；暂停不会打断合并（在途文件合并完这一条就算完成）
    const hardStop = typeof opts.hardStop === 'function' ? opts.hardStop : (shouldStop || (() => false));
    const aborted = () => !!(shouldStop && shouldStop());
    const abortErr = () => { const e = new Error('已手动停止下载'); e.aborted = true; return e; };
    const get = async (url, dest, onP = null) => {
      try { return await bili.download([url], dest, { timeoutMs: 180000, attempts: 2, onProgress: onP, shouldStop }); } catch { return 0; }
    };
    // 内置下载：单流 + Range 断点续传（多连接交给可选的 aria2c）
    const threads = Math.max(1, Math.min(8, Number(opts.threads) || 1));
    const dl = async (urls, dest, o = {}) => {
      if (aborted()) throw abortErr();
      // 风控冷却期内先等（每 250ms 检查暂停/停止，别让用户点了停止还干睡 60 秒）
      for (let guard = 0; guard < 30; guard++) {
        if (aborted()) throw abortErr();
        const left = (bili.riskLeft && bili.riskLeft()) || 0;
        if (left <= 0) break;
        const end = Date.now() + Math.min(left, 60000) + 200;
        while (Date.now() < end) {
          if (aborted()) throw abortErr();
          await sleep(Math.min(250, Math.max(1, end - Date.now())));
        }
      }
      if (aborted()) throw abortErr();
      // beginFile 必须在算线程数之前，effThreads 才能把正在下的这条也算进同时文件数
      if (typeof bili.beginFile === 'function') bili.beginFile();
      try {
        // 线程数按当前同时下载文件数动态分配（分片布局与线程数无关，暂停续传不受影响），总连接数由 acquireConn 封顶
        const dls = (bili.effThreads && bili.effThreads(threads)) || threads;
        if (opts.aria2c && typeof bili.downloadAria2 === 'function') {
          try { const n = await bili.downloadAria2(urls, dest, { ...o, threads: dls, bin: opts.aria2c, shouldStop }); if (aborted()) throw abortErr(); return n; }
          catch (e) {
            // 暂停/停止：保留 .aria2 控制文件和已下部分，继续时 aria2c --continue 能续传，别一停就全删
            if (e && e.aborted) throw e;
            try { fs.rmSync(dest, { force: true }); fs.rmSync(dest + '.aria2', { force: true }); } catch { }
          }
        }
        if (aborted()) throw abortErr();
        const opt = { ...o, shouldStop };
        // 方案1：分块并发 + 分片分散到不同镜像线路（主地址/backup/镜像站/http 轮换）
        if (dls > 1 && typeof bili.downloadParallel === 'function') {
          try {
            const n = await bili.downloadParallel(urls, dest, { ...opt, threads: dls });
            if (aborted()) throw abortErr();
            return n;
          } catch (e) {
            if (e && e.aborted) throw e;
            try { fs.rmSync(dest + '.chunks', { recursive: true, force: true }); } catch { }
          }
        }
        // 方案2：单流 + Range 断点续传，逐条线路重试
        return await bili.download(urls, dest, opt);
      } finally {
        if (typeof bili.endFile === 'function') bili.endFile();
      }
    };
    // 设置文件时间为视频发布时间（资源管理器里按时间排序 = B站发布时间）
    const fixTime = async (file) => {
      if (!opts.setFileTime || !item.createTime) return;
      try { const d = new Date(item.createTime); await fsp.utimes(file, d, d); } catch { }
    };
    // 封面：cache=仅缓存；save=原图保存到视频旁；embed=保存并嵌入视频（图片不会被扫描当视频）
    const saveCover = async (near = null, forceDir = null) => {
      if ((!forceDir && coverMode === 'none') || !item.coverUrl) return null;
      try {
        const dir = forceDir || (coverMode === 'cache' ? path.join(this.dataDir, 'cache', 'covers') : outDir);
        await fsp.mkdir(dir, { recursive: true });
        const dest = path.join(dir, (near || (coverMode === 'cache' ? awemeId : base)) + '.jpg');
        return (await get(item.coverUrl, dest)) ? dest : null;
      } catch { return null; }
    };
    // 仅封面模式：必须落到 UP主目录，不能受 coverMode=none/cache 影响
    if (mediaMode === 'cover') {
      const cv = await saveCover(base + '_封面', outDir);
      if (!cv) throw new Error('封面下载失败');
      await fixTime(cv);
      onProgress({ phase: 'done', percent: 100 });
      return { ok: true, kind: 'cover', file: cv, size: fs.statSync(cv).size };
    }
    // 进度包装：附带实时速度与 ETA
    const timed = (phase, basePct, spanPct) => {
      const t0 = Date.now();
      return (d, t) => {
        const el = Math.max(0.05, (Date.now() - t0) / 1000);
        const speed = d / el;
        const eta = speed > 0 && t > d ? (t - d) / speed : 0;
        onProgress({ phase, percent: basePct + (t ? Math.min(spanPct, d / t * spanPct) : 0), speed, eta, done: d, total: t });
      };
    };
    // 只有特别长（超过 100 字）或带换行的标题才另存 md，常规标题就用文件名承载
    const needMd = rawDesc.length > 100 || /\n/.test(rawDesc);
    const mdText = [
      '# ' + (Library.safeName(rawDesc) || '未命名视频'),
      '',
      `- UP主：${item.nickname || item.authorName || authorName}`,
      `- 视频 ID：${awemeId}${aid ? '（av' + aid + '）' : ''}`,
      item.createTime ? `- 发布时间：${new Date(item.createTime).toLocaleString()}` : '',
      `- B 站链接：https://www.bilibili.com/video/${awemeId}`,
      `- 播放 ${item.plays || 0} · 弹幕 ${item.danmaku || 0} · 点赞 ${item.likes || 0} · 评论 ${item.comments || 0} · 收藏 ${item.collects || 0} · 分享 ${item.shares || 0}`,
      '',
      '---',
      '',
      rawDesc || '（无标题）',
      '',
    ].filter((x) => x !== null).join('\n');

    const ct = item.createTime || Date.now();
    const yq = [Number(opts.year) || 0, Number(opts.quarter) || 0];
    // 路径长度保护：Windows 单路径超过 ~260 字符时 fs 写/ffmpeg 都会失败，超长就缩短标题
    const partSuffix = item.partNo ? '_P' + item.partNo : '';
    const mediaExt = mediaMode === 'audio' ? '.m4a' : '.mp4';
    let fileName = base + mediaExt;
    const maxNameLen = 240 - outDir.length;   // 预留 ".part" / ".aria2" 等后缀
    if (fileName.length > maxNameLen && maxNameLen >= 24) {
      // 截短标题时必须保留 _P{n} 后缀，否则多P并发会写到同一个文件名互相覆盖
      const cut = Math.max(8, maxNameLen - awemeId.length - 6 - partSuffix.length);
      const stem = partSuffix && base.endsWith(partSuffix) ? base.slice(0, -partSuffix.length) : base;
      fileName = stem.slice(0, cut).trim() + partSuffix + mediaExt;
    }
    const file = path.join(outDir, fileName);
    const fileNameBase = fileName.replace(/\.(mp4|m4a)$/i, '');
    base = fileNameBase;   // 后续 .md/.nfo/弹幕/封面 与视频同名，避免超长路径再次踩坑
    onProgress({ phase: 'download', percent: 0 });
    let size = 0, usedUrl = '';
    // 直链兜底（极少数已带 videoUrl 的条目）
    const urls = [...new Set([item.videoUrl, ...(Array.isArray(item.videoUrls) ? item.videoUrls : [])].filter(Boolean))];
    let cid = Number(item.cid || 0);
    let detail = null;
    let pickedQuality = 0, pickedWidth = Number(item.width) || 0, pickedHeight = Number(item.height) || 0;
    let pickedAudio = '', pickedAudioCodec = '';
    // 音质档位标签：按实际选中音轨编码判定，区分无损/杜比/兼容 AAC
    const audioLabelOf = (codecs) => {
      const c = String(codecs || '').toLowerCase();
      if (/flac|alac|lpcm/.test(c)) return 'Hi-Res';
      if (/ec-3|eac3|ac-3/.test(c)) return '杜比全景声';
      if (/mp4a|aac/.test(c)) return 'AAC';
      return '';
    };
    if (urls.length) {
      for (const u of urls.slice(0, 8)) {
        if (aborted()) throw abortErr();
        let n = 0; try { n = await dl(u, file, { timeoutMs: 180000, attempts: 2, onProgress: timed('download', 0, 95) }); } catch (e) { if (e && e.aborted) throw e; n = 0; }
        if (n) { size = n; usedUrl = u; break; }
      }
      if (!size) throw new Error('视频直链下载失败（已重试备用线路）');
    } else {
      // DASH：按设置选择清晰度/编码/仅音视频，支持字幕/弹幕/封面/章节/NFO 附加
      const needExtra = !!(opts.subtitles || opts.danmaku || opts.nfo || opts.chapters);
      if (!cid || (needExtra && !item.pgc)) {
        let detailErr = null;
        detail = await bili.detail(awemeId).catch((e) => { detailErr = e; return null; });
        if (detail) { cid = cid || Number(detail.cid || 0); if (!item.aid) item.aid = detail.aid; }
        if (!detail && !cid && detailErr) {
          const e = new Error('获取稿件详情失败（可能触发风控/接口超时）：' + (detailErr.message || '空响应'));
          if (detailErr.biliBlocked || detailErr.biliCode || /412|429|-352|超时/.test(detailErr.message || '')) { e.dyBlocked = true; e.biliBlocked = true; e.biliCode = detailErr.biliCode; }
          throw e;
        }
      }
      const pickKey = (x) => `${x.id || 0}|${x.codecs || ''}|${x.bandwidth || 0}`;
      const usePick = opts.streamPick && (opts.streamPick.bvid === awemeId || opts.streamPick.inputId === awemeId) ? opts.streamPick : null;
      // 用户明确探流选定的流：必须按最高档向B站要全量流，避免被设置里的低画质截断
      const qn = usePick && usePick.videoKey ? 127 : (Math.max(0, Math.min(127, Number(opts.quality) || 127)) || 127);
      let playErr = null;
      let dash = await bili.playUrl(awemeId, cid, qn, { ...(item.pgc ? { pgc: true, epId: item.epId } : {}), apiMode: opts.apiMode, extra: opts.playExtra }).catch((e) => { playErr = e; return null; });
      if (!dash) {
        const e = new Error('获取播放流失败（可能需要登录、触发风控或接口已变更）' + (playErr && playErr.message ? '：' + playErr.message : ''));
        if (playErr && (playErr.biliBlocked || playErr.biliCode || /412|429|-352|超时|请求错误/.test(playErr.message || ''))) { e.dyBlocked = true; e.biliBlocked = true; e.biliCode = playErr.biliCode; }
        throw e;
      }
      const codecPref = String(opts.codecPriority || 'avc').toLowerCase();
      const codecScore = (x) => {
        const c = String(x.codecs || '').toLowerCase();
        if (codecPref === 'hevc' || codecPref === 'h265') return /hev|hvc|h265/.test(c) ? 2 : (/av01/.test(c) ? 1 : 0);
        if (codecPref === 'av1' || codecPref === 'av01') return /av01/.test(c) ? 2 : (/hev|hvc/.test(c) ? 1 : 0);
        return /^avc|avc1/.test(c) ? 2 : (/hev|hvc/.test(c) ? 1 : 0);
      };
      const qWant = (usePick && usePick.videoKey) ? 127 : (Number(opts.quality) || 127);
      // 同等分辨率下优先更高的 B 站清晰度等级（8K>杜比>HDR>4K>1080P60>1080P+>1080P），
      // 再按用户选择的编码偏好与码率挑选，避免默认编码偏好把 HDR/高码率流压掉
      const qScore = (x) => {
        const id = Number(x.id) || 0;
        if (qWant === 126) return id === 126 ? 2000 : id === 125 ? 1000 : id;
        if (qWant === 125) return id === 125 ? 2000 : id === 126 ? 1000 : id;
        return id;
      };
      // 按用户所选清晰度限档：普通档位只保留不高于目标 qn 的流，选 720P 不会偷偷下 4K；
      // 杜比/HDR 若存在对应流则优先该流，不存在再回退到全部可用流里取最高。
      const qNum = (x) => Number(x.id) || 0;
      const vAll = (dash.videos || []).slice();
      let vPool = vAll;
      if (qWant === 126 || qWant === 125) {
        const exact = vAll.filter((x) => qNum(x) === qWant);
        if (exact.length) vPool = exact;
      } else if (qWant !== 127) {
        const capped = vAll.filter((x) => {
          const id = qNum(x);
          return id > 0 && id !== 125 && id !== 126 && id <= qWant;
        });
        if (capped.length) vPool = capped;
      }
      const vList = vPool.sort((a, b) => {
        const ha = Number(a.height) || 0, hb = Number(b.height) || 0;
        if (hb !== ha) return hb - ha;
        const qa = qScore(a), qb = qScore(b);
        if (qb !== qa) return qb - qa;
        const ca = codecScore(a), cb = codecScore(b);
        if (cb !== ca) return cb - ca;
        return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
      });
      const aMode = String(opts.audioPrefer || 'aac');
      const aList = (dash.audios || []).slice().sort((a, b) => {
        const sc = (x) => {
          const c = String(x.codecs || '').toLowerCase();
          let s = 0;
          if (aMode === 'hires') {
            if (/flac|alac|lpcm/.test(c)) s += 2e9; else if (c.includes('mp4a') || c.includes('aac')) s += 1e9;
          } else if (aMode === 'dolby') {
            if (/ec-3|eac3|ac-3/.test(c)) s += 2e9; else if (c.includes('mp4a') || c.includes('aac')) s += 1e9;
          } else if (c.includes('mp4a') || c.includes('aac')) s += 1e9;
          return s + (Number(x.bandwidth) || 0);
        };
        return sc(b) - sc(a);
      });
      if (usePick && usePick.audioKey) {
        const ai = aList.findIndex((x) => pickKey(x) === usePick.audioKey);
        if (ai > 0) aList.unshift(aList.splice(ai, 1)[0]);
      }
      // 显式探流选择：直接按 key 从全量流里取，绕过画质上限过滤
      let v = (usePick && usePick.videoKey && vAll.find((x) => pickKey(x) === usePick.videoKey))
        || (usePick && usePick.videoKey && vList.find((x) => pickKey(x) === usePick.videoKey)) || vList[0];
      if (mediaMode !== 'audio' && (!v || !v.url)) throw new Error('没有可用的视频流地址（可能需要登录、稿件受限或接口已变更）');
      pickedQuality = Number((v && v.id) || dash.quality || 0);
      pickedWidth = Number((v && v.width) || item.width || 0);
      pickedHeight = Number((v && v.height) || item.height || 0);
      // 剩余空间预检查：按码率×时长估算，边下边合并需要约 2 倍空间；不足时提前给明确原因
      try {
        const bw = Number(v && v.bandwidth) || 0;
        const sec = Number(item.durationMs) > 0 ? Number(item.durationMs) / 1000 : Number(dash.duration) || 0;
        const need = bw > 0 && sec > 0 ? Math.round(bw * sec / 8) : 0;
        if (need > 0) {
          const sf = fs.statfsSync(this.sourceRoot);
          const free = Number(sf.bavail) * Number(sf.bsize);
          if (free < need * 2.1) {
            const e = new Error(`磁盘剩余空间不足：这条视频约需 ${(need * 2.1 / 1073741824).toFixed(1)}GB（含临时文件），当前只剩 ${(free / 1073741824).toFixed(1)}GB。请清理空间、换个素材根目录，或把清晰度调低一档再试。`);
            e.retryable = false;
            throw e;
          }
        }
      } catch (e) {
        if (e && e.retryable === false) throw e;   // 只有空间不足才中止，其它异常（statfs 不支持等）忽略
      }
      // 尽早回报清晰度/音质：拿到播放流并选定档位后马上发给下载列表，不用等下载完成
      const earlyAudioCodec = mediaMode === 'video' ? '' : String((aList[0] && aList[0].codecs) || '');
      const emitMeta = () => onProgress({
        phase: 'video', percent: 0,
        qualityId: pickedQuality, qualityLabel: Library.qualityLabel(pickedQuality, pickedWidth, pickedHeight),
        width: pickedWidth, height: pickedHeight,
        audioLabel: audioLabelOf(earlyAudioCodec), audioCodec: earlyAudioCodec,
      });
      emitMeta();
      const tmpDir = path.join(this.dataDir, 'transcode', 'dash-' + awemeId.replace(/[^\w.-]/g, '') + (item.cid ? '-' + item.cid : ''));
      await fsp.mkdir(tmpDir, { recursive: true });
      // 停止/网络失败时保留已下分片，下次重试可断点续传，不必从 0 重下几 GB
      let keepTmp = false;
      try {
        const vFile = path.join(tmpDir, 'v.m4s');
        let vSize = 0, aFile = '', aSize = 0;
        if (aborted()) throw abortErr();
        if (mediaMode !== 'audio') {
          // 备用方案：首选清晰度流全部线路都下不动（CDN 403/410 等）时，自动降一档再试；403/410 先刷新一次播放地址
          const vTries = [v];
          if (!usePick) {
            // 每档只留一个代表（vList 里同分辨率还有不同编码，不能把 3 次机会全耗在同一档）
            const seenQ = new Set([Number(v.id) || 0]);
            for (const cand of vList) {
              if (!cand || !cand.url) continue;
              const qid = Number(cand.id) || 0;
              if (seenQ.has(qid)) continue;
              seenQ.add(qid);
              vTries.push(cand);
              if (vTries.length >= 3) break;
            }
          }
          let vErr = null, freshTried = false;
          const cleanV = () => { try { fs.rmSync(vFile, { force: true }); } catch { } try { fs.rmSync(vFile + '.part', { force: true }); } catch { } try { fs.rmSync(vFile + '.chunks', { recursive: true, force: true }); } catch { } try { fs.rmSync(vMarkFile, { force: true }); } catch { } };
          // 记录当前分片属于哪一路流：网络失败保留临时文件，但只有同一路流才允许续传
          const vMarkFile = path.join(tmpDir, 'v.src');
          const vKey = (x) => `${Number(x && x.id) || 0}|${String((x && x.codecs) || '')}`;
          let vMark = '';
          try { vMark = fs.readFileSync(vMarkFile, 'utf8'); } catch { }
          if (vMark) {
            const mi = vTries.findIndex((c) => c && vKey(c) === vMark);
            if (mi > 0) vTries.unshift(vTries.splice(mi, 1)[0]);
          }
          onProgress({ phase: 'video', percent: 0 });
          for (const cand of vTries) {
            if (aborted()) throw abortErr();
            const ck = vKey(cand);
            // 换了一路清晰度/编码：旧临时文件不能续传，先清掉
            if (vMark && vMark !== ck) { cleanV(); vMark = ''; }
            const vUrls = this._streamUrls([cand.url, ...(cand.backupUrls || []), cand.backupUrl]);
            try {
              // 中断/暂停前视频流已完整下好：校验远端总长度一致就直接复用，不重下几 GB
              if (fs.existsSync(vFile) && (!vMark || vMark === ck)) {
                const have = fs.statSync(vFile).size || 0;
                if (have > 0) {
                  const need = await bili._probeRange(vUrls[0], 15000).catch(() => 0);
                  if (need > 0 && have === need) { vSize = have; v = cand; vMark = ck; break; }
                }
              }
            } catch { }
            try {
              if (!vMark) { try { fs.writeFileSync(vMarkFile, ck, 'utf8'); vMark = ck; } catch { } }
              vSize = await dl(vUrls, vFile, { attempts: 3, timeoutMs: 300000, onProgress: timed('video', 0, mediaMode === 'video' ? 88 : 70) });
              if (vSize > 0) { v = cand; break; }
            } catch (e) { if (e && e.aborted) throw e; vErr = e; }
            if (aborted()) throw abortErr();
            // 403/410 常是播放地址过期：强制刷新播放流，拿新地址再试当前清晰度一次（保留已下分片续传）
            if (!freshTried && /CDN (Range )?HTTP (403|410)/.test(String(vErr && vErr.message || ''))) {
              freshTried = true;
              const fresh = await bili.playUrl(awemeId, cid, qn, { ...(item.pgc ? { pgc: true, epId: item.epId } : {}), apiMode: opts.apiMode, extra: opts.playExtra, fresh: true }).catch(() => null);
              const same = fresh && (fresh.videos || []).find((x) => (Number(x.id) || 0) === (Number(cand.id) || 0) && (x.codecs || '') === (cand.codecs || ''));
              if (same && same.url) {
                try {
                  vSize = await dl(this._streamUrls([same.url, ...(same.backupUrls || []), same.backupUrl]), vFile, { attempts: 3, timeoutMs: 300000, onProgress: timed('video', 0, mediaMode === 'video' ? 88 : 70) });
                  if (vSize > 0) { v = same; break; }
                } catch (e2) { if (e2 && e2.aborted) throw e2; vErr = e2; }
              }
            }
            // 不在这里清分片：若已是最后一档，保留给下次重试/外层重试续传；切下一档时由循环开头按 marker 清理
          }
          if (vSize > 0) {
            const changed = pickedQuality !== Number(v.id || dash.quality || 0) || pickedHeight !== Number(v.height || item.height || 0);
            pickedQuality = Number(v.id || dash.quality || 0);
            pickedWidth = Number(v.width || item.width || 0);
            pickedHeight = Number(v.height || item.height || 0);
            if (changed) emitMeta();   // 降档兜底生效：同步更新下载列表显示的清晰度
          }
          if (!vSize) throw new Error('视频流下载失败（已重试全部备用线路）：' + (vErr && vErr.message || '空文件'));
        }
        if (aborted()) throw abortErr();
        // 音轨：仅视频模式跳过；全量/仅音频必须成功（避免无声视频）
        if (mediaMode !== 'video') {
          let aErr = null;
          for (let ai = 0; ai < aList.length && ai < 3; ai++) {
            const cand = aList[ai];
            const candUrls = this._streamUrls([cand.url, ...(cand.backupUrls || []), cand.backupUrl]);
            if (!candUrls.length) continue;
            // 临时文件按音轨自身 id+编码命名：换了音质偏好/接口返回顺序变化后不会把旧音轨的 .part 错续到新音轨上
            const aTag = String((Number(cand.id) || 0) + '-' + String(cand.codecs || '').replace(/[^\w.-]/g, '_')).slice(0, 56);
            const candFile = path.join(tmpDir, 'a-' + aTag + '.m4s');
            onProgress({ phase: 'audio', percent: mediaMode === 'audio' ? 0 : 70 });
            try {
              const n = await dl(candUrls, candFile, { attempts: 3, timeoutMs: 180000, onProgress: timed('audio', mediaMode === 'audio' ? 0 : 70, mediaMode === 'audio' ? 92 : 20) });
              if (n > 0) {
                aFile = candFile; aSize = n; pickedAudio = cand; pickedAudioCodec = cand.codecs || '';
                // 音轨回退成功时同步下载列表里的音质标签，别一直显示失败的那条
                onProgress({ phase: 'audio', percent: mediaMode === 'audio' ? 0 : 70, audioLabel: audioLabelOf(pickedAudioCodec), audioCodec: pickedAudioCodec });
                break;
              }
            } catch (e) { if (e && e.aborted) throw e; aErr = e; }
          }
          if (mediaMode === 'audio' && !aSize) throw new Error('音频流下载失败（已重试全部备用线路）：' + (aErr && aErr.message || '空文件'));
          if (mediaMode === 'all' && aList.length && !aSize) {
            throw new Error('音频流下载失败（已重试全部备用线路），为避免生成无声视频已中止：' + (aErr && aErr.message || '空文件'));
          }
        }
        usedUrl = (v && v.url) || '';
        if (hardStop()) throw abortErr();
        onProgress({ phase: 'merge', percent: 92 });
        if (mediaMode === 'audio') {
          const okAudio = await this._ff(['-y', '-v', 'error', '-i', aFile, '-vn', '-c:a', 'copy', '-movflags', '+faststart', file]) && fs.existsSync(file) && fs.statSync(file).size > 0;
          if (!okAudio) {
            try { fs.rmSync(file, { force: true }); } catch { }
            const ok2 = await this._ff(['-y', '-v', 'error', '-i', aFile, '-vn', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', file]);
            if (!ok2) throw new Error('音频封装失败');
          }
        } else {
          if (hardStop()) throw abortErr();
          onProgress({ phase: 'merge', percent: 92 });
          const merged = await this._mergeDash(vFile, mediaMode === 'video' ? '' : aFile, file, hardStop);
          if (hardStop()) {
            // 合并途中被停止：已合并完的文件保留；源流缺失/未开始合并则按中止处理
            if (!merged || !fs.existsSync(file) || fs.statSync(file).size <= 0) { try { fs.rmSync(file, { force: true }); } catch { } throw abortErr(); }
          }
          if (!merged) {
            try { fs.rmSync(file, { force: true }); } catch { }
            const detail = String(this._mergeErr || '').replace(/\s+/g, ' ').slice(0, 140);
            const e = new Error((aFile ? '音视频合并失败或输出缺少音轨' : '视频流合并失败') + (detail ? `（ffmpeg：${detail}）` : '') + '。视频流已下载但合并出错：请在下载列表右键该条重试，或把清晰度/音质调低一档再试。');
            // 合并失败重试要整条重下（几 GB），标成不可重试，避免自动重试反复消耗流量
            e.retryable = false;
            throw e;
          }
        }
      } catch (e) {
        // 停止 / 网络失败 / 下载不完整：保留分片供下次续传；合并失败或空间不足则清理干净
        keepTmp = !!(e && (e.aborted || e.retryable !== false));
        throw e;
      } finally {
        if (!keepTmp) { try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch { } }
      }
      size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (!size) throw new Error('下载失败或文件为空');
    }
    if (!size) throw new Error('下载失败或文件为空');
    await fixTime(file);
    if (needMd) await fsp.writeFile(path.join(outDir, base + '.md'), mdText, 'utf8').catch(() => { });
    const coverPath = await saveCover(coverMode === 'cache' ? null : base);
    if (coverMode === 'embed' && coverPath) await this._embedCover(file, coverPath);
    // —— 附加内容：字幕 / 弹幕 / 章节 / NFO（任一失败不影响主视频）——
    const extras = [];
    try {
      if (opts.danmaku && cid && mediaMode !== 'audio') {
        const list = await bili.danmaku(cid).catch(() => []);
        if (list.length) {
          const dfmt = ['xml', 'ass', 'json'].includes(String(opts.danmakuFormat)) ? String(opts.danmakuFormat) : 'xml';
          const dest = path.join(outDir, base + '.danmaku.' + dfmt);
          await fsp.writeFile(dest, Library.danmakuText(list, dfmt, opts.danmakuStyle || {}), 'utf8');
          if (fs.existsSync(dest) && fs.statSync(dest).size > 0) extras.push(path.basename(dest));
          if (dfmt !== 'ass') {
            const assSide = path.join(outDir, base + '.danmaku.ass');
            await fsp.writeFile(assSide, Library.danmakuText(list, 'ass', opts.danmakuStyle || {}), 'utf8').catch(() => { });
          }
        }
      }
      if (opts.subtitles && cid && mediaMode !== 'audio' && !item.pgc) {
        const subs = await bili.subtitle(awemeId, cid).catch(() => []);
        const sfmt = ['srt', 'ass', 'lrc', 'txt', 'json'].includes(String(opts.subtitleFormat)) ? String(opts.subtitleFormat) : 'srt';
        for (let i = 0; i < subs.length; i++) {
          const sub = subs[i];
          const suffix = i === 0 ? '' : '.' + String(sub.lan || i).replace(/[^\w-]/g, '');
          const dest = path.join(outDir, base + suffix + '.' + sfmt);
          await fsp.writeFile(dest, Library.subtitleText(sub.items, sfmt), 'utf8');
          if (fs.existsSync(dest) && fs.statSync(dest).size > 0) extras.push(path.basename(dest));
        }
      }
      let chapters = [];
      if (opts.chapters || opts.nfo) {
        if (!detail && !item.pgc) detail = await bili.detail(awemeId).catch(() => null);
        let src = (detail && (detail.chapters || detail.view_points)) || [];
        if (!src.length && !item.pgc && cid && typeof bili.chapters === 'function') src = await bili.chapters(awemeId, cid).catch(() => []);
        if (!src.length) src = item.chapters || [];
        chapters = (Array.isArray(src) ? src : []).map((c) => ({ from: Number(c.start_time || c.from || c.start || 0), to: Number(c.end_time || c.to || c.end || 0), content: c.content || c.title || c.label || '' })).filter((c) => c.content && c.to > c.from);
        if (opts.chapters && chapters.length) {
          const cf = path.join(outDir, base + '.chapters.txt');
          await fsp.writeFile(cf, chapters.map((c) => `${c.from.toFixed(2)} - ${c.to.toFixed(2)} ${c.content}`).join('\n'), 'utf8');
          if (mediaMode !== 'audio') await this._embedChapters(file, chapters);
          extras.push(path.basename(cf));
        }
        if (opts.nfo) {
          const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const nfo = `<?xml version="1.0" encoding="UTF-8"?>\n<episodedetails>\n  <title>${esc(rawDesc)}</title>\n  <showtitle>${esc(item.nickname || authorName)}</showtitle>\n  <plot>${esc(rawDesc)}</plot>\n  <uniqueid type="bilibili" default="true">${esc(awemeId)}</uniqueid>\n  <studio>${esc(item.nickname || authorName)}</studio>\n  <premiered>${item.createTime ? new Date(item.createTime).toISOString().slice(0, 10) : ''}</premiered>\n  <runtime>${Math.round((Number(item.durationMs) || 0) / 1000)}</runtime>\n  <thumb>${esc(item.coverUrl || '')}</thumb>\n  <rating>${Number(item.likes) || 0}</rating>\n  <id>${esc(awemeId)}</id>\n</episodedetails>\n`;
          const nf = path.join(outDir, base + '.nfo');
          await fsp.writeFile(nf, nfo, 'utf8');
          extras.push(path.basename(nf));
        }
      }
    } catch { }
    // 内嵌封面/章节会重写 mp4：文件大小会变、mtime 也会被 ffmpeg 改成当前时间，入库前重新校准
    try { const fin = fs.statSync(file).size; if (fin > 0) size = fin; } catch { }
    await fixTime(file);
    const workId = relSub ? idOf('video:' + path.join(relSub, fileName)) : idOf('video:' + relPrefix + authorName + '/' + fileName);
    const relPath = relSub ? path.join(relSub, fileName) : relPrefix + fileName;
    this.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,filename,rel_path,abs_path,size,mtime,cover_path,created_at,status,video_url,duration_ms,dy_create_time,year,quarter)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'ok',?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET abs_path=excluded.abs_path, size=excluded.size, mtime=excluded.mtime, status='ok',
        video_url=CASE WHEN excluded.video_url<>'' THEN excluded.video_url ELSE video_url END`)
      .run(workId, authorId, authorName, awemeId, 'video', title, fileName, relPath,
        file, size, Date.now(), coverPath, ct, usedUrl, Number(item.durationMs) || 0, ct, yq[0], yq[1]);
    if (pickedWidth || pickedHeight) {
      try { this.db.prepare('UPDATE work SET width=?,height=? WHERE id=?').run(pickedWidth, pickedHeight, workId); } catch { }
    }
    this.refreshCounts();
    const qualityLabel = Library.qualityLabel(pickedQuality, pickedWidth, pickedHeight);
    const audioLabel = audioLabelOf(pickedAudioCodec);
    // 画质/音质落库，播放页直接显示当前清晰度；官方封面优先缓存到缩略图目录（列表不再抽帧）
    try {
      this.db.prepare('UPDATE work SET width=?,height=?,quality_id=?,audio_codec=? WHERE id=?')
        .run(pickedWidth || 0, pickedHeight || 0, pickedQuality || 0, pickedAudioCodec || '', workId);
    } catch { }
    if (item.coverUrl) {
      try {
        const out = path.join(this.thumbDir, workId + '.jpg');
        const ok = await this.download(item.coverUrl, out);
        if (ok) {
          this.setCover(workId, out, 'bili');
          this.db.prepare("UPDATE work SET dy_cover_url=? WHERE id=?").run(item.coverUrl, workId);
        } else {
          this.db.prepare("UPDATE work SET dy_cover_url=CASE WHEN COALESCE(dy_cover_url,'')='' THEN ? ELSE dy_cover_url END WHERE id=?").run(item.coverUrl, workId);
        }
      } catch { }
    }
    onProgress({ phase: 'done', percent: 100, qualityId: pickedQuality, qualityLabel, width: pickedWidth, height: pickedHeight, audioLabel, audioCodec: pickedAudioCodec });
    return { ok: true, kind: item.kind === 'audio' || mediaMode === 'audio' ? 'audio' : 'video', workId, file, size, md: needMd, extras, qualityId: pickedQuality, qualityLabel, width: pickedWidth, height: pickedHeight, audioLabel, audioCodec: pickedAudioCodec };
  }

  // ---------- 归档整理：把视频移进 UP主/年份 目录 ----------
  async archiveWorks(ids = [], onProgress = () => { }, shouldStop = () => false) {
    const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
    const moved = [], skipped = [];
    for (let i = 0; i < list.length; i++) {
      if (shouldStop()) { onProgress({ done: i, total: list.length, current: '已请求取消' }); break; }
      const row = this.db.prepare('SELECT * FROM work WHERE id=?').get(list[i]);
      if (!row) { skipped.push({ id: list[i], reason: '记录不存在' }); continue; }
      if (row.kind !== 'video') { skipped.push({ id: row.id, reason: '仅支持归档视频文件' }); continue; }
      const ts = row.dy_create_time || row.created_at || Date.now();
      const year = new Date(ts).getFullYear();
      // UP主实际目录（点赞/收藏分组下是「我的点赞/UP主A」），归档要放进同一个位置
      const ar = this.db.prepare('SELECT dir_rel FROM author WHERE id=?').get(row.author_id);
      const authorDirRel = (ar && ar.dir_rel) || Library.safeName(row.author_name) || '未分组';
      const isGroup = /^(我的点赞|我的收藏)(?:\/|$)/.test(authorDirRel);
      const authorDir = path.join(this.sourceRoot, authorDirRel);
      const yearDir = path.join(authorDir, year + '年');
      const dest = path.join(yearDir, path.basename(row.abs_path));
      try {
        if (!isInside(this.sourceRoot, dest)) throw new Error('目标路径不合法');
        await fsp.mkdir(yearDir, { recursive: true });
        if (dest !== row.abs_path) await fsp.rename(row.abs_path, dest);
        // ID 规则必须与 scan() 一致：年份子目录里的视频是 idOf('video:年份文件名')；分组UP主还要带上「分组/UP主」
        const relNew = path.join(year + '年', path.basename(dest));
        const newId = idOf('video:' + (isGroup ? authorDirRel + '/' : '') + relNew);
        // rel_path 与 scan() 保持一致：分组UP主是「分组/年份/文件」
        const relForDb = (isGroup ? authorDirRel.split('/')[0] + '/' : '') + relNew;
        this.db.prepare('UPDATE work SET id=?, abs_path=?, rel_path=?, year=?, mix_id=NULL WHERE id=?')
          .run(newId, dest, relForDb, year, row.id);
        this.db.prepare('UPDATE collection_item SET work_id=? WHERE work_id=?').run(newId, row.id);
        // fav/watch 主键冲突时直接覆盖旧的
        try { this.db.prepare('UPDATE OR REPLACE fav SET work_id=? WHERE work_id=?').run(newId, row.id); } catch { }
        try { this.db.prepare('UPDATE OR REPLACE watch SET work_id=? WHERE work_id=?').run(newId, row.id); } catch { }
        moved.push({ id: row.id, to: dest, newId });
      } catch (e) {
        skipped.push({ id: row.id, reason: e.message });
      }
      onProgress({ done: i + 1, total: list.length, current: row.title || row.filename });
    }
    if (moved.length) {
      this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')");
      this.refreshCounts();
    }
    return { ok: true, moved: moved.length, skipped, items: moved, cancelled: !!shouldStop() };
  }

  // 把外部文件 / 文件夹（拖入）里的视频按「所在文件夹=UP主」入库；不再限制每个文件夹只收第一条
  async importPaths(paths) {
    const out = { authors: 0, works: 0, skipped: 0 };
    const roots = paths.filter((p) => fs.existsSync(p));
    const findWork = this.db.prepare('SELECT id FROM work WHERE abs_path=?');
    const upsert = this.db.prepare(`INSERT INTO work(id,author_id,author_name,douyin_id,kind,title,filename,rel_path,abs_path,size,mtime,duration_ms,width,height,cover_path,mix_id,year,quarter,created_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET abs_path=excluded.abs_path,size=excluded.size,mtime=excluded.mtime,title=excluded.title`);
    const upsertA = this.db.prepare(`INSERT INTO author(id,name,dir_rel,avatar_path,uid,douyin_id,signature,work_count,like_count,follower_count,following_count,sec_uid,avatar_url,dy_work_count,last_aweme_id,last_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,last_at=excluded.last_at`);
    const seenAuthors = new Set();
    const importVideo = async (dir, name) => {
      const file = path.join(dir, name);
      if (findWork.get(file)) { out.skipped++; return; }
      const authorName = path.basename(dir) || '导入';
      const aid = idOf('author:' + authorName);
      const st = await fsp.stat(file).catch(() => null);
      if (!st || !st.size) { out.skipped++; return; }
      if (!seenAuthors.has(aid)) {
        upsertA.run(aid, authorName, authorName, null, '', '', '', 0, 0, 0, 0, '', '', 0, '', Date.now());
        seenAuthors.add(aid);
        out.authors++;
      }
      const meta = parseName(name);
      upsert.run(idOf('import:' + file), aid, authorName, meta.id, 'video', meta.title || cleanTitle(name), name, name,
        file, st.size || 0, st.mtimeMs || Date.now(), 0, 0, 0, null, null, 0, 0, st.mtimeMs || Date.now(), 'ok');
      out.works++;
    };
    const walk = async (dir, depth) => {
      let ents = [];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (!e.isFile() || !VIDEO_EXT.has(path.extname(e.name).toLowerCase())) continue;
        await importVideo(dir, e.name);
      }
      if (depth < 3) for (const e of ents) if (e.isDirectory()) await walk(path.join(dir, e.name), depth + 1);
    };
    for (const p of roots) {
      const st = await fsp.stat(p).catch(() => null);
      if (!st) { out.skipped++; continue; }
      if (st.isDirectory()) await walk(p, 0);
      else if (VIDEO_EXT.has(path.extname(p).toLowerCase())) await importVideo(path.dirname(p), path.basename(p));
      else out.skipped++;
    }
    try { this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')"); } catch { }
    this.refreshCounts();
    return out;
  }

  toggleFav(workId) {
    const row = this.db.prepare('SELECT work_id FROM fav WHERE work_id=?').get(workId);
    if (row) { this.db.prepare('DELETE FROM fav WHERE work_id=?').run(workId); return false; }
    this.db.prepare('INSERT INTO fav(work_id,created_at) VALUES(?,?)').run(workId, Date.now());
    return true;
  }

  isFav(workId) { return !!this.db.prepare('SELECT 1 FROM fav WHERE work_id=?').get(workId); }

  toggleLike(workId) {
    const row = this.db.prepare('SELECT liked FROM like_state WHERE work_id=?').get(workId);
    const liked = row ? !row.liked : 1;
    this.db.prepare(`INSERT INTO like_state(work_id,liked,updated_at) VALUES(?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET liked=excluded.liked,updated_at=excluded.updated_at`)
      .run(workId, liked, Date.now());
    return !!liked;
  }

  isLiked(workId) { const r = this.db.prepare('SELECT liked FROM like_state WHERE work_id=?').get(workId); return !!(r && r.liked); }

  listFavs(offset = 0, limit = 60) {
    const items = this.db.prepare(`SELECT w.* FROM fav f JOIN work w ON w.id=f.work_id
      WHERE w.status='ok' ORDER BY f.created_at DESC LIMIT ? OFFSET ?`).all(limit, offset).map(mapWork);
    const total = this.db.prepare("SELECT COUNT(*) n FROM fav f JOIN work w ON w.id=f.work_id WHERE w.status='ok'").get().n;
    return { items, total };
  }

  saveWatch(workId, posMs, durMs, finished = false) {
    this.db.prepare(`INSERT INTO watch(work_id,pos_ms,dur_ms,updated_at,finished) VALUES(?,?,?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET pos_ms=excluded.pos_ms,dur_ms=excluded.dur_ms,updated_at=excluded.updated_at,finished=excluded.finished`)
      .run(workId, Math.max(0, Math.round(posMs)), Math.round(durMs || 0), Date.now(), finished ? 1 : 0);
    return true;
  }

  getWatch(workId) {
    return this.db.prepare('SELECT * FROM watch WHERE work_id=?').get(workId) || null;
  }

  listHistory(offset = 0, limit = 60) {
    const items = this.db.prepare(`SELECT w.*, h.pos_ms, h.dur_ms, h.updated_at FROM watch h JOIN work w ON w.id=h.work_id
      WHERE w.status='ok' ORDER BY h.updated_at DESC LIMIT ? OFFSET ?`).all(limit, offset)
      .map((r) => ({ ...mapWork(r), posMs: r.pos_ms, durMs: r.dur_ms, watchedAt: r.updated_at }));
    const total = this.db.prepare("SELECT COUNT(*) n FROM watch h JOIN work w ON w.id=h.work_id WHERE w.status='ok'").get().n;
    return { items, total };
  }

  // 单条 / 整表清理观看记录，历史页不必"只能全删"
  removeHistory(workId) {
    if (!workId) return 0;
    return this.db.prepare('DELETE FROM watch WHERE work_id=?').run(workId).changes;
  }

  clearHistory() {
    return this.db.prepare('DELETE FROM watch').run().changes;
  }

  historyCount() {
    return this.db.prepare('SELECT COUNT(*) n FROM watch').get().n;
  }

  // ---------- 回收站（软删除） ----------
  // 只改索引状态，绝不动磁盘文件：误删可以原样恢复，30 天后才清记录
  trashWorks(ids = []) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!list.length) return { ok: true, n: 0 };
    const st = this.db.prepare('UPDATE work SET status=?, trashed_at=? WHERE id=?');
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const id of list) n += st.run('trash', Date.now(), id).changes;
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.refreshCounts();
    return { ok: true, n };
  }

  restoreWorks(ids = []) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    const st = this.db.prepare("UPDATE work SET status='ok', trashed_at=NULL WHERE id=?");
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const id of list) n += st.run(id).changes;
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.refreshCounts();
    return { ok: true, n };
  }

  listTrash({ offset = 0, limit = 60 } = {}) {
    const rows = this.db.prepare("SELECT * FROM work WHERE status='trash' ORDER BY trashed_at DESC LIMIT ? OFFSET ?")
      .all(limit, offset).map((r) => ({ ...mapWork(r), trashedAt: r.trashed_at || 0 }));
    const total = this.db.prepare("SELECT COUNT(*) n FROM work WHERE status='trash'").get().n;
    return { items: rows, total };
  }

  purgeTrash(days = 30) {
    const before = Date.now() - Math.max(0, days) * 86400000;
    const ids = this.db.prepare("SELECT id FROM work WHERE status='trash' AND COALESCE(trashed_at,0) < ?").all(before).map((r) => r.id);
    return this.purgeWorks(ids);
  }

  // 只删索引记录，磁盘文件永远不动
  purgeWorks(ids = []) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!list.length) return { n: 0 };
    this.db.exec('BEGIN');
    try {
      for (const id of list) {
        this.db.prepare('DELETE FROM collection_item WHERE work_id=?').run(id);
        this.db.prepare('DELETE FROM fav WHERE work_id=?').run(id);
        this.db.prepare('DELETE FROM watch WHERE work_id=?').run(id);
        this.db.prepare('DELETE FROM like_state WHERE work_id=?').run(id);
        this.db.prepare('DELETE FROM comment WHERE work_id=?').run(id);
        this.db.prepare('DELETE FROM work WHERE id=?').run(id);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.refreshCounts();
    return { n: list.length };
  }

  // 暂时屏蔽：只退出采集/自动追更，不隐藏UP主、不动视频
  setAuthorBlocked(authorId, blocked) {
    const a = this.db.prepare('SELECT id FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare('UPDATE author SET blocked=? WHERE id=?').run(blocked ? 1 : 0, authorId);
    return { ok: true, blocked: !!blocked };
  }

  // 恢复采集项目 / 被移除UP主。旧版「删除UP主」会连带视频进回收站，仅在 hidden=1 时还原。
  restoreAuthor(authorId) {
    const a = this.db.prepare('SELECT id,hidden FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare('UPDATE author SET hidden=0, collect_removed=0, collect_dismissed=0 WHERE id=?').run(authorId);
    let ids = [];
    if (a.hidden) {
      ids = this.db.prepare("SELECT id FROM work WHERE author_id=? AND status='trash'").all(authorId).map((r) => r.id);
      if (ids.length) this.restoreWorks(ids);
    }
    return { ok: true, hidden: false, removed: false, n: ids.length };
  }

  // 采集列表删除：只退出采集项目，不隐藏媒体库UP主，也不动任何本地视频
  setCollectRemoved(authorId, removed) {
    const a = this.db.prepare('SELECT id FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare('UPDATE author SET collect_removed=? WHERE id=?').run(removed ? 1 : 0, authorId);
    return { ok: true, removed: !!removed };
  }

  // 彻底移出采集项目列表：采集列表不再显示，但媒体库UP主、视频和关注页都保留
  dismissCollectProject(authorId) {
    const a = this.db.prepare('SELECT id FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare('UPDATE author SET collect_removed=1, collect_dismissed=1 WHERE id=?').run(authorId);
    return { ok: true, dismissed: true };
  }

  // 迁移/重命名UP主目录（素材根目录下），同步重算UP主/视频/合集 ID 与全部路径，扫描后不会出现重复UP主
  migrateAuthorDir(authorId, rawNewName) {
    const a = this.db.prepare('SELECT id,name,dir_rel FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    const oldRel = String(a.dir_rel || a.name || '');
    if (!oldRel || /[\\/]/.test(oldRel)) return { ok: false, error: '虚拟分组目录不能修改保存位置' };
    const newName = String(rawNewName || '').trim();
    if (!newName) return { ok: false, error: '新目录名不能为空' };
    if (/[\\/:*?"<>|]/.test(newName) || newName === '.' || newName === '..' || newName.length > 80) return { ok: false, error: '目录名包含非法字符（\\ / : * ? " < > |）或过长' };
    if (newName === oldRel) return { ok: true, id: authorId, unchanged: true, dirRel: newName };
    const root = this.sourceRoot;
    if (!root) return { ok: false, error: '尚未设置素材根目录' };
    const dup = this.db.prepare('SELECT id FROM author WHERE (dir_rel=? OR name=?) AND id<>? LIMIT 1').get(newName, newName, authorId);
    const oldAbs = path.join(root, oldRel), newAbs = path.join(root, newName);
    if (dup || fs.existsSync(newAbs)) return { ok: false, error: `目标目录已存在：${newName}` };
    const works = this.db.prepare('SELECT id,kind,rel_path,abs_path,mix_id FROM work WHERE author_id=?').all(authorId);
    const mixes = this.db.prepare('SELECT id,dir_rel FROM mix WHERE author_id=?').all(authorId);
    const newAuthorId = idOf('author:' + newName);
    const mixMap = new Map(mixes.map((m) => [m.id, idOf('mix:' + newName + '/' + (m.dir_rel || ''))]));
    const workMap = new Map(works.map((w) => [w.id, idOf(w.kind + ':' + newName + '/' + w.rel_path)]));
    const moved = fs.existsSync(oldAbs);
    if (moved) {
      try { fs.renameSync(oldAbs, newAbs); } catch (e) { return { ok: false, error: '移动目录失败：' + e.message }; }
    }
    try {
      this.db.exec('BEGIN');
      this.db.prepare('UPDATE author SET id=?, name=?, dir_rel=? WHERE id=?').run(newAuthorId, newName, newName, authorId);
      for (const m of mixes) {
        this.db.prepare('UPDATE mix SET id=?, author_id=? WHERE id=?').run(mixMap.get(m.id), newAuthorId, m.id);
      }
      for (const w of works) {
        const nid = workMap.get(w.id);
        const abs = String(w.abs_path || '');
        const nabs = abs.toLowerCase().startsWith(oldAbs.toLowerCase()) ? newAbs + abs.slice(oldAbs.length) : abs;
        const nmix = w.mix_id ? (mixMap.get(w.mix_id) || w.mix_id) : null;
        this.db.prepare('UPDATE work SET id=?, author_id=?, author_name=?, abs_path=?, mix_id=? WHERE id=?').run(nid, newAuthorId, newName, nabs, nmix, w.id);
        for (const tb of ['comment', 'fav', 'watch', 'like_state', 'collection_item', 'work_fp']) {
          try { this.db.prepare(`UPDATE ${tb} SET work_id=? WHERE work_id=?`).run(nid, w.id); } catch { }
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { }
      if (moved) { try { fs.renameSync(newAbs, oldAbs); } catch { } }
      return { ok: false, error: '更新数据库失败：' + e.message };
    }
    return { ok: true, oldId: authorId, id: newAuthorId, name: newName, dirRel: newName, works: works.length };
  }

  // 从UP主集合移除：只隐藏UP主入口/跳过目录扫描，不把已有视频放进回收站
  setAuthorHidden(authorId, hidden) {
    const a = this.db.prepare('SELECT id,name FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare('UPDATE author SET hidden=? WHERE id=?').run(hidden ? 1 : 0, authorId);
    return { ok: true, hidden: !!hidden, n: 0 };
  }

  // ---------- 评论 ----------
  saveComments(workId, items = []) {
    const ins = this.db.prepare(`INSERT INTO comment(id,work_id,user_name,text,like_count,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET like_count=excluded.like_count, text=excluded.text`);
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const c of items) {
        if (!c || !c.id) continue;
        ins.run(String(c.id), workId, c.user || c.nickname || '', c.text || '', c.likes || 0, c.createTime || Date.now());
        n++;
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); }
    return n;
  }

  listComments(workId, { offset = 0, limit = 50 } = {}) {
    const items = this.db.prepare('SELECT * FROM comment WHERE work_id=? ORDER BY like_count DESC, created_at DESC LIMIT ? OFFSET ?')
      .all(workId, limit, offset);
    const total = this.db.prepare('SELECT COUNT(*) n FROM comment WHERE work_id=?').get(workId).n;
    return { items: items.map((c) => ({ id: c.id, user: c.user_name, text: c.text, likes: c.like_count, at: c.created_at })), total };
  }

  async ensureThumb(workId, opt = {}) {
    const row = this.db.prepare('SELECT id,abs_path,cover_path,cover_from,dy_cover_url,douyin_id,dy_checked FROM work WHERE id=?').get(workId);
    if (!row) return null;
    const out = path.join(this.thumbDir, workId + '.jpg');
    // 1) 缓存文件在就直接用：即便 cover_path 索引丢了（扫描中断/写入被锁），也不再重跑 ffmpeg
    if (fs.existsSync(out)) {
      if (row.cover_path !== out) this.setCover(workId, out, row.cover_from || 'auto');
      return out;
    }
    // 2) 只有已知B站封面地址（同步过的视频）才走网络，且每个视频最多试一次；
    //    详情接口不再挡在列表渲染路径上，否则 60 张卡片会排队卡十几秒到几分钟
    if (row.dy_cover_url && !this.thumbDyTried.has(workId)) {
      this.thumbDyTried.add(workId);
      if (await this.download(row.dy_cover_url, out)) {
        this.setCover(workId, out, 'dy');
        return out;
      }
    }
    // 3) 本地抽帧：失败的视频短时间内不再重试，避免滚动时反复起 ffmpeg
    const failedAt = this.thumbFailed.get(workId);
    if (failedAt && Date.now() - failedAt < 10 * 60 * 1000) return null;
    if (this.thumbWaiters.has(workId)) return this.thumbWaiters.get(workId);
    const p = new Promise((resolve) => {
      const job = { workId, src: row.abs_path, out, resolve };
      // 预热批量任务排到队尾，保证用户当前看到的卡片先出图
      if (opt.low) this.thumbQueueLow.push(job); else this.thumbQueue.push(job);
      this.pumpThumbs();
    });
    this.thumbWaiters.set(workId, p);
    return p;
  }

  setCover(workId, file, from) {
    try { this.db.prepare('UPDATE work SET cover_path=?,cover_from=? WHERE id=?').run(file, from || 'auto', workId); } catch { }
  }

  // 用 ffmpeg 探测本地音轨编码（旧下载记录没存 audio_codec 时调用），并回写数据库
  // 回填旧扫描记录的时长/分辨率（ffmpeg -i 读容器头，很快）；并发 3 路
  async backfillWorkMeta(onProgress = () => { }, shouldStop = () => false) {
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT id,abs_path FROM work WHERE status='ok' AND kind='video' AND abs_path<>''
        AND (COALESCE(duration_ms,0)=0 OR COALESCE(width,0)=0 OR COALESCE(height,0)=0)`).all();
    } catch { return { done: 0, updated: 0, total: 0, finished: true }; }
    const total = rows.length;
    if (!total) return { done: 0, updated: 0, total: 0, finished: true };
    const upd = this.db.prepare(`UPDATE work SET
      duration_ms=CASE WHEN ?>0 THEN ? ELSE duration_ms END,
      width=CASE WHEN ?>0 THEN ? ELSE width END,
      height=CASE WHEN ?>0 THEN ? ELSE height END WHERE id=?`);
    let idx = 0, done = 0, updated = 0;
    const probe = (file) => new Promise((resolve) => {
      try {
        execFile(ffmpegBinPath(), ['-hide_banner', '-i', file], { timeout: 12000, windowsHide: true, maxBuffer: 512 * 1024 }, (err, so, se) => {
          const text = String(se || so || '');
          const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
          const dur = dm ? Math.round((Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) * 1000) : 0;
          let w = 0, h = 0, best = 0;
          for (const line of text.split(/\r?\n/)) {
            if (!/Stream #\d+:\d+.*Video:/.test(line)) continue;
            const m = /(\d{2,5})x(\d{2,5})/.exec(line);
            if (m) { const ww = Number(m[1]), hh = Number(m[2]); if (ww * hh > best) { best = ww * hh; w = ww; h = hh; } }
          }
          resolve({ dur, w, h });
        });
      } catch { resolve({ dur: 0, w: 0, h: 0 }); }
    });
    const worker = async () => {
      while (idx < rows.length && !shouldStop()) {
        const r = rows[idx++];
        try {
          if (r.abs_path && fs.existsSync(r.abs_path)) {
            const m = await probe(r.abs_path);
            if (m.dur > 0 || m.w > 0 || m.h > 0) {
              upd.run(m.dur, m.dur, m.w, m.w, m.h, m.h, r.id);
              updated++;
            }
          }
        } catch (e) { logError('backfillWorkMeta', e); }
        done++;
        if (done % 10 === 0) onProgress({ done, total, updated });
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, total) }, worker));
    onProgress({ done, total, updated, finished: true });
    return { done, updated, total, finished: true };
  }

  probeAudio(workId) {
    let row = null;
    try { row = this.db.prepare('SELECT id,abs_path,audio_codec FROM work WHERE id=?').get(workId); } catch { return { codec: '', label: '' }; }
    if (!row) return { codec: '', label: '' };
    const labelOf = (c) => audioLabelFromCodec(c) || (c ? String(c).toUpperCase() : '');
    if (row.audio_codec) return { codec: row.audio_codec, label: labelOf(row.audio_codec) };
    if (!row.abs_path || !fs.existsSync(row.abs_path)) return { codec: '', label: '' };
    return new Promise((resolve) => {
      execFile(ffmpegBinPath(), ['-hide_banner', '-i', row.abs_path], { timeout: 15000, windowsHide: true }, (err, so, se) => {
        const m = /Stream #\d+:\d+.*Audio:\s*([a-zA-Z0-9_]+)/.exec(String(se || ''));
        const codec = m ? m[1].toLowerCase() : '';
        const label = labelOf(codec);
        if (codec) {
          try { this.db.prepare('UPDATE work SET audio_codec=? WHERE id=?').run(codec, workId); } catch { }
        }
        resolve({ codec, label });
      });
    });
  }

  // 回填官方封面：采集/全量扫描时拿到 B 站 pic 地址后，覆盖旧的抽帧缩略图
  async saveOfficialCover(awemeId, coverUrl) {
    const id = String(awemeId || '').trim();
    const url = String(coverUrl || '').trim();
    if (!id || !url) return 0;
    let rows = [];
    try { rows = this.db.prepare("SELECT id,cover_from FROM work WHERE douyin_id=? AND kind='video'").all(id); } catch { return 0; }
    let n = 0;
    for (const r of rows) {
      const out = path.join(this.thumbDir, r.id + '.jpg');
      let ok = false;
      try { ok = r.cover_from === 'bili' && fs.existsSync(out) && fs.statSync(out).size > 100; } catch { ok = false; }
      if (!ok) ok = await this.download(url, out);
      if (ok) {
        this.setCover(r.id, out, 'bili');
        n++;
      }
      try {
        this.db.prepare("UPDATE work SET dy_cover_url=CASE WHEN COALESCE(dy_cover_url,'')='' THEN ? ELSE dy_cover_url END WHERE id=?").run(url, r.id);
      } catch { }
    }
    return n;
  }

  // 单条视频详情补数据（封面/标题/互动数/MID），结果落库
  async fetchDetail(awemeId) {
    try {
      const dy = require('./bilibili').default;
      const d = await dy.detail(awemeId);
      if (!d) return null;
      this.db.prepare(`UPDATE work SET dy_desc=CASE WHEN length(?)>0 THEN ? ELSE dy_desc END,
        dy_likes=?, dy_comments=?, dy_collects=?, dy_shares=?, dy_plays=?, dy_cover_url=?, dy_duration_ms=?, dy_synced_at=?
        WHERE douyin_id=?`)
        .run(d.desc, d.desc, d.likes, d.comments, d.collects, d.shares, d.plays, d.coverUrl || '', d.durationMs || 0, Date.now(), awemeId);
      // 详情接口只回写视频字段，不再改UP主身份：按视频反查 author 可能因重复视频/错位数据把UP主 MID 改错
      try {
        const { BrowserWindow } = require('electron');
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send('work:dy', { awemeId, likes: d.likes, desc: d.desc });
        }
      } catch { }
      return d;
    } catch { return null; }
  }

  async download(url, out) {
    const net = electronNet();
    if (!net) return false;
    try {
      const res = await net.fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) return false;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) return false;
      fs.writeFileSync(out, buf);
      return true;
    } catch { return false; }
  }

  async ensureAvatar(authorId) {
    const row = this.db.prepare('SELECT id,avatar_path,avatar_url,sec_uid FROM author WHERE id=?').get(authorId);
    if (!row) return null;
    if (row.avatar_path && fs.existsSync(row.avatar_path)) {
      try { this.saveAvatarToAuthorDir(authorId, row.avatar_path); } catch (e) { logError('saveAvatarToAuthorDir:cache', e); }
      return row.avatar_path;
    }
    let url = row.avatar_url;
    if (!url && row.sec_uid) {
      const p = await require('./bilibili').default.profile(row.sec_uid).catch(() => null);
      if (p) {
        url = p.avatar || '';
        if (url) this.db.prepare('UPDATE author SET avatar_url=? WHERE id=?').run(url, authorId);
        if (p.signature || p.douyinId) this.db.prepare(`UPDATE author SET
          dy_signature=CASE WHEN length(?)>0 THEN ? ELSE dy_signature END,
          douyin_id=CASE WHEN length(douyin_id)>0 THEN douyin_id ELSE ? END WHERE id=?`)
          .run(p.signature || '', p.signature || '', p.douyinId || '', authorId);
      }
    }
    if (!url) return null;
    const out = path.join(this.avatarDir, authorId + '.jpg');
    if (fs.existsSync(out) || await this.download(url, out)) {
      this.db.prepare('UPDATE author SET avatar_path=? WHERE id=?').run(out, authorId);
      try { this.saveAvatarToAuthorDir(authorId, out); } catch (e) { logError('saveAvatarToAuthorDir:download', e); }
      return out;
    }
    return null;
  }

  // 批量补头像：有头像地址直接下，没有就按 MID 拉资料，不因缺 MID 被整体跳过
  async fillAvatars({ onProgress = () => { }, shouldStop = () => false } = {}) {
    const miss = this.db.prepare('SELECT id,name,avatar_path FROM author').all()
      .filter((r) => !r.avatar_path || !fs.existsSync(r.avatar_path));
    let ok = 0;
    for (const r of miss) {
      if (shouldStop()) break;
      const got = await this.ensureAvatar(r.id).catch(() => null);
      if (got) { ok++; onProgress({ name: r.name, avatar: got }); }
      await new Promise((res) => setTimeout(res, 1200));
    }
    return { total: miss.length, ok };
  }

  pumpThumbs() {
    while (this.thumbRunning < 3 && (this.thumbQueue.length || this.thumbQueueLow.length)) {
      const job = this.thumbQueue.shift() || this.thumbQueueLow.shift();
      this.thumbRunning++;
      // thumbnail 滤镜在前 10 秒里挑最具代表性的一帧，避开黑场/转场
      const args = ['-y', '-v', 'error', '-ss', '2', '-t', '10', '-i', job.src, '-map', '0:v:0',
        '-vf', 'thumbnail=100,scale=360:-2', '-frames:v', '1', '-q:v', '4', job.out];
      const retry = ['-y', '-v', 'error', '-i', job.src, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', job.out];
      const run = (a, next) => execFile(ffmpegBinPath(), a, { timeout: 30000, windowsHide: true }, (err) => {
        if (!err && fs.existsSync(job.out)) return finish(true);
        if (next) return run(next, null);
        finish(false);
      });
      const finish = (ok) => {
        this.thumbRunning--;
        this.thumbWaiters.delete(job.workId);
        if (ok) {
          this.thumbFailed.delete(job.workId);
          this.setCover(job.workId, job.out, 'auto');
          job.resolve(job.out);
        } else {
          this.thumbFailed.set(job.workId, Date.now());
          job.resolve(null);
        }
        this.pumpThumbs();
      };
      run(args, retry);
    }
  }

  // 老库回填UP主资料（作者信息.txt 里的 MID / 头像地址 / B站作品数）
  async backfillAuthors() {
    const rows = this.db.prepare("SELECT id,dir_rel,sec_uid,avatar_url,avatar_path FROM author WHERE sec_uid IS NULL OR sec_uid='' OR avatar_url IS NULL OR avatar_path IS NULL").all();
    let n = 0;
    for (const a of rows) {
      const dir = path.join(this.sourceRoot, a.dir_rel);
      const info = await this.readAuthorInfo(path.join(dir, '作者信息.txt'));
      const avatar = a.avatar_path || await this.pickFile(dir, ['作者头像.jpg', '作者头像.png', 'avatar.jpg']);
      if (!Object.keys(info).length) continue;
      this.db.prepare(`UPDATE author SET sec_uid=?, avatar_url=?, dy_work_count=?, last_aweme_id=?, avatar_path=?,
        signature=CASE WHEN length(signature)>0 THEN signature ELSE ? END WHERE id=?`)
        .run(info['作者SEC_UID'] || a.sec_uid || '', info['头像地址'] || a.avatar_url || '',
          Number(info['作品数'] || 0), info['最后作品ID'] || '', avatar, info['签名'] || '', a.id);
      n++;
    }
    if (n) this.meta('author_backfill', new Date().toISOString());
    return n;
  }

  authorsForSync() {
    return this.db.prepare('SELECT id,name,sec_uid FROM author ORDER BY last_at DESC').all();
  }

  // 拉一位UP主的B站资料 + 最近若干页视频，并回填到本地同名视频上
  // B站合集/系列同步：把作者空间里的合集落成本地合集，并按 BV 号把本地视频归进去。
  // 只改 source=bili 的合集，目录扫描出来的本地合集和已有手动归类保持不动。
  async syncAuthorCollections(authorId, dy) {
    const a = this.db.prepare('SELECT id,name,sec_uid FROM author WHERE id=?').get(authorId);
    if (!a) return { skipped: 'no-author', collections: 0, matched: 0 };
    if (!a.sec_uid) return { skipped: 'missing-sec', collections: 0, matched: 0 };
    if (!dy || typeof dy.collections !== 'function') return { skipped: 'no-api', collections: 0, matched: 0 };
    const cols = await dy.collections(a.sec_uid);
    const list = Array.isArray(cols) ? cols : [];
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const oldMixes = db.prepare("SELECT id FROM mix WHERE author_id=? AND (source='bili' OR COALESCE(bili_id,'')<>'')").all(authorId).map((r) => r.id);
      const oldSet = new Set(oldMixes);
      const clearSt = db.prepare('UPDATE work SET mix_id=NULL WHERE author_id=? AND mix_id=?');
      for (const id of oldMixes) clearSt.run(authorId, id);
      const upMix = db.prepare(`INSERT INTO mix(id,author_id,title,dir_rel,cover_path,item_count,source,bili_kind,bili_id,cover_url,description,remote_total,synced_at)
        VALUES(?,?,?,'',NULL,0,'bili',?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET author_id=excluded.author_id, title=excluded.title, source='bili',
          bili_kind=excluded.bili_kind, bili_id=excluded.bili_id, cover_url=excluded.cover_url,
          description=excluded.description, remote_total=excluded.remote_total, synced_at=excluded.synced_at`);
      const newIds = new Set();
      const now = Date.now();
      for (const c of list) {
        if (!c || !c.sid) continue;
        const kind = c.kind === 'series' ? 'series' : 'season';
        const id = idOf('mix:bili:' + a.id + ':' + kind + ':' + c.sid);
        if (newIds.has(id)) continue;
        newIds.add(id);
        upMix.run(id, a.id, String(c.title || '未命名合集').slice(0, 200), kind, String(c.sid), String(c.cover || ''),
          String(c.description || '').slice(0, 500), Number(c.total) || (Array.isArray(c.bvids) ? c.bvids.length : 0), now);
      }
      const works = db.prepare("SELECT id,douyin_id,mix_id FROM work WHERE author_id=? AND status='ok' AND COALESCE(douyin_id,'')<>''").all(authorId);
      const byBv = new Map();
      for (const w of works) {
        const k = String(w.douyin_id).trim();
        if (!byBv.has(k)) byBv.set(k, []);
        byBv.get(k).push(w);
      }
      const setMix = db.prepare('UPDATE work SET mix_id=? WHERE id=?');
      const assigned = new Set();
      let matched = 0, totalWorks = works.length;
      for (const c of list) {
        if (!c || !c.sid) continue;
        const kind = c.kind === 'series' ? 'series' : 'season';
        const id = idOf('mix:bili:' + a.id + ':' + kind + ':' + c.sid);
        for (const bv of (Array.isArray(c.bvids) ? c.bvids : [])) {
          const rows = byBv.get(String(bv).trim());
          if (!rows) continue;
          for (const w of rows) {
            if (assigned.has(w.id)) continue;
            const cur = w.mix_id || '';
            if (cur && !oldSet.has(cur)) continue;   // 已有目录合集的视频不覆盖
            setMix.run(id, w.id);
            assigned.add(w.id);
            matched++;
          }
        }
      }
      for (const oldId of oldMixes) if (!newIds.has(oldId)) db.prepare('DELETE FROM mix WHERE id=?').run(oldId);
      db.exec('COMMIT');
      this.meta('collections_synced_at', now);
      this.refreshCounts();
      return { ok: true, collections: newIds.size, matched, totalWorks, byKind: { season: list.filter((c) => c && c.kind !== 'series').length, series: list.filter((c) => c && c.kind === 'series').length } };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { }
      throw e;
    }
  }

  // 一次性回填：把本地所有已绑定MID的UP主的B站合集拉下来，并检查全部本地视频归属
  async syncAllAuthorCollections(dy, { force = false } = {}) {
    if (!force && this.meta('collections_backfilled_at')) return { ok: true, skipped: true, authors: 0, collections: 0, matched: 0 };
    const rows = this.db.prepare("SELECT id,name,sec_uid FROM author WHERE COALESCE(sec_uid,'')<>'' ORDER BY name").all();
    const out = { ok: true, authors: 0, collections: 0, matched: 0, failed: [] };
    for (const a of rows) {
      try {
        const r = await this.syncAuthorCollections(a.id, dy);
        out.authors++;
        out.collections += Number(r.collections) || 0;
        out.matched += Number(r.matched) || 0;
      } catch (e) {
        out.failed.push({ name: a.name, error: e.message });
      }
      await new Promise((r) => setTimeout(r, 900));
    }
    if (!out.failed.length) this.meta('collections_backfilled_at', Date.now());
    return out;
  }

  // 仅采集模式：保存UP主空间列表元数据（不下载文件）；重复扫描只更新封面/标题/分P
  stageWork(authorId, authorName, item) {
    if (!authorId || !item || !item.awemeId) return { inserted: false };
    const bvid = String(item.awemeId).trim();
    if (!/^BV[0-9A-Za-z]+$/.test(bvid)) return { inserted: false };
    const id = 'stg:' + authorId + ':' + bvid;
    const ex = this.db.prepare('SELECT id FROM staged_work WHERE author_id=? AND bvid=?').get(authorId, bvid);
    this.db.prepare(`INSERT INTO staged_work(id,author_id,author_name,bvid,cid,title,cover_url,duration_ms,create_time,plays,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(author_id,bvid) DO UPDATE SET author_name=excluded.author_name,
        cid=CASE WHEN excluded.cid>0 THEN excluded.cid ELSE staged_work.cid END,
        title=excluded.title, cover_url=excluded.cover_url, duration_ms=excluded.duration_ms,
        create_time=excluded.create_time, plays=excluded.plays,
        updated_at=CASE WHEN staged_work.title<>excluded.title OR staged_work.cover_url<>excluded.cover_url OR staged_work.duration_ms<>excluded.duration_ms THEN excluded.updated_at ELSE staged_work.updated_at END`)
      .run(id, authorId, String(authorName || ''), bvid, Number(item.cid) || 0, String(item.desc || item.title || '').slice(0, 500),
        String(item.coverUrl || ''), Number(item.durationMs) || 0, Number(item.createTime) || 0, Number(item.plays) || 0, Date.now());
    return { inserted: !ex, id };
  }

  stagedList({ authorId, ids = null, offset = 0, limit = 60 } = {}) {
    if (!authorId) return [];
    const lim = Math.max(1, Math.min(2000, Number(limit) || 60));
    const off = Math.max(0, Number(offset) || 0);
    let rows;
    if (Array.isArray(ids) && ids.length) {
      const ph = ids.map(() => '?').join(',');
      rows = this.db.prepare(`SELECT * FROM staged_work WHERE author_id=? AND id IN (${ph}) ORDER BY create_time DESC LIMIT ?`).all(authorId, ...ids.map(String), lim);
    } else {
      rows = this.db.prepare('SELECT * FROM staged_work WHERE author_id=? ORDER BY create_time DESC, id DESC LIMIT ? OFFSET ?').all(authorId, lim, off);
    }
    const localSt = this.db.prepare("SELECT id FROM work WHERE author_id=? AND douyin_id=? AND status='ok' ORDER BY created_at DESC LIMIT 1");
    const localCnt = this.db.prepare("SELECT COUNT(*) n FROM work WHERE author_id=? AND douyin_id=? AND status='ok'");
    const a = this.db.prepare('SELECT sec_uid,name FROM author WHERE id=?').get(authorId) || {};
    const decMap = this.collectDecisionMap(authorId);
    return rows.map((s) => {
      const lw = localSt.get(authorId, s.bvid);
      const n = localCnt.get(authorId, s.bvid).n || 0;
      const dec = decMap.get(String(s.bvid)) || {};
      return {
        id: s.id, bvid: s.bvid, cid: Number(s.cid) || 0, title: s.title || '', desc: s.title || '',
        cover: s.cover_url || '', coverUrl: s.cover_url || '', authorId, authorName: s.author_name || a.name || '',
        author: s.author_name || a.name || '', biliMid: a.sec_uid || '',
        durationMs: Number(s.duration_ms) || 0, createdAt: Number(s.create_time) || 0,
        plays: Number(s.plays) || 0, likes: 0, kind: 'video', online: true, staged: true,
        localId: lw ? lw.id : '', localCount: n,
        skipped: !!dec.skipAt, manual: !!dec.manualAt,
      };
    });
  }

  stagedExists(authorId, bvid) {
    if (!authorId || !bvid) return false;
    return !!this.db.prepare('SELECT 1 FROM staged_work WHERE author_id=? AND bvid=? LIMIT 1').get(String(authorId), String(bvid));
  }

  collectDecisionMap(authorId) {
    const map = new Map();
    if (!authorId) return map;
    try {
      for (const r of this.db.prepare('SELECT bvid, manual_at, skip_at FROM collect_decision WHERE author_id=?').all(String(authorId))) {
        map.set(String(r.bvid), { manualAt: Number(r.manual_at) || 0, skipAt: Number(r.skip_at) || 0 });
      }
    } catch { }
    return map;
  }

  markCollectManual(authorId, bvid) {
    if (!authorId || !bvid) return false;
    const now = Date.now();
    this.db.prepare(`INSERT INTO collect_decision(author_id,bvid,manual_at,skip_at) VALUES(?,?,?,0)
      ON CONFLICT(author_id,bvid) DO UPDATE SET manual_at=excluded.manual_at, skip_at=0`).run(String(authorId), String(bvid), now);
    return true;
  }

  clearCollectSkip(authorId, bvid) {
    if (!authorId || !bvid) return false;
    this.db.prepare('UPDATE collect_decision SET skip_at=0 WHERE author_id=? AND bvid=?').run(String(authorId), String(bvid));
    return true;
  }

  // 用户在单作者采集列表点「下载选中」：选中的记为手动下载，其余未下载的记为主动不下载
  markStagedSelection(authorId, selectedBvids = []) {
    if (!authorId) return { manual: 0, skipped: 0 };
    const sel = new Set((Array.isArray(selectedBvids) ? selectedBvids : []).map(String));
    const staged = this.db.prepare('SELECT bvid FROM staged_work WHERE author_id=?').all(String(authorId));
    const local = new Set((this.db.prepare("SELECT DISTINCT douyin_id FROM work WHERE author_id=? AND status='ok'").all(String(authorId)) || []).map((r) => String(r.douyin_id)));
    const now = Date.now();
    const upSel = this.db.prepare(`INSERT INTO collect_decision(author_id,bvid,manual_at,skip_at) VALUES(?,?,?,0)
      ON CONFLICT(author_id,bvid) DO UPDATE SET manual_at=CASE WHEN collect_decision.manual_at>0 THEN collect_decision.manual_at ELSE excluded.manual_at END, skip_at=0`);
    const upSkip = this.db.prepare(`INSERT INTO collect_decision(author_id,bvid,manual_at,skip_at) VALUES(?,?,0,?)
      ON CONFLICT(author_id,bvid) DO UPDATE SET skip_at=excluded.skip_at`);
    const clearSkip = this.db.prepare('UPDATE collect_decision SET skip_at=0 WHERE author_id=? AND bvid=?');
    let manual = 0, skipped = 0;
    try {
      this.db.exec('BEGIN');
      for (const r of staged) {
        const bv = String(r.bvid);
        if (sel.has(bv)) {
          if (local.has(bv)) clearSkip.run(String(authorId), bv);
          else { upSel.run(String(authorId), bv, now); manual++; }
        } else if (!local.has(bv)) {
          upSkip.run(String(authorId), bv, now);
          skipped++;
        } else {
          clearSkip.run(String(authorId), bv);
        }
      }
      this.db.exec('COMMIT');
    } catch { try { this.db.exec('ROLLBACK'); } catch { } return { manual: 0, skipped: 0 }; }
    return { manual, skipped };
  }

  stagedStats(authorId) {
    if (!authorId) return { count: 0, localCount: 0, updatedAt: 0 };
    const s = this.db.prepare('SELECT COUNT(*) n, COALESCE(MAX(updated_at),0) u FROM staged_work WHERE author_id=?').get(authorId);
    const l = this.db.prepare("SELECT COUNT(*) n, COALESCE(MAX(mtime),0) u FROM work WHERE author_id=? AND status='ok'").get(authorId);
    const d = this.db.prepare('SELECT COALESCE(MAX(skip_at),0) s, COALESCE(MAX(manual_at),0) m FROM collect_decision WHERE author_id=?').get(authorId) || {};
    return { count: s.n || 0, updatedAt: s.u || 0, localCount: l.n || 0, localUpdatedAt: l.u || 0, decidedAt: Math.max(Number(d.s) || 0, Number(d.m) || 0) };
  }

  // 从磁盘彻底删除（不是回收站）：删视频文件+同名旁挂字幕/弹幕/NFO/封面+缓存缩略图，再清全部索引关联
  deleteWorksFromDisk(ids = []) {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean))];
    if (!list.length) return { ok: false, error: '没有选中视频', deleted: 0, files: 0, skipped: [] };
    const root = String(this.sourceRoot || this.meta('source_root') || '').trim();
    if (!root) return { ok: false, error: '尚未设置素材根目录', deleted: 0, files: 0, skipped: [] };
    const sidecar = (tail) => {
      const t = String(tail || '').toLowerCase();
      return /^\.(md|nfo|chapters\.txt|ass|srt|lrc|txt|json|xml|jpg|jpeg|png|webp)$/.test(t)
        || /^\.danmaku\.(xml|ass|json)$/.test(t)
        || /^\.[a-z0-9_-]+\.(srt|ass|lrc|txt|json)$/.test(t);
    };
    const deletedIds = [], skipped = [];
    let files = 0, missing = 0;
    for (const id of list) {
      const w = this.db.prepare('SELECT id,abs_path FROM work WHERE id=?').get(id);
      if (!w) { skipped.push({ id, error: '记录不存在' }); continue; }
      const fp = path.resolve(String(w.abs_path || ''));
      if (!w.abs_path || !isInside(root, fp) || fp === path.resolve(root)) { skipped.push({ id, error: '文件不在素材根目录内，拒绝删除' }); continue; }
      try {
        if (fs.existsSync(fp)) { fs.unlinkSync(fp); files++; } else missing++;
        const dir = path.dirname(fp);
        const base = path.basename(fp, path.extname(fp));
        let entries = [];
        try { entries = fs.readdirSync(dir); } catch { entries = []; }
        for (const name of entries) {
          if (name === path.basename(fp) || !name.startsWith(base + '.')) continue;
          if (!sidecar(name.slice(base.length))) continue;
          const sp = path.join(dir, name);
          if (!isInside(root, sp)) continue;
          try { if (fs.statSync(sp).isFile()) { fs.unlinkSync(sp); files++; } } catch { }
        }
        try {
          for (const n of fs.readdirSync(this.thumbDir)) {
            if (n.startsWith(id + '.')) { try { fs.unlinkSync(path.join(this.thumbDir, n)); } catch { } }
          }
        } catch { }
        deletedIds.push(id);
      } catch (e) { skipped.push({ id, error: e.message || '删除失败' }); }
    }
    if (deletedIds.length) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of deletedIds) {
          this.db.prepare('DELETE FROM collection_item WHERE work_id=?').run(id);
          this.db.prepare('DELETE FROM fav WHERE work_id=?').run(id);
          this.db.prepare('DELETE FROM watch WHERE work_id=?').run(id);
          this.db.prepare('DELETE FROM like_state WHERE work_id=?').run(id);
          this.db.prepare('DELETE FROM comment WHERE work_id=?').run(id);
          this.db.prepare('DELETE FROM work WHERE id=?').run(id);
          this.db.prepare('UPDATE author SET pin_work_id=NULL WHERE pin_work_id=?').run(id);
        }
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { }
        throw e;
      }
      this.refreshCounts();
    }
    return { ok: skipped.length === 0, deleted: deletedIds.length, files, missing, skipped, deletedIds };
  }

  async syncAuthor(authorId, dy, pages = 2) {
    const a = this.db.prepare('SELECT id,name,alias,sec_uid,dy_nickname,douyin_id,uid,avatar_url FROM author WHERE id=?').get(authorId);
    if (!a) return { skipped: 'no-author' };
    const out = { author: 0, works: 0 };
    let sec = a.sec_uid;
    if (!sec) {
      // 缺 SEC 时不按本地视频详情自动绑定：本地目录可能已有历史串号视频，风控详情也可能返回空/异常。
      // 统一由 作者信息.txt、Excel 导入或用户显式粘贴主页链接建立可信绑定。
      return { skipped: 'missing-sec', error: '缺少可信 MID，未自动按视频详情改绑；请用UP主主页链接或作者信息.txt 校正。' };
    }
    // 同步前先核验绑定，MID 挂错账号时宁可不改资料
    const chk = await this.verifyAuthorIdentity({ ...a, sec_uid: sec }, dy);
    if (!chk.ok) return { skipped: 'identity-mismatch', error: chk.reason };
    if (chk.secUid) sec = chk.secUid;
    const p = chk.profile || await dy.profile(sec).catch(() => null);
    if (p && p.nickname && (!p.secUid || p.secUid === sec)) {
      this.applyAuthorProfile(a.id, p, 'syncAuthor');
      out.author++;
      await this.ensureAvatar(a.id).catch(() => null);
    }
    let cursor = 0;
    for (let i = 0; i < pages; i++) {
      const page = await dy.posts(sec, cursor).catch(() => null);
      if (!page || !page.items.length) break;
      const upd = this.db.prepare(`UPDATE work SET dy_desc=?, dy_likes=?, dy_comments=?, dy_collects=?,
        dy_shares=?, dy_plays=?, dy_cover_url=?, dy_duration_ms=?, dy_synced_at=?, dy_top=?, dy_create_time=?
        WHERE author_id=? AND douyin_id=?`);
      for (const w of page.items) {
        if (w.secUid && sec && String(w.secUid) !== String(sec)) continue;
        const r = upd.run(w.desc, w.likes, w.comments, w.collects, w.shares, w.plays,
          w.coverUrl || '', w.durationMs || 0, Date.now(), w.isTop ? 1 : 0, w.createTime || 0, a.id, w.awemeId);
        if (r.changes) out.works += r.changes;
      }
      if (!page.hasMore) break;
      cursor = page.cursor;
    }
    try {
      const cr = await this.syncAuthorCollections(a.id, dy);
      out.collections = Number(cr.collections) || 0;
      out.collectionMatched = Number(cr.matched) || 0;
    } catch (e) {
      out.collectionsError = e.message || '合集同步失败';
    }
    return out;
  }

  // 批量补 MID：粘一堆主页链接，按昵称自动对号入座
  async setSecBulk(dy, raw) {
    const txt = String(raw || '');
    const linkMids = [...txt.matchAll(/space\.bilibili\.com\/(\d{5,12})/gi)].map((m) => m[1]);
    const secs = [...new Set(linkMids.concat((txt.match(/\b\d{5,12}\b/g) || [])))];
    if (!secs.length) return { ok: false, error: '没识别到 UP 主 MID 链接' };
    const all = this.db.prepare("SELECT id,name,alias,dy_nickname,sec_uid,uid,douyin_id FROM author").all();
    const matched = [], unmatched = [];
    for (const sec of secs) {
      const p = await dy.profile(sec).catch(() => null);
      if (!p || !p.nickname || (p.secUid && p.secUid !== sec)) { unmatched.push({ sec: sec.slice(0, 20) + '…', nick: '资料读取失败' }); continue; }
      const n = String(p.nickname || '').trim();
      const k = normAuthorKey(n);
      // 批量链接只接受昵称唯一精确命中；模糊包含可能把同名/改名账号绑错，交给UP主页人工绑定。
      const exact = all.filter((x) => normAuthorKey(x.name) === k || normAuthorKey(x.dy_nickname) === k);
      const a = exact.length === 1 ? exact[0] : null;
      if (!a) { unmatched.push({ sec: sec.slice(0, 20) + '…', nick: exact.length > 1 ? '昵称命中多位UP主，需人工绑定' : (n || '未唯一匹配') }); continue; }
      const profileUid = String(p.uid || '').trim();
      if (a.uid && profileUid && String(a.uid) !== profileUid) {
        const msg = `UID 冲突：本地 ${a.uid} / 链接 ${profileUid}，未自动绑定`;
        this.auditAuthor(a.id, 'bind-sec', { field: 'sec_uid|uid', old: a.sec_uid || '', next: sec, source: 'bulk-sec', result: 'rejected', detail: msg });
        unmatched.push({ sec: sec.slice(0, 20) + '…', nick: msg });
        continue;
      }
      const r = this.setAuthorSec(a.id, sec, { source: 'bulk-sec', detail: `B站昵称「${n}」` });
      if (!r.ok) { unmatched.push({ sec: sec.slice(0, 20) + '…', nick: r.error }); continue; }
      this.applyAuthorProfile(a.id, p, 'bulk-sec');
      matched.push(a.name);
      await new Promise((r) => setTimeout(r, 1500));
    }
    return { ok: true, matched, unmatched };
  }

  // 手动补 MID：接受主页链接或纯 MID，先核验身份，写入后立即只补这一位的置顶
  async setSecAndSync(dy, authorId, raw) {
    const text = String(raw || '').trim();
    const sec = (text.match(/space\.bilibili\.com\/(\d{5,12})/i) || [])[1] || (text.match(/\b\d{5,12}\b/) || [])[0] || '';
    if (!sec) return { ok: false, error: '没识别到 UP 主 MID（主页链接里应有 space.bilibili.com/数字）' };
    const a = this.db.prepare('SELECT id,name,alias,dy_nickname,sec_uid FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    const p = await dy.profile(sec).catch(() => null);
    if (!p || !p.nickname || (p.secUid && p.secUid !== sec)) return { ok: false, error: '拉取主页资料失败或返回异常，未保存绑定（检查登录/风控后重试）' };
    const names = [a.name, a.alias, a.dy_nickname].filter(Boolean).map(normAuthorKey);
    const pk = normAuthorKey(p.nickname);
    let confirmed = pk && names.some((n) => n && (n === pk || (n.length >= 2 && (pk.includes(n) || n.includes(pk)))));
    if (!confirmed) {
      const c = this.db.prepare("SELECT douyin_id FROM work WHERE author_id=? AND douyin_id<>'' AND kind='video' ORDER BY mtime DESC LIMIT 1").get(a.id);
      const d = c ? await dy.detail(c.douyin_id).catch(() => null) : null;
      confirmed = !!(d && d.secUid === sec);
    }
    if (!confirmed) {
      const msg = `拒绝绑定：该链接指向「${p.nickname}」，与本地UP主「${a.name}」不符`;
      this.auditAuthor(a.id, 'bind-sec', { field: 'sec_uid', old: a.sec_uid || '', next: sec, source: 'manual-sync', result: 'rejected', detail: msg });
      return { ok: false, error: msg };
    }
    const r = this.setAuthorSec(a.id, sec, { source: 'manual-sync', detail: `B站昵称「${p.nickname}」` });
    if (!r.ok) return r;
    this.applyAuthorProfile(a.id, p, 'manual-sync');
    await this.ensureAvatar(a.id).catch(() => null);
    return this.syncPins(dy, { delay: 1200, force: true, onlyId: authorId });
  }

  // 只补齐所有UP主的置顶标记：每位UP主拉第一页视频，按 isTop 重写 dy_top
  // 慢速补齐所有UP主置顶：每位UP主单独记录失败原因，支持中断续跑
  async syncPins(dy, { delay = 4000, onProgress = () => { }, shouldStop = () => false, force = false, onlyId = null } = {}) {
    const authors = onlyId
      ? this.db.prepare("SELECT id,name,alias,dy_nickname,sec_uid,pin_synced_at FROM author WHERE id=?").all(onlyId)
      : this.db.prepare("SELECT id,name,alias,dy_nickname,sec_uid,pin_synced_at FROM author ORDER BY (length(coalesce(sec_uid,''))>0) DESC, pin_synced_at IS NOT NULL, name").all();
    const failures = [];
    let done = 0, ok = 0, tops = 0, failed = 0, skipped = 0, blockedStreak = 0, avatars = 0, unmatched = 0, riskPaused = 0;
    const missedAll = [];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const withT = (p, ms = 20000) => Promise.race([
      Promise.resolve(p).catch((e) => ({ __err: e.message })),
      new Promise((r) => setTimeout(() => r({ __timeout: true }), ms)),
    ]);
    for (const a of authors) {
      if (shouldStop()) { failures.push({ name: a.name, reason: '手动停止' }); break; }
      if (a.pin_synced_at && !force) { skipped++; continue; }
      let sec = a.sec_uid;
      let reason = '';
      if (!sec) {
        // 后台置顶任务不做视频反查/昵称搜索改绑：风控空响应和同名账号都可能给出错误 SEC。
        // 缺绑定时只报告，由UP主页粘贴本人主页链接或扫描权威 作者信息.txt 后再执行。
        reason = '缺少可信 MID，未自动反查/搜索绑定；请在UP主页粘贴主页链接';
      }
      let items = null;
      if (sec) {
        // 置顶视频一般排在最前；首页命中置顶时继续往后翻，防止置顶条数超过首页容量
        const pages = [];
        let cursor = 0;
        for (let pi = 0; pi < 3; pi++) {
          const got = await withT(dy.posts(sec, cursor), 35000);
          const p = got && !got.__timeout && !got.__err ? got : null;
          if (!p || !p.items || !p.items.length) {
            if (pi === 0 && got && got.__timeout) reason = '列表请求超时（35 秒）';
            break;
          }
          pages.push(p);
          if (!p.hasMore || !p.items.some((w) => w.isTop) || !p.cursor || p.cursor === cursor) break;
          cursor = p.cursor;
          await sleep(600);
        }
        if (!pages.length) {
          // 刚从搜索页回来时页面可能没就绪，回首页等稳了再拉一遍
          await dy.home(); await sleep(2500);
          const again = await withT(dy.posts(sec, 0), 35000);
          const p2 = again && !again.__timeout && !again.__err ? again : null;
          if (p2 && p2.items && p2.items.length) pages.push(p2);
        }
        if (!pages.length) {
          // 签名接口空响应时用页面内无签名兜底
          const gotRaw = await withT(dy.postsRaw(sec, 0), 20000);
          const raw = gotRaw && !gotRaw.__timeout && !gotRaw.__err ? gotRaw : null;
          if (raw && raw.items && raw.items.length) pages.push(raw);
          else {
            // 空列表不一定是风控：账号可能已公开视频清零，用资料页核对
            const prof = await withT(dy.profile(sec), 15000);
            if (prof && !prof.__timeout && !prof.__err && prof.workCount === 0) {
              items = []; reason = '';
            } else {
              reason = reason || '视频列表为空（疑似触发验证/风控）';
              onProgress({ done, total: authors.length, ok, failed, tops, name: a.name, reason: '疑似风控，冷却 30 秒后重试', cooldown: true });
              await sleep(30000);
              const got2 = await withT(dy.postsRaw(sec, 0), 20000);
              const raw2 = got2 && !got2.__timeout && !got2.__err ? got2 : null;
              if (raw2 && raw2.items && raw2.items.length) pages.push(raw2);
            }
          }
        }
        if (pages.length) {
          const allItems = pages.flatMap((p) => p.items);
          const mine = allItems.filter((w) => !w.secUid || !sec || w.secUid === sec);
          if (mine.length) { items = mine; reason = ''; }
          else { items = null; reason = '接口返回了其他UP主的视频，已全部丢弃'; }
        }
      }
      if (items) {
        // 先清后写；本地没下载的置顶视频单独计数，不再静默丢失
        this.db.prepare('UPDATE work SET dy_top=0 WHERE author_id=? AND dy_top=1').run(a.id);
        const upd = this.db.prepare('UPDATE work SET dy_top=1 WHERE author_id=? AND douyin_id=?');
        const updDate = this.db.prepare('UPDATE work SET dy_create_time=? WHERE author_id=? AND douyin_id=? AND dy_create_time=0');
        const missed = [];
        for (const w of items) {
          if (w.isTop) {
            const r = upd.run(a.id, w.awemeId);
            if (r.changes) tops++;
            else missed.push(w.awemeId);
          }
          if (w.createTime) updDate.run(w.createTime, a.id, w.awemeId);
        }
        if (missed.length) {
          unmatched += missed.length;
          for (const id of missed) missedAll.push({ authorId: a.id, authorName: a.name, awemeId: id, url: 'https://www.bilibili.com/video/' + id });
          failures.push({ name: a.name, reason: `${missed.length} 条置顶视频本地未找到：${missed.slice(0, 3).join(',')}` });
        }
        ok++; blockedStreak = 0;
        this.db.prepare('UPDATE author SET pin_synced_at=? WHERE id=?').run(Date.now(), a.id);
        reason = '';
      } else {
        failed++;
        const apiBlocked = /列表为空|请求失败|风控/.test(reason);
        blockedStreak = apiBlocked ? blockedStreak + 1 : 0;
        if (!reason) reason = '未取到视频列表';
        if (apiBlocked) {
          // 不再整批中断：退避冷却后继续处理后面的UP主；失败者保持未同步，下次可续跑
          riskPaused++;
          const wait = Math.min(60000, 6000 * blockedStreak);
          onProgress({ done, total: authors.length, ok, failed, tops, name: a.name, reason: `${reason} · 冷却 ${Math.round(wait / 1000)} 秒后继续`, cooldown: true });
          for (let s = 0; s < wait; s += 2000) {
            if (shouldStop()) break;
            await sleep(Math.min(2000, wait - s));
          }
          await dy.home().catch(() => { });
          if (riskPaused >= 8) {
            failures.push({ name: a.name, reason });
            onProgress({ done: done + 1, total: authors.length, ok, failed, tops, name: a.name, reason: '连续风控过多，本轮提前结束', blocked: true });
            break;
          }
        }
      }
      if (reason) failures.push({ name: a.name, reason });
      done++;
      onProgress({ done, total: authors.length, ok, failed, tops, name: a.name, reason });
      await sleep(delay);
    }
    // 收尾：顺手补缺的头像（有头像地址或 MID 就能取）
    try {
      const av = await this.fillAvatars({
        onProgress: (p) => onProgress({ done, total: authors.length, ok, failed, tops, name: p.name, reason: '补头像' }),
        shouldStop,
      });
      avatars = av.ok;
    } catch { }
    // 收尾的页面复原也必须走网关，直接 loadURL 会把别人正在跑的请求切走
    await dy.home().catch(() => { });
    // 结果落盘，失败原因与本地缺失的置顶视频都可回溯
    try {
      fs.writeFileSync(path.join(this.dataDir, 'pins-missing.json'), JSON.stringify({ at: Date.now(), items: missedAll }, null, 2));
    } catch (e) { logError('pins-missing', e); }
    try {
      fs.writeFileSync(path.join(this.dataDir, 'pins-log.json'), JSON.stringify({
        at: new Date().toISOString(), total: authors.length, ok, failed, tops, skipped, avatars, unmatched, riskPaused, failures,
      }, null, 2));
    } catch (e) { logError('pins-log', e); }
    return { total: authors.length, ok, failed, tops, skipped, avatars, unmatched, riskPaused, failures, stopped: done < authors.length, missingPinned: missedAll.length };
  }

  // ---------- 合集 / 标签 ----------
  listCollections() {
    return this.db.prepare(`SELECT c.id, c.name, c.kind, c.created_at,
      (SELECT COUNT(*) FROM collection_item i WHERE i.collection_id=c.id) n
      FROM collection c ORDER BY c.created_at DESC`).all()
      .map((c) => ({ id: c.id, name: c.name, kind: c.kind || 'collection', count: c.n, at: c.created_at }));
  }

  saveCollection(name, id = null, kind = 'collection') {
    const text = String(name || '').trim();
    if (!text) return null;
    if (id) { this.db.prepare('UPDATE collection SET name=? WHERE id=?').run(text, id); return { id, name: text }; }
    const nid = idOf('col:' + text + Date.now());
    this.db.prepare('INSERT INTO collection(id, name, kind, created_at) VALUES(?,?,?,?)').run(nid, text, kind, Date.now());
    return { id: nid, name: text, kind };
  }

  deleteCollection(id) {
    this.db.prepare('DELETE FROM collection_item WHERE collection_id=?').run(id);
    this.db.prepare('DELETE FROM collection WHERE id=?').run(id);
    return true;
  }

  collectionAdd(colId, workId) {
    this.db.prepare('INSERT INTO collection_item(collection_id, work_id, added_at) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(colId, workId, Date.now());
    return this.db.prepare('SELECT COUNT(*) n FROM collection_item WHERE collection_id=?').get(colId).n;
  }

  collectionRemove(colId, workId) {
    this.db.prepare('DELETE FROM collection_item WHERE collection_id=? AND work_id=?').run(colId, workId);
    return true;
  }

  collectionWorks(colId, offset = 0, limit = 60) {
    const rows = this.db.prepare(`SELECT w.* FROM collection_item i JOIN work w ON w.id=i.work_id
      WHERE i.collection_id=? AND w.status='ok' ORDER BY i.added_at DESC LIMIT ? OFFSET ?`).all(colId, limit, offset);
    return rows.map(mapWork);
  }

  collectionsOfWork(workId) {
    return this.db.prepare(`SELECT c.id, c.name FROM collection_item i JOIN collection c ON c.id=i.collection_id
      WHERE i.work_id=?`).all(workId);
  }

  // ---------- 订阅 ----------
  toggleSubscribe(authorId) {
    const a = this.db.prepare('SELECT subscribed FROM author WHERE id=?').get(authorId);
    const v = a && a.subscribed ? 0 : 1;
    this.db.prepare('UPDATE author SET subscribed=?, dy_new_count=? WHERE id=?').run(v, 0, authorId);
    return !!v;
  }

  clearUpdates() {
    this.db.prepare('UPDATE author SET dy_new_count=0').run();
    return true;
  }

  subscribedUpdates() {
    return this.db.prepare(`SELECT id,name,dy_new_count FROM author WHERE subscribed=1 AND dy_new_count>0 ORDER BY dy_new_count DESC`).all();
  }

  // ---------- 导出 ----------
  exportRows(kind) {
    if (kind === 'authors') {
      return this.db.prepare('SELECT name, work_count, follower_count, sec_uid, dy_nickname FROM author ORDER BY last_at DESC').all();
    }
    if (kind === 'watch') {
      return this.db.prepare(`SELECT w.author_name, w.title, w.kind, h.pos_ms, h.dur_ms, h.finished, h.updated_at
        FROM watch h JOIN work w ON w.id=h.work_id ORDER BY h.updated_at DESC`).all();
    }
    return this.db.prepare(`SELECT author_name, kind, title, filename, douyin_id, size, created_at, dy_likes,
      dy_desc FROM work WHERE status='ok' ORDER BY created_at DESC`).all();
  }

  // ---------- 缩略图预热 ----------
  // skip 用来跳过本轮已经试过但失败的视频，否则它们会一直排在队首把后面的堵死
  thumbPending(limit = 300, skip = null) {
    const rows = this.db.prepare(`SELECT id FROM work WHERE kind='video' AND status='ok'
      AND (cover_path IS NULL OR cover_path='') LIMIT ?`).all(skip && skip.size ? limit + skip.size : limit);
    const out = [];
    for (const r of rows) {
      if (skip && skip.has(r.id)) continue;
      out.push(r.id);
      if (out.length >= limit) break;
    }
    return out;
  }

  // 重新获取所有视频封面：删掉旧缓存和失败记忆，强制走「B站封面 / 本地抽帧」重新生成一遍
  async rebuildThumbs(onProgress = () => { }, shouldStop = () => false) {
    const rows = this.db.prepare("SELECT id FROM work WHERE kind='video' AND status='ok' ORDER BY id").all();
    let done = 0, generated = 0;
    for (const r of rows) {
      if (shouldStop()) break;
      const out = path.join(this.thumbDir, r.id + '.jpg');
      const running = this.thumbWaiters.get(r.id);
      if (running) await running.catch(() => null);
      try { fs.unlinkSync(out); } catch { }
      this.thumbFailed.delete(r.id);
      this.thumbDyTried.delete(r.id);
      this.db.prepare('UPDATE work SET cover_path=NULL, cover_from=NULL WHERE id=?').run(r.id);
      await this.ensureThumb(r.id, { low: true }).catch(() => null);
      if (fs.existsSync(out)) generated++;
      done++;
      onProgress({ done, total: rows.length, generated });
      await new Promise((res) => setImmediate(res));
    }
    return { ok: true, kind: 'thumbs', total: rows.length, done, generated, cancelled: !!shouldStop() };
  }

  // ---------- 单条视频刷新 ----------
  // aweme/detail 常被签名拦截，这里改成「详情 → UP主视频列表逐页找」两级回退
  async refreshWorkFromDouyin(workId, dy) {
    const row = this.db.prepare(`SELECT w.*, a.sec_uid FROM work w LEFT JOIN author a ON a.id=w.author_id WHERE w.id=?`).get(workId);
    if (!row) return { ok: false, reason: '视频不存在' };
    if (!row.douyin_id) return { ok: false, reason: '该视频没有B站 ID，无法刷新' };
    let item = await dy.detail(row.douyin_id).catch(() => null);
    if (!item) {
      let sec = row.sec_uid || '';
      if (!sec) sec = await dy.secFromVideo(row.douyin_id).catch(() => '');
      if (sec) {
        let cursor = 0;
        for (let i = 0; i < 5; i++) {
          const page = await dy.posts(sec, cursor, 18).catch(() => null);
          if (!page || !page.items || !page.items.length) break;
          const hit = page.items.find((x) => String(x.awemeId) === String(row.douyin_id));
          if (hit) { item = hit; break; }
          if (!page.hasMore || !page.cursor || page.cursor === cursor) break;
          cursor = page.cursor;
        }
      }
    }
    if (!item) return { ok: false, reason: 'B站未返回该视频（可能已删除或设为私密）' };
    this.db.prepare(`UPDATE work SET dy_desc=?, dy_likes=?, dy_comments=?, dy_collects=?, dy_shares=?, dy_plays=?,
      dy_cover_url=?, dy_duration_ms=?, dy_synced_at=?,
      dy_create_time=CASE WHEN ?>0 THEN ? ELSE dy_create_time END WHERE id=?`)
      .run(item.desc || '', item.likes || 0, item.comments || 0, item.collects || 0, item.shares || 0, item.plays || 0,
        item.coverUrl || '', item.durationMs || 0, Date.now(),
        item.createTime || 0, item.createTime || 0, workId);
    return { ok: true, work: mapWork(this.db.prepare('SELECT * FROM work WHERE id=?').get(workId)) };
  }

  // ---------- 修复中心 ----------
  missingPinned() {
    try {
      const items = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'pins-missing.json'), 'utf8')).items;
      if (Array.isArray(items)) return items;
    } catch { }
    // 兼容旧日志：从 pins-log.json 的失败原因里还原缺失的置顶视频
    try {
      const log = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'pins-log.json'), 'utf8'));
      const out = [];
      for (const f of log.failures || []) {
        const m = String(f.reason || '').match(/(\d+) 条置顶视频本地未找到：(.+)$/);
        if (!m) continue;
        for (const id of m[2].split(',')) {
          const aweme = id.trim();
          if (aweme) out.push({ authorName: f.name, awemeId: aweme, url: 'https://www.bilibili.com/video/' + aweme });
        }
      }
      return out;
    } catch { return []; }
  }

  repairList() {
    const authors = this.db.prepare(`SELECT id,name,sec_uid,avatar_path,avatar_url,pin_synced_at,dy_nickname,douyin_id,uid
      FROM author ORDER BY name`).all();
    const secCnt = new Map(), douCnt = new Map();
    for (const a of authors) {
      if (a.sec_uid) secCnt.set(a.sec_uid, (secCnt.get(a.sec_uid) || 0) + 1);
      const d = String(a.douyin_id || '').trim();
      if (d && d !== '0') douCnt.set(d, (douCnt.get(d) || 0) + 1);
    }
    const out = [];
    for (const a of authors) {
      const issues = [];
      if (!a.sec_uid) issues.push('缺 MID');
      else if (!/^\d{5,12}$/.test(a.sec_uid)) issues.push('MID 异常');
      if (a.sec_uid && (secCnt.get(a.sec_uid) || 0) > 1) issues.push('MID 与其他UP主重复');
      const d = String(a.douyin_id || '').trim();
      if (d && d !== '0' && (douCnt.get(d) || 0) > 1) issues.push('B站号与其他UP主重复');
      if (!a.avatar_path || !fs.existsSync(a.avatar_path)) issues.push('缺头像');
      if (!a.pin_synced_at) issues.push('置顶未同步');
      if (issues.length) out.push({ id: a.id, name: a.name, dyName: a.dy_nickname || '', secUid: a.sec_uid || '', issues });
    }
    return { authors: out, missingPinned: this.missingPinned() };
  }

  auditAuthor(authorId, action, o = {}) {
    try {
      const a = this.db.prepare('SELECT name FROM author WHERE id=?').get(authorId);
      this.db.prepare(`INSERT INTO author_audit(at,author_id,author_name,action,field,old_value,new_value,source,result,detail)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), authorId || '', (a && a.name) || o.name || '', action || '',
        o.field || '', String(o.old === undefined ? '' : o.old).slice(0, 300), String(o.next === undefined ? '' : o.next).slice(0, 300),
        o.source || '', o.result || 'ok', String(o.detail || '').slice(0, 600));
    } catch { }
  }

  // 唯一写 MID 的入口：格式校验 + 禁止重复绑定 + 身份资料先清空（等核验后回填）+ 审计留痕
  setAuthorSec(authorId, sec, opt = {}) {
    const s = String(sec || '').trim();
    if (!/^\d{5,12}$/.test(s)) return { ok: false, error: 'MID 格式不正确（应为纯数字，空间主页 space.bilibili.com/数字）' };
    const a = this.db.prepare('SELECT id,name,sec_uid FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    const dup = this.db.prepare('SELECT id,name FROM author WHERE sec_uid=? AND id<>? LIMIT 1').get(s, a.id);
    if (dup) {
      this.auditAuthor(a.id, 'bind-sec', { field: 'sec_uid', old: a.sec_uid || '', next: s, source: opt.source || 'manual', result: 'rejected', detail: `该 MID 已被「${dup.name}」占用` });
      return { ok: false, error: `该 MID 已绑定给UP主「${dup.name}」，拒绝重复绑定` };
    }
    const changed = (a.sec_uid || '') !== s;
    if (changed) {
      if (opt.keepProfile) this.db.prepare("UPDATE author SET sec_uid=?, pin_synced_at=NULL, last_aweme_id='', dy_new_count=0 WHERE id=?").run(s, a.id);
      else this.db.prepare(`UPDATE author SET sec_uid=?, dy_nickname=NULL, dy_signature='', douyin_id='', uid='',
        dy_work_count=0, dy_like_count=0, dy_follower_count=0, dy_following_count=0, avatar_url='', avatar_path=NULL,
        dy_synced_at=NULL, pin_synced_at=NULL, last_aweme_id='', dy_new_count=0 WHERE id=?`).run(s, a.id);
    }
    this.auditAuthor(a.id, changed ? 'rebind-sec' : 'bind-sec', { field: 'sec_uid', old: a.sec_uid || '', next: s, source: opt.source || 'manual', result: 'ok', detail: opt.detail || '' });
    try { this.writeMissingAuthorInfoFile(a.id); } catch (e) { logError('writeAuthorInfoFile:sec', e); }
    return { ok: true, secUid: s, changed };
  }

  clearAuthorSec(authorId, opt = {}) {
    const a = this.db.prepare('SELECT id,name,sec_uid FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    this.db.prepare("UPDATE author SET sec_uid=NULL, pin_synced_at=NULL, dy_synced_at=NULL, last_aweme_id='', dy_new_count=0 WHERE id=?").run(a.id);
    this.auditAuthor(a.id, 'clear-sec', { field: 'sec_uid', old: a.sec_uid || '', next: '', source: opt.source || 'manual', result: 'ok' });
    return { ok: true };
  }

  // 写B站资料前强制校验：资料必须完整且 secUid 属于当前UP主绑定；身份字段变化写审计
  applyAuthorProfile(authorId, prof, source = 'profile') {
    const nick = String((prof && prof.nickname) || '').trim();
    if (!nick) return { ok: false, error: '资料为空（昵称为空），拒绝写入' };
    const a = this.db.prepare('SELECT id,name,sec_uid,dy_nickname,douyin_id,uid FROM author WHERE id=?').get(authorId);
    if (!a) return { ok: false, error: 'UP主不存在' };
    if (prof.secUid && a.sec_uid && String(prof.secUid) !== String(a.sec_uid)) {
      this.auditAuthor(a.id, 'reject-profile', { field: 'sec_uid', old: a.sec_uid, next: prof.secUid, source, result: 'rejected', detail: `资料指向「${nick}」，与当前绑定不一致` });
      return { ok: false, error: `资料指向「${nick}」与当前 MID 不一致，拒绝写入` };
    }
    const profileUid = String(prof.uid || '').trim();
    if (a.uid && profileUid && String(a.uid) !== profileUid) {
      this.auditAuthor(a.id, 'reject-profile', { field: 'uid', old: a.uid, next: profileUid, source, result: 'rejected', detail: `资料 UID 指向「${nick}」，与本地 UID 不一致` });
      return { ok: false, error: `资料 UID 与本地 UID 不一致，拒绝覆盖` };
    }
    if (profileUid) {
      const uidDup = this.db.prepare("SELECT id,name FROM author WHERE uid=? AND id<>? AND COALESCE(uid,'')<>'' LIMIT 1").get(profileUid, a.id);
      if (uidDup) return { ok: false, error: `UID ${profileUid} 已绑定给UP主「${uidDup.name}」，拒绝重复写入` };
    }
    const oldId = `${a.dy_nickname || ''}|${a.douyin_id || ''}|${a.uid || ''}`;
    const newId = `${nick}|${prof.douyinId || ''}|${String(prof.uid || '')}`;
    this.db.prepare(`UPDATE author SET dy_nickname=?, dy_signature=?, dy_work_count=?, dy_like_count=?,
      dy_follower_count=?, dy_following_count=?,
      avatar_url=CASE WHEN length(?)>0 THEN ? ELSE avatar_url END, dy_synced_at=?,
      douyin_id=CASE WHEN length(?)>0 THEN ? ELSE douyin_id END,
      uid=CASE WHEN length(?)>0 THEN ? ELSE uid END WHERE id=?`)
      .run(nick, prof.signature || '', prof.workCount || 0, prof.likeCount || 0, prof.followerCount || 0, prof.followingCount || 0,
        prof.avatar || '', prof.avatar || '', Date.now(), prof.douyinId || '', prof.douyinId || '', String(prof.uid || ''), String(prof.uid || ''), a.id);
    if (oldId !== newId) this.auditAuthor(a.id, 'profile-change', { field: 'nickname|douyin_id|uid', old: oldId, next: newId, source, result: 'ok' });
    try { this.writeMissingAuthorInfoFile(a.id); } catch (e) { logError('writeAuthorInfoFile:profile', e); }
    return { ok: true };
  }

  // 采集/同步前的身份核验。
  // 权威顺序：本地 作者信息.txt 的 UID/MID → 数据库已绑定 UID/MID → 接口实时资料。
  // 昵称、B站号、头像、签名和统计都可变，只用于展示；UID 冲突或 SEC 冲突一律停止。
  async reconcileIdentityFromInfoFile(authorId) {
    const a = this.db.prepare('SELECT id,name,dir_rel,sec_uid,uid,douyin_id FROM author WHERE id=?').get(authorId);
    if (!a || !a.dir_rel) return { changed: false, secUid: a && a.sec_uid, uid: a && a.uid };
    let info = {};
    try {
      info = await this.readAuthorInfo(this.authorInfoPath(a.dir_rel));
    } catch {
      return { changed: false, secUid: a.sec_uid, uid: a.uid };
    }
    if (!info || !Object.keys(info).length) return { changed: false, secUid: a.sec_uid, uid: a.uid };

    const fileSec = String(info['作者SEC_UID'] || '').trim();
    const fileUid = String(info['作者UID'] || '').trim();
    const fileDouyinId = String(info['作者B站号'] || '').trim();
    const fileWorkCount = Number(info['作品数'] || 0) || 0;
    const fileLastId = String(info['最后作品ID'] || '').trim();
    const secValid = /^\d{5,12}$/.test(fileSec);
    const uidValid = /^\d+$/.test(fileUid);
    if (!secValid && !uidValid) return { changed: false, secUid: a.sec_uid, uid: a.uid };

    const secChanged = !!(secValid && fileSec !== String(a.sec_uid || ''));
    const uidChanged = !!(uidValid && fileUid !== String(a.uid || ''));
    if (!secChanged && !uidChanged) return { changed: false, secUid: a.sec_uid, uid: a.uid };

    if (secChanged) {
      const bound = this.setAuthorSec(a.id, fileSec, {
        source: 'author-info-txt',
        detail: '采集前按本地 作者信息.txt 的 MID 校正',
      });
      if (!bound.ok) return { changed: false, error: bound.error, secUid: a.sec_uid, uid: a.uid };
    }

    this.db.prepare(`UPDATE author SET
        uid=CASE WHEN ?<>'' THEN ? ELSE uid END,
        douyin_id=CASE WHEN ?<>'' THEN ? ELSE douyin_id END,
        dy_nickname=NULL, dy_signature='', dy_like_count=0, dy_follower_count=0, dy_following_count=0,
        dy_work_count=?, last_aweme_id=?, dy_synced_at=NULL
      WHERE id=?`)
      .run(fileUid, fileUid, fileDouyinId, fileDouyinId, fileWorkCount, fileLastId, a.id);

    const nextSec = secValid ? fileSec : a.sec_uid;
    const nextUid = uidValid ? fileUid : a.uid;
    this.auditAuthor(a.id, secChanged ? 'rebind-sec' : 'identity-reconcile', {
      field: 'sec_uid|uid|douyin_id',
      old: `${a.sec_uid || ''}|${a.douyin_id || ''}|${a.uid || ''}`,
      next: `${nextSec || ''}|${fileDouyinId || a.douyin_id || ''}|${nextUid || ''}`,
      source: 'author-info-txt',
      detail: '采集前按本地 作者信息.txt 校正 UID/MID，并清空旧实时资料缓存；本地视频不删除。',
    });
    return { changed: true, secUid: nextSec, uid: nextUid };
  }

  async verifyAuthorIdentity(a, dy) {
    if (!a) return { ok: true };
    let row = this.db.prepare(`SELECT id,name,alias,dy_nickname,dir_rel,sec_uid,douyin_id,uid,work_count
      FROM author WHERE id=?`).get(a.id) || a;

    if (a.id) {
      const local = await this.reconcileIdentityFromInfoFile(a.id).catch((e) => ({ error: e.message }));
      if (local && local.error) {
        return { ok: false, reason: `本地 作者信息.txt 身份校正失败：${local.error}`, secUid: row.sec_uid };
      }
      if (local && local.changed) {
        row = this.db.prepare(`SELECT id,name,alias,dy_nickname,dir_rel,sec_uid,douyin_id,uid,work_count
          FROM author WHERE id=?`).get(a.id);
      }
    }

    if (!row.sec_uid) return { ok: true, secUid: row.sec_uid, uid: row.uid, missingSec: true };
    const prof = await Promise.race([dy.profile(row.sec_uid).catch(() => null), new Promise((r) => setTimeout(() => r(null), 15000))]);
    // 资料接口失败/风控时不阻断翻页：下载层仍会逐条校验视频 SEC，避免网络抖动导致完全不能采集。
    if (!prof || !prof.nickname) return { ok: true, profile: prof, uncertain: true, secUid: row.sec_uid, uid: row.uid };

    const profileSec = String(prof.secUid || '').trim();
    const storedUid = String(row.uid || '').trim();
    const profileUid = String(prof.uid || '').trim();
    const storedDouyinId = String(row.douyin_id || '').trim();
    const profileDouyinId = String(prof.douyinId || '').trim();
    const uidMatch = !!(storedUid && profileUid && storedUid === profileUid);
    const uidConflict = !!(storedUid && profileUid && storedUid !== profileUid);
    const secConflict = !!(profileSec && profileSec !== String(row.sec_uid));
    const douyinChanged = !!(storedDouyinId && profileDouyinId && storedDouyinId !== profileDouyinId);

    if (secConflict || uidConflict) {
      const reason = secConflict
        ? `MID 硬冲突：本地/作者信息.txt 为「${String(row.sec_uid).slice(0, 24)}…」，接口当前为「${profileSec.slice(0, 24)}…」（${prof.nickname || '未知'}）。已停止采集；请核对作者信息.txt 或使用正确主页链接手动绑定。`
        : `UID 硬冲突：本地/作者信息.txt 为「${storedUid}」，接口当前为「${profileUid}」（${prof.nickname || '未知'}）。昵称或B站号相似也不能视为同一账号，已停止下载；请核对后手动绑定。`;
      this.auditAuthor(row.id, 'identity-mismatch', {
        field: secConflict ? 'sec_uid' : 'uid',
        old: secConflict ? row.sec_uid : storedUid,
        next: secConflict ? profileSec : profileUid,
        source: 'verify:uid-sec-local-file',
        result: 'blocked',
        detail: reason,
      });
      return { ok: false, reason, profile: prof, secUid: row.sec_uid, uid: row.uid };
    }

    const saved = this.applyAuthorProfile(row.id, prof, uidMatch ? 'verify-uid' : 'verify-sec');
    if (!saved.ok) {
      return { ok: false, reason: saved.error, profile: prof, secUid: row.sec_uid, uid: row.uid };
    }
    return {
      ok: true,
      profile: prof,
      secUid: row.sec_uid,
      uid: profileUid || storedUid,
      renamed: false,
      evidence: { uidMatch, secMatch: !profileSec || profileSec === row.sec_uid, douyinChanged },
    };
  }

  // ---------- 存储分析 / 数据统计 ----------
  // 同一份结果 60 秒内复用，反复打开存储页/统计页不再重扫整库
  async storageStats(force = false) {
    const now = Date.now();
    if (!force && this.storageCache && now - this.storageCache.at < 60000) return this.storageCache.data;
    const db = this.db;
    const byKind = db.prepare(`SELECT kind, COUNT(*) n, COALESCE(SUM(size),0) bytes, COALESCE(SUM(duration_ms),0) durationMs
      FROM work WHERE status='ok' GROUP BY kind ORDER BY bytes DESC`).all();
    // 按 author_id 聚合（同名UP主不混账），名称取 author 表最新昵称
    const authorSql = `SELECT w.author_id id, COALESCE(a.name, w.author_name) name, COUNT(*) n,
        COALESCE(SUM(w.size),0) bytes, COALESCE(SUM(w.duration_ms),0) durationMs
      FROM work w LEFT JOIN author a ON a.id=w.author_id
      WHERE w.status='ok' GROUP BY w.author_id`;
    const authorAll = db.prepare(authorSql).all();
    const byAuthor = [...authorAll].sort((x, y) => y.bytes - x.bytes).slice(0, 20);
    const byDuration = [...authorAll].sort((x, y) => y.durationMs - x.durationMs).slice(0, 20);
    const byCount = [...authorAll].sort((x, y) => y.n - x.n).slice(0, 20);
    const biggest = db.prepare(`SELECT id, author_id, author_name, title, kind, size, duration_ms AS durationMs
      FROM work WHERE status='ok' ORDER BY size DESC LIMIT 20`).all();
    const byDurationWork = db.prepare(`SELECT id, author_id, author_name, title, kind, size, duration_ms AS durationMs
      FROM work WHERE status='ok' ORDER BY duration_ms DESC LIMIT 20`).all();
    const total = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes, COALESCE(SUM(duration_ms),0) durationMs
      FROM work WHERE status='ok'`).get();
    const byResolution = db.prepare(`SELECT CASE
        WHEN COALESCE(width,0)=0 OR COALESCE(height,0)=0 THEN '未知'
        WHEN width>=3840 OR height>=2160 THEN '4K 及以上'
        WHEN width>=2560 OR height>=1440 THEN '2K'
        WHEN width>=1920 OR height>=1080 THEN '1080P'
        WHEN width>=1280 OR height>=720 THEN '720P'
        ELSE '低于 720P' END bucket, COUNT(*) n, COALESCE(SUM(size),0) bytes
      FROM work WHERE status='ok' GROUP BY bucket ORDER BY bytes DESC`).all();
    const byYear = db.prepare(`SELECT COALESCE(NULLIF(year,0),0) year, COUNT(*) n, COALESCE(SUM(size),0) bytes
      FROM work WHERE status='ok' GROUP BY year ORDER BY year DESC`).all();
    const byMonth = db.prepare(`SELECT strftime('%Y-%m', created_at/1000, 'unixepoch', 'localtime') month,
        COUNT(*) n, COALESCE(SUM(size),0) bytes
      FROM work WHERE status='ok' AND created_at>0 GROUP BY month ORDER BY month DESC LIMIT 12`).all().reverse();
    const watch = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(pos_ms),0) posMs, COALESCE(SUM(finished),0) finished FROM watch`).get();
    const trash = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes FROM work WHERE status='trash'`).get();
    const cache = await this.cacheStats();
    const fileSize = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };
    const dbBytes = fileSize(this.dbPath);
    const walBytes = fileSize(this.dbPath + '-wal');
    const app = { cache, dbBytes, walBytes, total: cache.total + dbBytes + walBytes };
    let disk = null;
    try {
      if (this.sourceRoot && fs.existsSync(this.sourceRoot)) {
        const st = fs.statfsSync(this.sourceRoot);
        const free = Number(st.bavail) * Number(st.bsize);
        const capacity = Number(st.blocks) * Number(st.bsize);
        const used = Math.max(0, capacity - Number(st.bfree) * Number(st.bsize));
        disk = { dir: this.sourceRoot, free, total: capacity, used };
      }
    } catch { disk = null; }
    // 无损腾挪（可删部分）：都是能重建的缓存，不动视频
    const slimCache = {
      thumbs: (cache.thumbs || {}).bytes || 0,
      avatars: (cache.avatars || {}).bytes || 0,
      transcode: (cache.transcode || {}).bytes || 0,
      wal: walBytes
    };
    const slimCacheTotal = slimCache.thumbs + slimCache.avatars + slimCache.transcode + slimCache.wal;
    // 降档替换不使用估算：由 main.js 的 slim:plan 拉取 B站 playurl 真实带宽，再按人眼视觉指标计算
    const slim = { cache: slimCache, cacheTotal: slimCacheTotal };
    const data = { total, byKind, byAuthor, byDuration, byCount, biggest, byDurationWork, byResolution, byYear, byMonth, watch, trash, app, disk, slim };
    this.storageCache = { at: now, data };
    return data;
  }

  // 降档探测候选：有 BV 号、分辨率/码率较高，可能降档省空间的本地视频
  slimCandidates() {
    return this.db.prepare(`SELECT id, author_id AS authorId, author_name AS authorName, title, douyin_id AS bvid,
        filename, size, duration_ms AS durationMs, width, height, quality_id AS qualityId
      FROM work WHERE status='ok' AND kind='video' AND COALESCE(douyin_id,'') GLOB 'BV[0-9A-Za-z]*'
        AND size>0 AND duration_ms>0 AND height>=1080`).all()
      .filter((r) => r.height >= 1440 || (Number(r.qualityId) || 0) >= 112
        || (r.size * 8 / (r.durationMs / 1000) / 1000) > 3500);
  }

  // 精确查重（第一层）：同体积分组 → 头/中/尾各抽 64KB 做 sha1 快速筛 → 命中再整文件 sha1 确认
  // 只比头部会被同片头/同黑帧骗到，全量哈希又太慢；这样抽样筛掉 99% 候选、只对可疑的做全量
  async duplicateGroups(onProgress = () => { }, shouldStop = () => false) {
    const rows = this.db.prepare("SELECT id,abs_path,title,author_name,size,kind,width,height,douyin_id FROM work WHERE status='ok' AND size>0 ORDER BY size").all();
    const bySize = new Map();
    for (const r of rows) {
      if (!bySize.has(r.size)) bySize.set(r.size, []);
      bySize.get(r.size).push(r);
    }
    let cand = 0;
    for (const l of bySize.values()) if (l.length > 1) cand += l.length;
    const CH = 65536;
    const readAt = async (fh, pos, len) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead);
    };
    const sampleHash = async (file, size) => {
      const fh = await fsp.open(file, 'r');
      try {
        if (size <= CH * 3) return crypto.createHash('sha1').update(await readAt(fh, 0, size)).digest('hex');
        const h = crypto.createHash('sha1');
        h.update(await readAt(fh, 0, CH));
        h.update(await readAt(fh, Math.floor(size / 2 - CH / 2), CH));
        h.update(await readAt(fh, size - CH, CH));
        return h.digest('hex');
      } finally { await fh.close(); }
    };
    const fullHash = (file) => new Promise((resolve) => {
      const h = crypto.createHash('sha1');
      const s = fs.createReadStream(file, { highWaterMark: 1 << 20 });
      s.on('data', (d) => h.update(d));
      s.on('end', () => resolve(h.digest('hex')));
      s.on('error', () => resolve(''));
    });
    const groups = [];
    let done = 0;
    const tick = async () => {
      done++;
      if (done % 8 === 0) {
        onProgress({ done: Math.min(done, cand), total: cand });
        await new Promise((res) => setImmediate(res));
      }
    };
    for (const [size, list] of bySize) {
      if (shouldStop()) break;
      if (list.length < 2) continue;
      const bySample = new Map();
      for (const r of list) {
        if (shouldStop()) break;
        let h = '';
        try { h = await sampleHash(r.abs_path, size); } catch { continue; }
        if (!bySample.has(h)) bySample.set(h, []);
        bySample.get(h).push(r);
        await tick();
      }
      for (const [, sub] of bySample) {
        if (shouldStop()) break;
        if (sub.length < 2) continue;
        const byFull = new Map();
        for (const r of sub) {
          if (shouldStop()) break;
          const fh = await fullHash(r.abs_path);
          if (!fh) continue;
          if (!byFull.has(fh)) byFull.set(fh, []);
          byFull.get(fh).push(r);
          await new Promise((res) => setImmediate(res));
        }
        for (const [hash, items] of byFull) if (items.length > 1) {
          // 推荐保留位：分辨率高的排前（没有分辨率信息就按体积）
          items.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)) || b.size - a.size);
          groups.push({ hash, size, items });
        }
      }
    }
    onProgress({ done: cand, total: cand });
    return groups.sort((a, b) => b.size * (b.items.length - 1) - a.size * (a.items.length - 1));
  }

  // ---------- 深度查重（第二层）：视频内容指纹 ----------
  // 每 2 秒抽 1 帧（最多 4 帧），缩成 9x8 灰度算 dHash(64 位)，存 work_fp 增量缓存
  // 同内容不同视频 ID、改码率/改分辨率/加边角水印，通常仍有 ≥60% 帧汉明距离 ≤10
  fpEnsure() {
    this.db.exec('CREATE TABLE IF NOT EXISTS work_fp (work_id TEXT PRIMARY KEY, size INTEGER, mtime INTEGER, frames INTEGER, hash TEXT, at INTEGER)');
  }
  fpStats() {
    this.fpEnsure();
    const total = this.db.prepare("SELECT COUNT(*) n FROM work WHERE status='ok' AND kind='video' AND size>0").get().n;
    const cached = this.db.prepare('SELECT COUNT(*) n FROM work_fp WHERE frames>0').get().n;
    return { total, cached };
  }
  fpExtract(file) {
    return new Promise((resolve) => {
      // 一次解码抽 4 帧：比每帧单独 -ss 起一次 ffmpeg 快 3 倍左右
      execFile(ffmpegBinPath(), ['-v', 'error', '-i', file, '-vf', 'fps=1/2,scale=9:8:flags=area', '-frames:v', '4', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'],
        { encoding: 'buffer', timeout: 20000, windowsHide: true, maxBuffer: 1 << 20 }, (err, out) => {
          if (err || !out || !out.length) return resolve({ frames: 0, hash: '' });
          const n = Math.min(4, Math.floor(out.length / 72));
          if (!n) return resolve({ frames: 0, hash: '' });
          const parts = [];
          for (let f = 0; f < n; f++) {
            const base = f * 72;
            let hi = 0, lo = 0, bit = 0;
            for (let r = 0; r < 8; r++) {
              for (let c = 0; c < 8; c++, bit++) {
                if (out[base + r * 9 + c] < out[base + r * 9 + c + 1]) {
                  if (bit < 32) hi = (hi | (1 << (31 - bit))) >>> 0;
                  else lo = (lo | (1 << (31 - (bit - 32)))) >>> 0;
                }
              }
            }
            parts.push(hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0'));
          }
          resolve({ frames: n, hash: parts.join('') });
        });
    });
  }
  // 给还没指纹（或文件已变）的视频补指纹：并发 ffmpeg，可停可续
  async fingerprintAll({ onProgress = () => { }, shouldStop = () => false, concurrency = 3 } = {}) {
    this.fpEnsure();
    const todo = this.db.prepare(`SELECT w.id,w.abs_path,w.size,w.mtime FROM work w LEFT JOIN work_fp f ON f.work_id=w.id
      WHERE w.status='ok' AND w.kind='video' AND w.size>0 AND (f.work_id IS NULL OR f.size<>w.size OR f.mtime<>w.mtime)`).all();
    const total = todo.length;
    if (!total) return { total: 0, done: 0, failed: 0, stopped: false };
    const stmt = this.db.prepare('INSERT OR REPLACE INTO work_fp(work_id,size,mtime,frames,hash,at) VALUES (?,?,?,?,?,?)');
    let done = 0, failed = 0, stopped = false, idx = 0;
    const worker = async () => {
      while (!stopped) {
        const i = idx++;
        if (i >= todo.length) return;
        const w = todo[i];
        const r = await this.fpExtract(w.abs_path);
        if (!r.frames) failed++;
        try { stmt.run(w.id, w.size || 0, w.mtime || 0, r.frames, r.hash, Date.now()); } catch { }
        done++;
        if (done % 5 === 0 || done === total) {
          onProgress({ done, total, failed });
          await new Promise((res) => setImmediate(res));
          if (shouldStop()) stopped = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
    return { total, done, failed, stopped: stopped || shouldStop() };
  }
  async nearDuplicateGroups({ onProgress = () => { }, shouldStop = () => false } = {}) {
    this.fpEnsure();
    const ph = await this.fingerprintAll({
      shouldStop,
      onProgress: (p) => onProgress({ phase: 'fp', total: p.total, done: p.done, failed: p.failed, percent: p.total ? Math.round((p.done / p.total) * 55) : 55 }),
    });
    if (shouldStop()) return { ok: false, stopped: true, groups: [], fp: ph };
    const rows = this.db.prepare(`SELECT f.work_id, f.frames, f.hash, w.author_name, w.title, w.abs_path, w.size, w.douyin_id
      FROM work_fp f JOIN work w ON w.id=f.work_id WHERE f.frames>0 AND w.status='ok' ORDER BY f.work_id`).all();
    const items = [];
    for (const r of rows) {
      const hex = r.hash || '';
      const hs = [];
      for (let i = 0; i + 16 <= hex.length; i += 16) hs.push([parseInt(hex.slice(i, i + 8), 16), parseInt(hex.slice(i + 8, i + 16), 16)]);
      if (hs.length) items.push({ ...r, hs });
    }
    const pop = (x) => { x -= (x >> 1) & 0x55555555; x = (x & 0x33333333) + ((x >> 2) & 0x33333333); return (((x + (x >> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
    const hdist = (a, b) => pop((a[0] ^ b[0]) >>> 0) + pop((a[1] ^ b[1]) >>> 0);
    const R = 10;
    // 用 BK-tree 按「首帧」「中间帧」两个索引找半径 R 的邻居，避免几万条两两比较
    const build = (pick) => {
      let root = null;
      for (let i = 0; i < items.length; i++) {
        const h = pick(items[i]);
        const node = { h, ids: [i], kids: new Map() };
        if (!root) { root = node; continue; }
        let cur = root;
        for (;;) {
          const d = hdist(h, cur.h);
          if (d === 0) { cur.ids.push(i); break; }
          const nx = cur.kids.get(d);
          if (!nx) { cur.kids.set(d, node); break; }
          cur = nx;
        }
      }
      return { root, pick };
    };
    const query = (tree, h, out) => {
      if (!tree.root) return;
      const stack = [tree.root];
      while (stack.length) {
        const n = stack.pop();
        const d = hdist(h, n.h);
        if (d <= R) for (const i of n.ids) out.add(i);
        for (const [edge, child] of n.kids) if (Math.abs(edge - d) <= R) stack.push(child);
      }
    };
    const parent = new Int32Array(items.length);
    for (let i = 0; i < items.length; i++) parent[i] = i;
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const unite = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
    const trees = [build((it) => it.hs[0]), build((it) => it.hs[it.hs.length >> 1])];
    for (let i = 0; i < items.length; i++) {
      if ((i & 511) === 0) {
        if (shouldStop()) return { ok: false, stopped: true, groups: [], fp: ph };
        onProgress({ phase: 'near', done: i, total: items.length, percent: 55 + Math.round((i / Math.max(1, items.length)) * 45) });
        await new Promise((res) => setImmediate(res));
      }
      const a = items[i];
      const cand = new Set();
      for (const t of trees) query(t, t.pick(a), cand);
      for (const j of cand) {
        if (j <= i) continue;
        const b = items[j];
        const m = Math.min(a.hs.length, b.hs.length);
        let ok = 0;
        for (let f = 0; f < m; f++) if (hdist(a.hs[f], b.hs[f]) <= R) ok++;
        if (ok >= Math.max(1, Math.ceil(m * 0.6))) unite(i, j);
      }
    }
    const gm = new Map();
    for (let i = 0; i < items.length; i++) {
      const r = find(i);
      if (!gm.has(r)) gm.set(r, []);
      gm.get(r).push(items[i]);
    }
    const groups = [...gm.values()].filter((g) => g.length > 1).map((g) => {
      g.sort((a, b) => (b.size || 0) - (a.size || 0));
      return {
        size: g[0].size || 0,
        frames: Math.min(...g.map((x) => x.frames || 0)),
        items: g.map((x) => ({ id: x.work_id, author_name: x.author_name, title: x.title, abs_path: x.abs_path, size: x.size, douyin_id: x.douyin_id || '', frames: x.frames })),
      };
    }).sort((a, b) => b.items.length - a.items.length || b.size - a.size);
    onProgress({ phase: 'near', done: items.length, total: items.length, percent: 100, groups: groups.length });
    return { ok: true, groups, fp: ph, scanned: items.length };
  }

  // ---------- 标题导出 ----------
  exportDescriptions(scope = {}) {
    let rows;
    if (scope.type === 'author' && scope.id) {
      rows = this.db.prepare(`SELECT author_name, title, dy_desc, douyin_id, created_at FROM work
        WHERE author_id=? AND status='ok' ORDER BY COALESCE(NULLIF(dy_create_time,0),created_at) DESC`).all(scope.id);
    } else if (scope.type === 'collection' && scope.id) {
      rows = this.db.prepare(`SELECT w.author_name, w.title, w.dy_desc, w.douyin_id, w.created_at
        FROM collection_item i JOIN work w ON w.id=i.work_id WHERE i.collection_id=? ORDER BY i.added_at DESC`).all(scope.id);
    } else {
      rows = this.db.prepare(`SELECT author_name, title, dy_desc, douyin_id, created_at FROM work
        WHERE status='ok' ORDER BY COALESCE(NULLIF(dy_create_time,0),created_at) DESC`).all();
    }
    return rows.map((r) => ({
      author: r.author_name,
      title: r.title || '',
      desc: r.dy_desc || '',
      douyinId: r.douyin_id || '',
      url: r.douyin_id ? 'https://www.bilibili.com/video/' + r.douyin_id : '',
      date: r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : ''
    }));
  }

  // ---------- 备份 / 恢复 ----------
  backupDir() { return path.join(this.dataDir, 'backups'); }

  // 分片流式复制 + 进度回调，大库也不会把主进程卡住
  async backupCreate(reason = 'manual', onProgress = () => { }) {
    if (this.backingUp) throw new Error('已有备份任务在进行中');
    if (!fs.existsSync(this.dbPath)) throw new Error('数据库文件不存在');
    this.backingUp = true;
    try {
      const dir = this.backupDir();
      await fsp.mkdir(dir, { recursive: true });
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const name = `library-${reason === 'manual' ? '' : reason + '-'}${stamp}.db`;
      const out = path.join(dir, name);
      const size = await copyThrottled(this.dbPath, out, (p) => onProgress({ phase: 'copy', percent: p }));
      // pre-restore 快照不代表「已备份过」，否则自动备份会一直判定为刚备份完
      if (reason !== 'pre-restore') this.meta('last_backup_at', Date.now());
      return { path: out, name: path.basename(out), size, at: Date.now() };
    } finally {
      this.backingUp = false;
    }
  }

  // 只保留最近 N 份，避免备份目录无限膨胀
  pruneBackups(keep = 10) {
    const list = this.backupList();
    let removed = 0;
    for (const b of list.slice(Math.max(1, keep))) {
      try { fs.unlinkSync(b.path); removed++; } catch { }
    }
    return { total: list.length, removed };
  }

  async maybeAutoBackup(hours = 24, keep = 10) {
    const last = Number(this.meta('last_backup_at') || 0);
    if (last && Date.now() - last < hours * 3600 * 1000) return null;
    if (!fs.existsSync(this.dbPath)) return null;
    const r = await this.backupCreate('auto');
    this.pruneBackups(keep);
    return r;
  }

  backupList() {
    const dir = this.backupDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.db')).map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, path: path.join(dir, f), size: st.size, at: st.mtimeMs, kind: /pre-restore/.test(f) ? 'pre-restore' : /auto/.test(f) ? 'auto' : 'manual' };
    }).sort((a, b) => b.at - a.at);
  }

  // 备份体检：只读打开备份文件，数出里面到底有多少UP主/视频，方便对比与单表回滚
  backupInspect(file) {
    if (!file || !fs.existsSync(file)) throw new Error('备份文件不存在');
    let src;
    try { src = new DatabaseSync(file, { readOnly: true }); } catch { src = new DatabaseSync(file); }
    try {
      const count = (t) => { try { return src.prepare(`SELECT COUNT(*) n FROM ${q(t)}`).get().n; } catch { return 0; } };
      return {
        path: file,
        size: fs.statSync(file).size,
        at: fs.statSync(file).mtimeMs,
        authors: count('author'), works: count('work'), mixes: count('mix'),
        collections: count('collection'),
        watched: count('watch'), favs: count('fav'), comments: count('comment')
      };
    } finally { try { src.close(); } catch { } }
  }

  // 单表回滚：把备份里的某张表整体换回来（其余表保持当前状态）
  restoreTable(file, table) {
    const ALLOW = new Set(['work', 'author', 'mix', 'collection', 'collection_item', 'watch', 'fav', 'comment', 'like_state']);
    if (!ALLOW.has(table)) throw new Error('这张表不支持单独回滚');
    if (!file || !fs.existsSync(file)) throw new Error('备份文件不存在');
    let src;
    try { src = new DatabaseSync(file, { readOnly: true }); } catch { src = new DatabaseSync(file); }
    let rows = [];
    let cols = [];
    try {
      cols = src.prepare(`PRAGMA table_info(${q(table)})`).all().map((c) => c.name);
      if (!cols.length) throw new Error('备份里没有这张表');
      rows = src.prepare(`SELECT * FROM ${q(table)}`).all();
    } finally { try { src.close(); } catch { } }
    const have = new Set(this.db.prepare(`PRAGMA table_info(${q(table)})`).all().map((c) => c.name));
    const use = cols.filter((c) => have.has(c));
    if (!use.length) throw new Error('备份与当前库的表结构不兼容');
    const ins = this.db.prepare(`INSERT OR REPLACE INTO ${q(table)}(${use.map(q).join(',')}) VALUES(${use.map(() => '?').join(',')})`);
    this.db.exec('BEGIN IMMEDIATE');
    let n = 0;
    try {
      this.db.exec(`DELETE FROM ${q(table)}`);
      for (const r of rows) { ins.run(...use.map((c) => r[c] === undefined ? null : r[c])); n++; }
      if (table === 'work') this.db.exec("INSERT INTO work_fts(work_fts) VALUES('rebuild')");
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw e;
    }
    this.storageCache = null;
    return { ok: true, table, n };
  }

  // 采集看板：扫描/同步的成功率与耗时趋势
  scanTrend(limit = 40) {
    const rows = this.db.prepare(`SELECT id,root,started_at,finished_at,files,works,authors,status
      FROM scan_run ORDER BY started_at DESC LIMIT ?`).all(limit);
    const items = rows.reverse().map((r) => ({
      id: r.id, at: r.started_at, ms: r.finished_at ? r.finished_at - r.started_at : 0,
      files: r.files || 0, works: r.works || 0, authors: r.authors || 0, status: r.status
    }));
    const ok = items.filter((x) => x.status === 'ok').length;
    return { items, ok, total: items.length, avgMs: items.length ? Math.round(items.reduce((s, x) => s + x.ms, 0) / items.length) : 0 };
  }

  // 恢复前必须先把当前库快照出来；快照失败就中止，绝不在没有退路的情况下覆盖
  async backupRestore(file, onProgress = () => { }) {
    if (!file || !fs.existsSync(file)) throw new Error('备份文件不存在');
    if (!isSqliteFile(file)) throw new Error('这不是有效的 SQLite 备份文件');
    if (this.backingUp) throw new Error('已有备份任务在进行中，稍后再试');
    const snap = await this.backupCreate('pre-restore', onProgress);
    this.close();
    try { fs.unlinkSync(this.dbPath + '-wal'); } catch { }
    try { fs.unlinkSync(this.dbPath + '-shm'); } catch { }
    try {
      await copyThrottled(file, this.dbPath, (p) => onProgress({ phase: 'restore', percent: p }));
      this.reopen();
      this.autoPrune();
      return { ok: true, snapshot: snap };
    } catch (e) {
      logError('restore', e);
      // 恢复失败要把快照还回去，否则库就空了
      try {
        await copyThrottled(snap.path, this.dbPath);
        this.reopen();
      } catch (e2) { logError('restore-rollback', e2); }
      throw e;
    }
  }

  reopen() {
    this.close();
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.feeds.clear();
    this.storageCache = null;
    return true;
  }

  scanState() {
    return { scanning: this.scanning, progress: this.scanProgress };
  }

  // ---------- 缓存管理 ----------
  // 必须异步：缓存目录可能有几万个缩略图，同步 stat 会把整个主进程卡住
  async dirUsage(dir) {
    let bytes = 0, count = 0;
    let batch = 0;
    const walk = async (d) => {
      let es;
      try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { await walk(p); continue; }
        try { bytes += (await fsp.stat(p)).size; count++; } catch { }
        if (++batch % 500 === 0) await new Promise((r) => setImmediate(r));
      }
    };
    await walk(dir);
    return { dir, bytes, count };
  }

  async cacheStats() {
    const [thumbs, avatars, transcode] = await Promise.all([
      this.dirUsage(this.thumbDir),
      this.dirUsage(path.join(this.dataDir, 'cache', 'avatars')),
      this.dirUsage(path.join(this.dataDir, 'transcode'))
    ]);
    const total = Object.values({ thumbs, avatars, transcode }).reduce((s, x) => s + x.bytes, 0);
    return { thumbs, avatars, transcode, total };
  }

  async cacheClear(kind) {
    const map = {
      thumbs: [this.thumbDir, () => this.db.prepare('UPDATE work SET cover_path=NULL').run()],
      avatars: [path.join(this.dataDir, 'cache', 'avatars'), () => this.db.prepare('UPDATE author SET avatar_path=NULL').run()],
      transcode: [path.join(this.dataDir, 'transcode'), null]
    };
    const target = map[kind];
    if (!target) throw new Error('未知缓存类型');
    await fsp.rm(target[0], { recursive: true, force: true });
    await fsp.mkdir(target[0], { recursive: true });
    if (target[1]) target[1]();
    return { ok: true, kind };
  }

  // ---------- 文件存在性对账 ----------
  // 用户可能直接在资源管理器删除/移动文件。只改状态，不删数据库历史；文件重新出现或全量扫描后可恢复。
  async reconcileFiles() {
    if (!this.sourceRoot || !fs.existsSync(this.sourceRoot)) {
      return { ok: false, error: '素材根目录不存在或磁盘未连接，未标记任何视频（避免移动硬盘掉线时误隐藏）' };
    }
    const rows = this.db.prepare("SELECT id, abs_path, kind, author_name, status FROM work WHERE status IN ('ok','missing')").all();
    const markMissing = [];
    const markOk = [];
    const examples = [];

    for (let i = 0; i < rows.length; i += 200) {
      const batch = rows.slice(i, i + 200);
      const flags = await Promise.all(batch.map((r) => {
        if (!r.abs_path) return Promise.resolve(false);
        return fsp.access(r.abs_path, fs.constants.F_OK).then(() => true).catch(() => false);
      }));
      for (let k = 0; k < batch.length; k++) {
        const r = batch[k];
        if (!flags[k] && r.status === 'ok') {
          markMissing.push(r.id);
          if (examples.length < 20) examples.push({ id: r.id, author: r.author_name, path: r.abs_path });
        } else if (flags[k] && r.status === 'missing') {
          markOk.push(r.id);
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    const runIds = (ids, sql) => {
      const stmt = this.db.prepare(sql);
      for (const id of ids) stmt.run(id);
    };
    if (markMissing.length) runIds(markMissing, "UPDATE work SET status='missing' WHERE id=?");
    if (markOk.length) runIds(markOk, "UPDATE work SET status='ok' WHERE id=?");
    if (markMissing.length || markOk.length) this.refreshCounts();
    this.meta('last_reconcile', new Date().toISOString());
    this.storageCache = null;
    return {
      ok: true,
      checked: rows.length,
      missing: markMissing.length,
      restored: markOk.length,
      examples,
      at: Date.now(),
    };
  }

  // ---------- 数据体检 ----------
  async healthCheck() {
    const rows = this.db.prepare("SELECT id, abs_path, author_name, kind, size FROM work WHERE status='ok'").all();
    let missing = 0;
    const examples = [];
    // 分批并发 stat：几万条也不会把主进程同步卡死
    for (let i = 0; i < rows.length; i += 200) {
      const batch = rows.slice(i, i + 200);
      const flags = await Promise.all(batch.map((r) => (r.abs_path ? fsp.stat(r.abs_path).then(() => true).catch(() => false) : Promise.resolve(false))));
      for (let k = 0; k < batch.length; k++) {
        const r = batch[k];
        if (!flags[k]) {
          missing++;
          if (examples.length < 20) examples.push({ id: r.id, author: r.author_name, path: r.abs_path });
        }
      }
      await new Promise((res) => setImmediate(res));
    }
    const cache = await this.cacheStats();
    const dbSize = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    let walSize = 0;
    try { walSize = fs.statSync(this.dbPath + '-wal').size; } catch { }
    let integrity = 'ok';
    try { integrity = this.db.prepare('PRAGMA quick_check').get().quick_check || 'ok'; } catch (e) { integrity = e.message; }
    const noThumb = this.db.prepare("SELECT COUNT(*) n FROM work WHERE kind='video' AND (cover_path IS NULL OR cover_path='')").get().n;
    const noSec = this.db.prepare("SELECT COUNT(*) n FROM author WHERE sec_uid IS NULL OR sec_uid=''").get().n;
    const lastScan = this.meta('last_scan') || '';
    return {
      total: rows.length,
      missing,
      examples,
      noThumb,
      noSec,
      dbSize,
      walSize,
      cache,
      cacheBytes: cache.total || 0,
      integrity,
      lastScan,
      scanRuns: this.db.prepare('SELECT COUNT(*) n FROM scan_run').get().n,
      watched: this.db.prepare('SELECT COUNT(*) n FROM watch').get().n,
      trash: this.db.prepare("SELECT COUNT(*) n FROM work WHERE status='trash'").get().n,
      needsRescan: this.meta('needs_rescan') === '1',
      tips: [
        missing ? `${missing} 个索引文件在磁盘上不存在，可在本页隐藏失效记录，或重建索引重新扫描` : '',
        noThumb ? `${noThumb} 条视频还没有封面，可运行缩略图预热` : '',
        noSec ? `${noSec} 位UP主缺 MID，B站数据无法同步` : '',
        cache.total > 2 * 1024 * 1024 * 1024 ? '缓存已超过 2GB，建议清理' : '',
        walSize > 64 * 1024 * 1024 ? 'WAL 文件较大，建议执行数据库维护' : '',
        this.meta('needs_rescan') === '1' ? '上次扫描中途中断，库可能不完整，建议立即全量重建索引' : '',
        integrity !== 'ok' ? '数据库完整性检查未通过：' + integrity : ''
      ].filter(Boolean)
    };
  }

  // 体检页的「一键修复」：只做低风险动作，删文件类的一律不动
  async healthFix(kind) {
    if (kind === 'prune') {
      const r = this.pruneLogs();
      this.meta('prune_at', Date.now());
      return { ok: true, kind, ...r };
    }
    if (kind === 'thumbs') {
      const n = this.db.prepare("UPDATE work SET cover_path=NULL, cover_from=NULL ").run().changes;
      return { ok: true, kind, changed: n };
    }
    if (kind === 'maintenance') return { ok: true, kind, ...this.maintenance() };
    if (kind === 'trash') return { ok: true, kind, ...this.purgeTrash(0) };
    if (kind === 'rescan') { this.meta('needs_rescan', '0'); return { ok: true, kind }; }
    throw new Error('未知修复类型');
  }

  maintenance() {
    const before = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    this.pruneLogs();
    this.meta('prune_at', Date.now());
    try { this.db.exec('PRAGMA optimize'); } catch { }
    try { this.db.exec('VACUUM'); } catch { }
    const after = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    return { before, after, saved: Math.max(0, before - after) };
  }

  // 播放结束后的「下一条」：先同UP主其他视频，再补B站相关推荐
  async playerSuggest(workId, limit = 12) {
    const row = this.db.prepare('SELECT * FROM work WHERE id=?').get(workId);
    if (!row) return [];
    const same = this.db.prepare(`SELECT * FROM work WHERE author_id=? AND id<>? AND status='ok'
      ORDER BY ABS(COALESCE(NULLIF(dy_create_time,0),created_at) - ?) ASC LIMIT ?`)
      .all(row.author_id, workId, row.dy_create_time || row.created_at || 0, Math.min(limit, 8));
    const out = same.map((w) => ({ ...mapWork(w), suggest: 'same-author' }));
    if (out.length >= limit) return out;
    if (row.douyin_id) {
      try {
        const dy = require('./bilibili').default;
        const r = await dy.related(row.douyin_id, 12).catch(() => null);
        for (const w of ((r && r.items) || [])) {
          if (out.length >= limit) break;
          if (out.some((x) => x.id === w.awemeId)) continue;
          const local = this.db.prepare('SELECT * FROM work WHERE douyin_id=? LIMIT 1').get(w.awemeId);
          if (local) out.push({ ...mapWork(local), suggest: 'related' });
        }
      } catch { }
    }
    return out;
  }

  close() { try { this.db.close(); } catch { } }
}

function parseName(filename) {
  const base = path.basename(filename, path.extname(filename));
  let m = base.match(/^(BV[0-9A-Za-z]+)[_\s-]+(.+)$/);
  if (m) return { id: m[1], title: m[2].trim() || m[1] };
  m = base.match(/^av(\d+)[_\s-]+(.+)$/i);
  if (m) return { id: 'av' + m[1], title: m[2].trim() || m[1] };
  m = base.match(/^(\d{8,})[_\s-]+(.+)$/);
  if (m) return { id: m[1], title: m[2].trim() || m[1] };
  const pure = base.match(/^(BV[0-9A-Za-z]+|\d{8,})$/);
  if (pure) return { id: pure[1], title: '' };
  return { id: '', title: base };
}

function cleanTitle(name) {
  let m = name.match(/^(BV[0-9A-Za-z]+)[_\s-]+(.+)$/);
  if (m) return m[2].trim() || m[1];
  m = name.match(/^av\d+[_\s-]+(.+)$/i);
  if (m) return m[1].trim();
  m = name.match(/^(\d{8,})[_\s-]+(.+)$/);
  if (m) return m[2].trim() || m[1];
  return name.replace(/^(BV[0-9A-Za-z]+|av\d+|\d{8,})/, '').trim() || name;
}

function mapAuthor(a) {
  return {
    id: a.id, name: a.name, localName: a.name, dirRel: a.dir_rel || a.name,
    group: /^(我的点赞|我的收藏)(?:\/|$)/.test(a.dir_rel || '') ? a.dir_rel.split('/')[0] : '',
    dyName: a.dy_nickname || '', avatar: a.avatar_path,
    uid: a.uid, douyin_id: a.douyin_id, secUid: a.sec_uid, signature: a.dy_signature || a.signature,
    workCount: a.work_count, likeCount: a.like_count, followerCount: a.follower_count, followingCount: a.following_count,
    dyWorkCount: a.dy_work_count, dyLikeCount: a.dy_like_count, dyFollowerCount: a.dy_follower_count,
    dyFollowingCount: a.dy_following_count, avatarUrl: a.avatar_url, syncedAt: a.dy_synced_at, lastAt: a.last_at,
    subscribed: !!a.subscribed, dyNewCount: a.dy_new_count || 0,
    alias: a.alias || '', blocked: !!a.blocked, hidden: !!a.hidden
  };
}

// 列表筛选：分辨率（按短边分档，竖屏 1080x1920 仍算 1080P）、时长、发布年份
function addWorkFilters(where, args, { res = null, dur = null, year = null } = {}) {
  if (res) {
    const mh = 'MIN(COALESCE(w.width,0),COALESCE(w.height,0))';
    if (res === '4k') where.push(`${mh}>=2160`);
    else if (res === '2k') where.push(`${mh}>=1440 AND ${mh}<2160`);
    else if (res === '1080') where.push(`${mh}>=1080 AND ${mh}<1440`);
    else if (res === '720') where.push(`${mh}>=720 AND ${mh}<1080`);
    else if (res === 'sd') where.push(`${mh}>0 AND ${mh}<720`);
  }
  if (dur) {
    const d = 'COALESCE(NULLIF(w.duration_ms,0),COALESCE(w.dy_duration_ms,0))';
    if (dur === 'lt1') where.push(`${d}>0 AND ${d}<60000`);
    else if (dur === '1to5') where.push(`${d}>=60000 AND ${d}<300000`);
    else if (dur === '5to15') where.push(`${d}>=300000 AND ${d}<900000`);
    else if (dur === '15to30') where.push(`${d}>=900000 AND ${d}<1800000`);
    else if (dur === '30to60') where.push(`${d}>=1800000 AND ${d}<3600000`);
    else if (dur === 'gt60') where.push(`${d}>=3600000`);
  }
  const y = Number(year) || 0;
  if (y > 0) {
    where.push("CAST(strftime('%Y', COALESCE(NULLIF(w.dy_create_time,0),w.created_at)/1000,'unixepoch','localtime') AS INTEGER)=?");
    args.push(y);
  }
}

function audioLabelFromCodec(codecs) {
  const c = String(codecs || '').toLowerCase();
  if (/flac|alac|lpcm/.test(c)) return 'Hi-Res';
  if (/ec-3|eac3|ac-3/.test(c)) return '杜比全景声';
  if (/mp4a|aac/.test(c)) return 'AAC';
  return '';
}

function workPartNo(w) {
  const fn = String((w && w.filename) || '');
  let m = /.*_P(\d+)(?=\D|$)/i.exec(fn);
  if (m) return Number(m[1]) || 0;
  m = /\sP(\d+)(?=\s|$)/i.exec(String((w && (w.title || w.dy_desc)) || ''));
  return m ? Number(m[1]) || 0 : 0;
}
// 列表按稿件聚合用的 SQL 片段：无 BV 的本地文件各自独立，有 BV 的按 BV 归组
function partGroupKeySql(a) {
  return `CASE WHEN COALESCE(${a}.douyin_id,'')<>'' THEN ${a}.douyin_id ELSE 'row:'||${a}.id END`;
}
function workPartNoSql(a) {
  const at = `(CASE WHEN instr(lower(${a}.filename),'_p')>0 THEN CAST(substr(${a}.filename,instr(lower(${a}.filename),'_p')+2) AS INTEGER) ELSE 0 END)`;
  return `COALESCE(NULLIF(${at},0),999)`;
}
// 已查出的作品列表按稿件折叠多P，供搜索/分批列表复用
function collapseWorkParts(rows) {
  const out = [];
  const index = new Map();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const key = r.douyinId ? String(r.douyinId) : '';
    if (!key) { out.push(r); continue; }
    const prev = index.get(key);
    if (!prev) {
      const copy = { ...r };
      index.set(key, copy);
      out.push(copy);
    } else {
      const ids = prev.partIds || (prev.partIds = [prev.id]);
      ids.push(r.id);
      const pn = Number(r.partNo) || 0;
      const pp = Number(prev.partNo) || 0;
      if (pn > 0 && (!pp || pn < pp)) {
        Object.assign(prev, r, { partIds: ids });
      }
    }
  }
  for (const r of out) {
    if (r.partIds && r.partIds.length > 1) {
      r.partCount = r.partIds.length;
      r.partIds = [...new Set(r.partIds)];
      r.partCount = r.partIds.length;
    } else delete r.partIds;
  }
  return out;
}

function mapWork(w) {
  return {
    id: w.id, authorId: w.author_id, author: w.author_name, douyinId: w.douyin_id,
    kind: w.kind, title: w.title, desc: w.dy_desc || '', dyId: w.douyin_id,
    partNo: workPartNo(w),
    filename: w.filename, relPath: w.rel_path, absPath: w.abs_path,
    size: w.size, mtime: w.mtime, durationMs: w.duration_ms || w.dy_duration_ms || 0, width: w.width, height: w.height,
    qualityId: w.quality_id || 0,
    qualityLabel: Library.qualityLabel(w.quality_id, w.width, w.height),
    audioCodec: w.audio_codec || '',
    audioLabel: audioLabelFromCodec(w.audio_codec),
    likes: w.dy_likes || 0, commentsCount: w.dy_comments || 0, collects: w.dy_collects || 0,
    shares: w.dy_shares || 0, plays: w.dy_plays || 0, syncedAt: w.dy_synced_at,
    mixId: w.mix_id, year: w.year, quarter: w.quarter,
    pinned: !!(w.dy_top || (w.pin_at > 0)),
    createdAt: w.dy_create_time || w.created_at,
    dyCreatedAt: w.dy_create_time || 0, fileCreatedAt: w.created_at,
    cover: 'idy://thumb/' + w.id + (w.cover_from === 'bili' ? '?o=1' : ''), media: 'idy://media/' + w.id
  };
}

// ===== 无损降档核算：人眼视觉生理 + B站真实流码率 =====
// 视力基准：20/20 标准视力分辨极限为 1 弧分/像素 → 60 像素/度（60 ppd）。
//   ITU-R BT.500 / BT.2022 以「相邻两像素在眼节点张 1 弧分」定义设计观看距离（1080P ≈ 3.1H，4K ≈ 1.5H）；
//   Nature Communications 2025 实测 20/20 对应 60 ppd（年轻人群平均约 94 ppd），这里取更保守的 60 ppd。
// 对比敏感度：CSF（Barten 模型）峰值在 2–4 cpd、高频约 60 cpd 截止，超过该空间频率的像素细节人眼感知不到。
const VISUAL_LIMIT_PPD = 60;
const SLIM_QN_LABEL = { 127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60', 112: '1080P+ 高码率', 100: '智能修复', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };
function visionMetrics(screenIn, distCm) {
  const s = Math.max(3, Math.min(200, Number(screenIn) || 27));
  const d = Math.max(20, Math.min(2000, Number(distCm) || 110));
  // 16:9 屏幕高度 = 对角线 × 9 / √(16²+9²)
  const hCm = s * 2.54 * 9 / Math.sqrt(16 * 16 + 9 * 9);
  const vFov = 2 * Math.atan(hCm / (2 * d)) * 180 / Math.PI;
  const ppd = (px) => Math.round((Number(px) / vFov) * 10) / 10;
  return {
    screenIn: s, distCm: d, screenHeightCm: Math.round(hCm * 10) / 10,
    vFovDeg: Math.round(vFov * 100) / 100, limitPpd: VISUAL_LIMIT_PPD,
    ppdAt: { 2160: ppd(2160), 1440: ppd(1440), 1080: ppd(1080), 720: ppd(720), 480: ppd(480) }
  };
}
function codecRank(codecs) {
  const s = String(codecs || '').toLowerCase();
  if (/^avc/.test(s)) return 0;
  if (/^(hev|hvc)/.test(s)) return 1;
  if (/^av01/.test(s)) return 2;
  return 3;
}
// works：本地候选行；probes：work_id → { ok, streams:[{id,width,height,bandwidth,codecs}], audioBandwidth }（B站真实流）
function computeSlimPlan(works, probes, opt = {}) {
  const vis = visionMetrics(opt.screenIn, opt.distCm);
  const MIN_SAVE = 20 * 1024 * 1024, MIN_RATIO = 0.15;
  const items = [];
  let noPpd = 0;
  for (const w of (Array.isArray(works) ? works : [])) {
    const p = probes && typeof probes.get === 'function' ? probes.get(w.id) : (probes && probes[w.id]);
    if (!p || !p.ok || !Array.isArray(p.streams) || !p.streams.length) continue;
    const curH = Number(w.height) || 0, curSize = Number(w.size) || 0, durMs = Number(w.durationMs) || 0;
    if (!curH || !curSize || !durMs) continue;
    const curKbps = curSize * 8 / (durMs / 1000) / 1000;
    const curQn = Number(w.qualityId) || 0;
    // 每档清晰度只留一路代表流：优先 AVC，其次 HEVC / AV1（与客户端默认播放一致），同编码取低码率
    const byQn = new Map();
    for (const s of p.streams) {
      const qn = Number(s.id) || 0, bw = Number(s.bandwidth) || 0, h = Number(s.height) || 0;
      if (!qn || !bw || !h) continue;
      const prev = byQn.get(qn);
      const rank = codecRank(s.codecs);
      if (!prev || rank < prev.rank || (rank === prev.rank && bw < prev.bw)) byQn.set(qn, { qn, h, bw, codec: s.codecs || '', rank });
    }
    const audioBw = Number(p.audioBandwidth) || 0;
    const sizeOf = (bw) => Math.round((bw + audioBw) * (durMs / 1000) / 8);
    // 1) 降分辨率：目标档在所选观看条件下的像素密度 ≥ 60 ppd（落在人眼分辨极限之外）
    let picked = null;
    for (const t of byQn.values()) {
      if (t.h >= curH) continue;
      const ppd = t.h / vis.vFovDeg;
      if (ppd < VISUAL_LIMIT_PPD) continue;
      if (!picked || t.bw < picked.bw) picked = { ...t, ppd, reason: 'resolution' };
    }
    // 2) 同分辨率降码率档：当前为大会员高码率档（1080P+ / 1080P60）→ B站标准 1080P
    if (!picked && curQn >= 112 && curQn !== 120 && curQn !== 127) {
      const std = byQn.get(80);
      if (std && std.h === curH && std.bw < curKbps * 1000 * 0.7) picked = { ...std, ppd: curH / vis.vFovDeg, reason: 'bitrate' };
    }
    if (!picked) {
      for (const t of byQn.values()) if (t.h < curH) { noPpd++; break; }
      continue;
    }
    const targetBytes = sizeOf(picked.bw);
    const save = curSize - targetBytes;
    if (save < MIN_SAVE || save / curSize < MIN_RATIO) continue;
    items.push({
      id: w.id, authorId: w.authorId || '', authorName: w.authorName || '', title: w.title || '',
      width: w.width || 0, height: curH, size: curSize, durationMs: durMs,
      currentKbps: Math.round(curKbps), currentQn: curQn,
      currentLabel: SLIM_QN_LABEL[curQn] || Library.qualityLabel(curQn, w.width, curH) || (curH + 'P'),
      targetQn: picked.qn, targetLabel: SLIM_QN_LABEL[picked.qn] || Library.qualityLabel(picked.qn, 0, picked.h) || (picked.h + 'P'),
      targetHeight: picked.h, targetCodec: picked.codec,
      targetBandwidth: picked.bw, audioBandwidth: audioBw,
      targetKbps: Math.round(picked.bw / 1000),
      targetBytes, save, targetPpd: Math.round(picked.ppd * 10) / 10, reason: picked.reason
    });
  }
  items.sort((a, b) => b.save - a.save);
  const totalSave = items.reduce((n, d) => n + d.save, 0);
  return { vision: vis, count: items.length, totalSave, skippedPoorPpd: noPpd, items: items.slice(0, 100) };
}

module.exports = { Library, SOURCE_ROOT, DEFAULT_SOURCE_ROOT, parseName, cleanTitle, idOf, isInside, collapseWorkParts, visionMetrics, computeSlimPlan, VISUAL_LIMIT_PPD };
