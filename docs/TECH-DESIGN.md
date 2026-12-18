# bilidown 技术设计文档（TECH-DESIGN v1.1）

> 文档说明：本文档由 IDY（抖音版）移植而来，平台相关表述已按哔哩哔哩版替换（IDY→bilidown、抖音号→B站号、SEC_UID→MID、aweme→bvid）；未展开的通用架构与交互设计仍然适用，B 站接口口径以 README 为准。


> 目标：把 bilidown 做成「桌面版B站 1:1 复刻 UI + 本地作者素材库播放器」，并在 **百万级视频 / 百 TB 级素材 / 几十 GB 单文件** 三个量级上做到不卡、不串、不崩。
> 基线：PRD v4.0（`E:\bilidown\PRD.md`）、prototype-v2（`E:\bilidown\prototype-v2`）。
> 范围：只读素材目录 `F:\B站工具x64\作品\作者作品`，所有产物只写 `E:\bilidown` 与安装后的用户数据目录，不往素材目录写任何文件。
> 本文只解决「怎么做到」，不重复 PRD 的功能清单；功能编号（F-xxx）与验收编号（AC-xxx）直接引用 PRD v4.0。

---

## 0. 文档信息

| 项 | 值 |
|---|---|
| 版本 | 1.1（2026-12-04） |
| 状态 | 待评审，评审通过后作为开发基线 |
| 变更 | 1.1 新增账号与个人数据预留（5.8 / 9.5 / 10.4），令牌边界与双账号隔离 |
| 作者 | bilidown 技术组 |
| 关联文档 | `PRD.md` v4.0、`docs/PRD-v3.0.md`、`prototype-v2/README.md` |
| 适用端 | Windows 10 1809+ / Windows 11，x64，本地 NTFS 磁盘为主 |
| 非目标 | 直播、放映厅、短剧、热点、游戏、云同步、多端账号体系 |

### 0.1 术语

- **源（Source）**：一个被用户添加的素材根目录，例如 `F:\B站工具x64\作品\作者作品`。每个源有独立 UUID 与独立数据库文件。
- **作品（Work）**：一条视频、一个图集或一个合集条目，对应磁盘上的一个文件或一组文件。
- **L0/L1/L2 索引**：路径级索引 / 媒体元数据索引 / 关键帧与缩略图索引，见第 6 章。
- **首帧时间（TTFF）**：从用户点击播放到画面出现第一帧的耗时。
- **精确 seek**：落到目标时间点的 seek，不吸附到关键帧。

### 0.2 六条硬指标的正式定义

用户原话是六个「不卡顿/不串」，工程上必须转成可测量、可回归的 SLO，否则无法验收。

| 编号 | 用户表述 | 工程定义 | 目标（P95，基线机） | 验收方法 |
|---|---|---|---|---|
| P1 | 百万个视频搜索不卡顿 | 100 万条 work 记录，输入 2~20 字符关键词，首屏 50 条结果返回时间 | ≤ 60 ms；输入到首帧渲染 ≤ 120 ms | 合成 100 万行数据集 + 固定 200 条查询集，脚本计时 |
| P2 | 百 T 级数据不串库不串表 | 两个源存在相同 `douyin_id` 时，任何页面/查询只返回当前源数据；跨源聚合结果带源标识 | 串源缺陷 0；跨源查询结果可解释 | 双源同 ID 夹具 + 属性测试 + UI 断言 |
| P3 | 几十 G 高清/蓝光播放不卡 | 60 GB 4K HEVC Remux，播放 10 分钟，掉帧与卡顿次数 | 0 次 > 100 ms 的卡顿；丢帧 < 0.1% | 播放日志 + `mpv` 统计 + 录屏帧分析 |
| P4 | 任意拖动进度条不卡 | 拖拽期间 UI 帧率；松手后首帧、精确帧时间 | 拖拽 120 Hz 屏幕 ≥ 110 fps；松手首帧 ≤ 300 ms；精确帧 ≤ 800 ms | 20 个随机时间点，各 10 次，取 P95 |
| P5 | 进入任意界面不卡 | 路由切换（含数据首屏）耗时 | 本地命中 ≤ 150 ms；冷数据 ≤ 400 ms | Performance trace，逐路由 30 次 |
| P6 | 随意缩放界面不卡 | 50%~200% 连续缩放时的长任务与帧率 | 无 > 50 ms 长任务；≥ 55 fps | DevTools trace + 真实滚轮缩放 |

> 说明：P3/P4 的目标依赖硬件。基线机定义为：NVMe SSD（顺序读 ≥ 2 GB/s）、16 核 CPU、32 GB 内存、支持 HEVC 10-bit 硬解的独显或核显、Windows 11。低配机按第 12 章降级矩阵放宽，但交互层（拖拽、缩放、路由）目标不变。

---

## 1. 结论先行

1. **桌面壳选 Electron，不选 Tauri。** 理由不是体积，而是两件硬需求：① 1:1 复刻B站 Web 版 UI，需要与设计稿完全一致的 Chromium 渲染；② 视频帧要作为纹理合成进网页层，才能让弹幕式互动栏、评论抽屉、缩放、小窗全部盖在画面上。Tauri 的 WebView2 在「原生纹理 → DOM 合成」这条链上没有成熟方案，Electron 有 `sharedTexture` 通道。代价是安装包 150~250 MB、空载内存 200~300 MB，对媒体播放器可接受。
2. **播放内核用 libmpv，不走 `<video>`。** `<video>` 对 MKV/HEVC/TrueHD/HDR/蓝光基本无解；libmpv 是 mpv 的库形态，硬解、HDR 直通、音频直通、精确 seek、字幕全部现成。渲染用 **libmpv render API + D3D11 共享纹理**，而不是把 mpv 塞成子窗口；官方明确推荐 render API，窗口嵌入在 GUI 工具链下问题多。
3. **元数据与搜索用 SQLite + FTS5 trigram，一源一库。** 100 万行对 SQLite 是小数据；trigram 让「任意子串」走索引，而不是 `LIKE '%x%'` 全表扫。分库是「不串库」的物理保证，不是靠 SQL 写得好。
4. **重活全部离开 UI 线程。** 扫描、ffprobe、缩略图、FTS 写入放在独立 Rust sidecar；mpv 放在独立 utility process；渲染进程只做布局与绘制。任何同步文件 IO、任何 `COUNT(*)`、任何一次性 1 万条 IPC 都是禁止项。
5. **列表一律虚拟化。** 只渲染视口内 + 少量 overscan 的卡片，DOM 常驻节点控制在 300 以内。100 万条数据与 1 万条数据在滚动性能上没有区别。
6. **seek 是两段式。** 拖拽时只更新 UI 与缩略图预览，不发 seek；松手先跳关键帧（快），再发精确 seek（准）。关键帧表在入库时用 ffprobe 读 packet flags 建立，不解码。
7. **大文件播放不靠内存。** 60 GB 文件只做流式读 + 有限 demuxer 缓存（1~2 GB），绝不整文件加载；缓存大小按「4K 高码率 2 分钟」估算。

---

## 2. 需求到技术的映射

| PRD 能力 | 技术落点 | 关键风险 |
|---|---|---|
| 首页/推荐/关注/作者页瀑布流 | 虚拟滚动网格 + 预计算布局 + 封面懒加载 | 布局抖动、图片解码卡顿 |
| 搜索（综合/视频/图集/作者/合集） | SQLite FTS5 trigram + 前缀 B-tree + 分源 fan-out | 1~2 字符查询退化 |
| 视频播放/进度记忆/倍速/连播 | libmpv + 共享纹理 + 播放状态表 | 纹理同步、音画不同步 |
| 图集/合集浏览 | 统一 work 模型 + 有序子项表 | 图集与视频混排 |
| 本地评论/补点赞/补评论 | 本地表 + xlsx 导入任务 | 大批量导入阻塞 |
| 小窗播放 | 独立置顶窗口 + 同一 mpv 实例转移 | 双窗口争用 GPU |
| 设置/数据源/安装目录 | 全局 `app.db` + 源注册表 + NSIS 安装器 | 路径迁移、权限 |
| 采集器升级预留 | `ingest` 协议 + `source` 抽象 + 事件总线 | 采集器直接写库导致 schema 耦合 |
| B站登录 / 个人数据（预留） | `AccountProvider` + `profile.db` + 主进程会话保管 | 平台接口变化、账号风控、合规 |

---

## 3. 总体架构

### 3.1 进程模型

```
┌─────────────────────────────────────────────────────────────┐
│ Electron Main Process (Node)                                │
│  - 窗口/小窗/托盘/全局快捷键/安装与更新                       │
│  - 源注册、路径校验、权限、单实例锁                           │
│  - 账号服务（预留）：扫码登录、会话保管、同步调度             │
│  - IPC 路由（只转发，不做重计算）                             │
└───────┬───────────────────────────┬─────────────────────────┘
        │ MessagePort / named pipe  │ shared texture handle
        ▼                           ▼
┌───────────────────────┐   ┌─────────────────────────────────┐
│ Renderer (Chromium)   │   │ Media Host (utility process)    │
│  - React + 虚拟列表    │   │  - libmpv 实例                  │
│  - 路由/主题/缩放      │   │  - render API (ANGLE/D3D11)     │
│  - 只读缓存与展示      │   │  - 共享 NT handle → renderer    │
└───────────┬───────────┘   └─────────────────────────────────┘
            │ 查询/命令（批量、分页）
            ▼
┌─────────────────────────────────────────────────────────────┐
│ Indexer Sidecar (Rust, 独立进程)                             │
│  - NTFS 枚举 / USN 监听 / 文件去重                           │
│  - ffprobe 队列 / 关键帧索引 / 缩略图与雪碧图                 │
│  - SQLite（rusqlite + FTS5），一源一库；账号数据独立 profile.db│
│  - 搜索执行计划与慢查询日志                                   │
└─────────────────────────────────────────────────────────────┘
```

为什么这么拆：

- **崩溃隔离**：一个坏文件让 mpv 崩，只死 media host，UI 不白屏；扫描器 panic 不影响播放。
- **调度隔离**：Rust 扫描是 CPU/IO 密集，Node 事件循环和 Chromium 合成器不被拖慢。
- **权限隔离**：只有 main 与 indexer 碰文件系统；renderer 永远拿不到任意路径写权限（Tauri 的 capability 思路，Electron 用自定义 IPC 白名单实现）。
- **可替换**：采集器以后只对接 indexer 的 `ingest` 接口，不直接写 DB。

### 3.2 线程/队列模型（Indexer）

| 线程/任务 | 数量 | 职责 | 优先级 |
|---|---|---|---|
| scan-worker | 4~8 | `FindFirstFileExW` 目录枚举、stat | 中 |
| usn-reader | 1 | 读 USN Journal，增量变更 | 高 |
| probe-worker | 2~4 | ffprobe 元数据（L1） | 低 |
| keyframe-worker | 1~2 | ffprobe packet flags / 雪碧图（L2） | 最低 |
| db-writer | 1 | 单写者，批量事务（500~2000 行/事务） | 高 |
| query-pool | 4 | 只读连接，WAL 下并发读 | 高 |

规则：**任何时刻只有一个写连接**；写事务使用 `BEGIN IMMEDIATE`，避免升级锁；读连接 `query_only=ON`。

---

## 4. 技术选型与可借鉴项目

### 4.1 选型对比

| 方案 | UI 一致性 | 视频合成能力 | 安装包/内存 | 生态 | 结论 |
|---|---|---|---|---|---|
| Electron + libmpv 共享纹理 | 极高（自带 Chromium） | 强（纹理进 DOM） | 大 / 中 | 极成熟 | **采用** |
| Tauri 2 + WebView2 + libmpv | 中（Edge 版本差异） | 弱~中（纹理合成缺成熟路径） | 小 / 低 | 成长中 | 备选，不做首版 |
| Qt/QML + QtWebEngine + libmpv | 高 | 强（分层窗口） | 中 / 中 | 成熟但前端弱 | 备选 |
| 纯 Web + `<video>` | 高 | 弱（格式/字幕/HDR 受限） | 小 | 成熟 | 否决 |

> 体积/内存数据参考公开评测：Tauri 空载约 40~80 MB、Electron 约 150~400 MB；但同一评测也指出「小应用的差距远小于宣传，复杂应用由自身代码决定」。对一个要解码 4K 的播放器，200 MB 空载不是瓶颈，**渲染一致性和纹理合成能力才是**。

### 4.2 借鉴清单（按借鉴点，不按名气）

| 项目 | 借鉴什么 | bilidown 怎么落地 |
|---|---|---|
| **Everything (voidtools)** | 直接读 NTFS MFT 建轻量索引；USN Change Journal 做增量；搜索编译成字节码执行 | 首扫用 `FindFirstFileExW` 并行枚举（不直接解析 MFT，避免驱动风险）；增量用 USN；查询用 SQLite 预编译语句 |
| **mpv / mpv.net** | libmpv 作为可嵌入内核；属性/命令/事件三件套；`--hr-seek` 的精确 seek 成本模型 | Media Host 封装 libmpv，统一 `command/property/event` |
| **mpvQt / Jellyfin Desktop / Plex Media Player** | Qt 前端 + libmpv 渲染层叠加；媒体中心的信息架构 | 证明「Web UI + 原生播放层」可行；bilidown 把 Qt 换成 Electron |
| **electron-libmpv** | libmpv render context + 零拷贝 GPU 共享纹理进 Electron；软件渲染回退 | 直接按此路线做 `idy-mpv` 原生插件；Windows 用 ANGLE/D3D11 共享 NT handle |
| **SQLite FTS5** | trigram 分词支持任意子串；可加速 `LIKE '%x%'`/`GLOB` | 标题/作者/标签/文件名建 trigram 索引；<3 字符走前缀索引 |
| **TanStack Virtual** | 只渲染可视区，10 万项冷挂载毫秒级 | 首页/作者页/搜索页统一虚拟网格 |
| **FastFind.Windows** | USN 记录吞吐 13.6~17.7 万条/秒；100 万条最坏查询 170~320 ms | 作为 USN 解析与「全表最坏情况」的参照，倒逼我们不走全表 |
| **VS Code** | Electron 多进程职责划分、状态持久化、崩溃恢复 | main/renderer/utility 分层与 IPC 白名单 |

### 4.3 明确不采用

- **DuckDB**：列存适合分析，不适合按行更新播放进度、评论、点赞。
- **Tantivy/Meilisearch**：全文能力强，但引入第二套索引与一致性同步；100 万级 FTS5 足够。
- **LMDB**：快，但没有 SQL、没有 FTS5、范围查询与聚合要自己写。
- **直接解析 MFT**：需要管理员权限、跨卷复杂、驱动/杀软冲突风险高，收益不如 USN + 枚举。

---

## 5. 数据层设计

### 5.1 物理布局

```
%LOCALAPPDATA%\bilidown\
├─ app.db                      # 全局：设置、源注册、账号索引、窗口状态（小，MB 级）
├─ libraries\
│  └─ <source-uuid>\
│     ├─ library.db            # 该源的全部作者/作品/合集/评论/进度
│     ├─ library.db-wal
│     └─ library.db-shm
├─ profiles\
│  └─ <account-uuid>\
│     └─ profile.db            # 该B站账号的点赞/收藏/关注/同步游标（与源库解耦）
├─ cache\
│  ├─ thumbs\<h2>\<hash>.webp  # 封面/缩略图，两级散列目录
│  ├─ sprites\<uuid>\<work>.jpg + .vtt
│  ├─ remote\<h2>\<hash>.webp  # 云端作品封面（未下载到本地的条目）
│  └─ tmp\
└─ logs\
```

账号令牌不落盘明文：写入 **Windows Credential Manager**（`bilidown/douyin/<account-uuid>`），DB 里只存 `secret_ref`。凭据管理器不可用时，退化为 DPAPI 加密的 `secrets\<account-uuid>.bin`，密钥绑定当前 Windows 用户。

安装目录与数据目录分离：

- 程序：用户安装时自选，默认 `C:\Program Files\bilidown`。
- 数据：默认 `%LOCALAPPDATA%\bilidown`，设置页可迁移；迁移是「复制 → 校验 → 切换指针 → 保留旧目录 7 天」，不做原地移动。
- **素材目录零写入**：所有缓存、缩略图、日志、DB 都在数据目录。启动时对源做只读探测，若发现源内出现 bilidown 生成物，告警并停止写入。

### 5.2 一源一库：不串库的物理保证

`app.db` 只存源清单与账号索引，不存任何作品级数据：

```sql
CREATE TABLE source (
  id            TEXT PRIMARY KEY,      -- UUID v4，创建时生成，永不复用
  root          TEXT NOT NULL,         -- 绝对路径，统一小写盘符 + 反斜杠
  root_identity TEXT NOT NULL,         -- 卷序列号 + 文件 ID，防止盘符漂移
  label         TEXT,
  kind          TEXT NOT NULL,         -- local_ntfs | removable | network
  schema_ver    INTEGER NOT NULL,
  last_usn      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL,         -- online | offline | scanning | error
  created_at    INTEGER NOT NULL
);

-- 账号索引：只放身份与状态，令牌在 Credential Manager
CREATE TABLE account (
  id             TEXT PRIMARY KEY,   -- UUID v4，profile.db 目录名
  platform       TEXT NOT NULL,      -- douyin（预留 bilibili/kuaishou）
  platform_uid   TEXT,               -- 平台用户 ID，登录后回填
  nickname       TEXT,
  avatar_url     TEXT,
  secret_ref     TEXT,               -- 凭据管理器键名，不存明文
  scopes         TEXT,               -- JSON：profile,like,fav,follow（读）；like,comment（写）
  status         TEXT NOT NULL,      -- logged_out | logging_in | online | expired | error
  is_default     INTEGER NOT NULL DEFAULT 0,
  last_sync_at   INTEGER,
  created_at     INTEGER NOT NULL,
  UNIQUE(platform, platform_uid)
);
```

账号与源是**两个正交维度**：源回答「文件在哪」，账号回答「这些点赞/收藏属于谁」。一个账号可以跨多个源匹配作品，一个源也可以被多个账号查看；但 profile.db 永远按账号隔离，绝不把 A 的点赞写进 B。

规则：

1. DB 文件名为 `<uuid>.db`，**不按作者/年份命名**，避免改名即换库。
2. 每个 DB 头部写 `PRAGMA application_id = 0x49445931`（"bilidown1"）+ `user_version`；打开时校验，不匹配直接拒绝，不尝试「修复」。
3. DB 内 `meta` 表存 `source_uuid` 与 `root`；打开时与 `app.db` 比对。路径不一致（盘符变化）先走「重新定位」，确认卷序列号一致后才更新，不静默接受。
4. 所有业务表都带 `source_id` 列（冗余但必要），所有仓储方法强制传入 `source_id`，SQL 层再加 `WHERE source_id = ?` 双保险。
5. **禁止 `ATTACH` 跨源做 JOIN**。跨源搜索是「分别查、内存归并」。
6. 迁移工具是唯一允许 `ATTACH` 的地方，且只做逐库串行迁移，不跨库事务（WAL 下跨 ATTACH 事务不保证整体原子）。

### 5.3 分区上限与扩展

单源单库在 500 万 work 内不需要分片。超过 500 万时按 **作者哈希分 4 桶**：`library-<uuid>-p0..p3.db`，同一作者及其作品、合集、评论落在同一桶，保证作者页不跨库。搜索变 4 路 fan-out，归并 top-N。分片开关写在 `app.db.source.shard_count`，默认 1。

### 5.4 Schema（v3，与 PRD 对齐）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store   = MEMORY;
PRAGMA cache_size   = -65536;      -- 64 MB/连接
PRAGMA mmap_size    = 4294967296;  -- 4 GB，按机器内存调整
PRAGMA wal_autocheckpoint = 1000;

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
); -- source_uuid, root, schema_ver, created_at, last_full_scan

CREATE TABLE author (
  id          TEXT PRIMARY KEY,     -- 源内稳定 ID：sha1(source_uuid + 相对路径)
  source_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  dir_rel     TEXT NOT NULL,
  avatar      TEXT,
  bio         TEXT,
  work_count  INTEGER NOT NULL DEFAULT 0,
  like_count  INTEGER NOT NULL DEFAULT 0,
  last_at     INTEGER
);
CREATE UNIQUE INDEX ux_author_dir ON author(source_id, dir_rel);
CREATE INDEX ix_author_name ON author(source_id, name);

CREATE TABLE work (
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL,
  author_id    TEXT NOT NULL REFERENCES author(id),
  douyin_id    TEXT,               -- 原始B站 ID，可重复，仅展示/去重参考
  kind         TEXT NOT NULL,      -- video | image | album | mix
  title        TEXT NOT NULL,
  description  TEXT,
  tags         TEXT,               -- JSON array，用于展示与搜索
  rel_path     TEXT NOT NULL,      -- 相对 source.root
  abs_path     TEXT NOT NULL,      -- 运行期缓存，源迁移后重建
  size         INTEGER NOT NULL,
  mtime        INTEGER NOT NULL,
  content_hash TEXT,               -- xxh3-128，惰性计算
  duration_ms  INTEGER,
  width        INTEGER,
  height       INTEGER,
  codec        TEXT,
  bitrate      INTEGER,
  fps          REAL,
  orientation  TEXT,               -- portrait | landscape | square
  cover        TEXT,               -- 缓存相对路径
  hot_score    REAL NOT NULL DEFAULT 0,
  status       TEXT NOT NULL,      -- ok | missing | corrupt | pending
  created_at   INTEGER
);
CREATE UNIQUE INDEX ux_work_path ON work(source_id, rel_path);
CREATE INDEX ix_work_author_time ON work(source_id, author_id, created_at DESC);
CREATE INDEX ix_work_douyin ON work(source_id, douyin_id);
CREATE INDEX ix_work_hash ON work(source_id, content_hash);
CREATE INDEX ix_work_hot ON work(source_id, hot_score DESC, id);

CREATE TABLE mix (            -- 合集
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, author_id TEXT,
  title TEXT NOT NULL, cover TEXT, item_count INTEGER DEFAULT 0,
  description TEXT, created_at INTEGER
);
CREATE TABLE mix_item (
  mix_id TEXT NOT NULL REFERENCES mix(id),
  work_id TEXT NOT NULL REFERENCES work(id),
  ord INTEGER NOT NULL,
  PRIMARY KEY (mix_id, ord)
);

CREATE TABLE album (          -- 图集
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, author_id TEXT,
  title TEXT NOT NULL, cover TEXT, item_count INTEGER DEFAULT 0,
  created_at INTEGER
);
CREATE TABLE album_item (
  album_id TEXT NOT NULL REFERENCES album(id),
  idx INTEGER NOT NULL,
  work_id TEXT NOT NULL REFERENCES work(id),
  PRIMARY KEY (album_id, idx)
);

CREATE TABLE keyframe (       -- L2，按需建立
  work_id TEXT NOT NULL REFERENCES work(id),
  t_ms INTEGER NOT NULL,
  byte_pos INTEGER,
  is_key INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (work_id, t_ms)
);

CREATE TABLE thumb (
  work_id TEXT NOT NULL REFERENCES work(id),
  kind TEXT NOT NULL,          -- cover | sprite | seek
  ts_ms INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL,
  w INTEGER, h INTEGER,
  PRIMARY KEY (work_id, kind, ts_ms)
);

CREATE TABLE comment (        -- 本地评论，PRD 保留
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, work_id TEXT NOT NULL,
  user_name TEXT, text TEXT NOT NULL, like_count INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'local'
);
CREATE INDEX ix_comment_work ON comment(source_id, work_id, created_at);

CREATE TABLE like_state (
  work_id TEXT PRIMARY KEY REFERENCES work(id),
  liked INTEGER NOT NULL DEFAULT 0, updated_at INTEGER
);
CREATE TABLE fav (
  work_id TEXT PRIMARY KEY REFERENCES work(id), created_at INTEGER
);
CREATE TABLE watch (
  work_id TEXT PRIMARY KEY REFERENCES work(id),
  pos_ms INTEGER NOT NULL, dur_ms INTEGER, finished INTEGER DEFAULT 0,
  updated_at INTEGER
);
```

FTS5 外部内容表（trigram）：

```sql
CREATE VIRTUAL TABLE work_fts USING fts5(
  title, author_name, tags, description, filename,
  content='work_index_src', content_rowid='rid',
  tokenize='trigram'
);
```

`work_index_src` 是一张窄表（`rid INTEGER PRIMARY KEY, work_id TEXT, title, author_name, tags, description, filename`），由写入器在同一事务里维护；FTS 只存索引，原文不重复存。删除/更新走 `INSERT INTO work_fts(work_fts, rowid, ...) VALUES('delete', ...)` 的官方模式，不用触发器堆叠。

> 为什么用 trigram：它把「任意连续三字符」当 token，能匹配词中间、中文子串；同时可让 `LIKE '%关键词%'` 走索引。限制也要认：少于 3 个字符不匹配；纯通配符会退化为全表扫描。见第 7 章对策。

### 5.5 ID 与去重

- `author.id = sha1(source_uuid + '\0' + dir_rel)`，目录改名 = 新作者，旧数据按缺失清理。
- `work.id = sha1(source_uuid + '\0' + rel_path)`。**不用B站 ID 做主键**：同一 ID 可能重复（实测 66 组），跨源更会撞。
- `douyin_id` 只做展示与原站跳转。去重是「同源内 content_hash 相同」的弱去重：列表标灰、可手动隐藏，不自动删文件。
- 任何跨源比较都必须带 `source_id`，UI 上跨源结果卡片显示源标签。

### 5.6 迁移、校验、备份

- `schema_migrations` 表记录版本；升级逐库串行，单库单事务，失败回滚并标记 `status=error`，不影响其他源。
- 启动时异步 `PRAGMA quick_check`（限速，低优先级）；发现损坏 → 从最近备份恢复，没有备份则重建该源（只重建索引，不动素材）。
- 每日首次启动做一次 `wal_checkpoint(TRUNCATE)`；备份用 SQLite Online Backup API，不用文件复制（WAL 下直接 copy 会拿到半状态）。
- 数据目录迁移前强制 checkpoint + 备份。

### 5.7 容量估算（100 TB / 100 万视频）

| 项 | 估算 | 说明 |
|---|---|---|
| work 行 | ~350 B/行 → 350 MB | 含标题、路径、标签 |
| FTS5 trigram | 原文的 2~4 倍 → 1~3 GB | 中文短标题偏小，长描述偏大 |
| keyframe（仅 L2 覆盖 10 万文件） | ~500 MB | 每文件 ~300 个关键帧 |
| thumb 元数据 | ~80 MB | 1 万~100 万条按实际生成 |
| 缩略图缓存 | 20 KB/张 × 100 万 = 20 GB | 设 10 GB 上限 + LRU |
| 单库建议上限 | 500 万 work / 8 GB | 超过则分片 |

结论：元数据与索引占用的磁盘不到素材的 0.1%，但**必须放在 NVMe**，不要放素材盘（避免随机读与视频读抢 IO）。

### 5.8 账号与个人数据（预留，V1 默认关闭）

目标：首版不要求登录，但数据层与 UI 从第一天就按「可多账号、可同步、可退出、可换号」设计，后续接B站登录时**不改表、不迁移、不返工**。

#### 5.8.1 三层模型

| 层 | 位置 | 内容 | 真相归属 |
|---|---|---|---|
| 身份层 | `app.db.account` | 账号 ID、昵称、头像、状态、scopes | 本地，平台回填 |
| 个人数据层 | `profiles/<uuid>/profile.db` | 点赞、收藏、关注、同步游标、操作队列 | 本地缓存，平台为源 |
| 关联层 | `profile.db.social_link` | `bvid` ↔ 本地 `work_id` | 派生缓存，可重建 |

关键原则：**账号数据永远不写进 `library.db`**。源库回答「我有哪些文件」，账号库回答「我喜欢过什么」。两边只通过 `bvid` 做运行时/缓存映射，避免「换号后收藏串了」和「删源把账号数据带走了」。

#### 5.8.2 profile.db Schema

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- account_uuid, platform, schema_ver, last_full_sync

CREATE TABLE social_item (
  id            TEXT PRIMARY KEY,   -- sha1(account_uuid + kind + bvid)
  account_uuid  TEXT NOT NULL,
  kind          TEXT NOT NULL,      -- like | fav | follow | collection
  bvid      TEXT,               -- 作品 ID（follow 时为空）
  sec_uid       TEXT,               -- 作者 ID（follow 用）
  title         TEXT,
  author_name   TEXT,
  cover_url     TEXT,
  duration_ms   INTEGER,
  item_url      TEXT,               -- 平台分享链接，仅展示
  collected_at  INTEGER,            -- 平台侧收藏/点赞时间
  remote_state  TEXT,               -- online | gone | private
  raw_hash      TEXT,               -- 原始响应摘要，用于变更检测，不存原始 JSON
  synced_at     INTEGER NOT NULL
);
CREATE INDEX ix_social_kind_time ON social_item(account_uuid, kind, collected_at DESC);
CREATE INDEX ix_social_bvid ON social_item(account_uuid, bvid);

CREATE TABLE social_link (           -- 映射缓存，不是真相
  account_uuid TEXT NOT NULL,
  source_uuid  TEXT NOT NULL,
  bvid     TEXT NOT NULL,
  work_id      TEXT NOT NULL,
  linked_at    INTEGER NOT NULL,
  PRIMARY KEY (account_uuid, source_uuid, bvid)
);
CREATE INDEX ix_link_work ON social_link(source_uuid, work_id);

CREATE TABLE sync_state (
  kind         TEXT PRIMARY KEY,     -- like | fav | follow
  cursor       TEXT,                 -- 平台分页游标/时间戳
  last_full_at INTEGER,
  last_delta_at INTEGER,
  status       TEXT NOT NULL,        -- idle | syncing | error | blocked
  error_code   TEXT,
  updated_at   INTEGER
);

CREATE TABLE action_outbox (         -- 补点赞/补评论：先入队，再串行执行
  id          TEXT PRIMARY KEY,
  account_uuid TEXT NOT NULL,
  kind        TEXT NOT NULL,         -- like | unlike | comment
  target_id   TEXT NOT NULL,         -- bvid
  payload     TEXT,                  -- 评论内容等
  state       TEXT NOT NULL,         -- pending | running | done | failed | canceled
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER
);
```

容量：一个账号 1 万点赞 + 1 万收藏 + 1 万关注 ≈ 3 万行、约 30 MB；100 万级社媒条目也只需 1~2 GB，代价可忽略。

#### 5.8.3 与本地作品的匹配

1. 只按 `douyin_id` 匹配：`social_item.bvid` ↔ `work.douyin_id`，且限定在同一 `source_uuid`。
2. 匹配结果写 `social_link` 缓存，避免每次打开「我的」都扫全库。
3. 一个云端条目可能匹配多个源/多个重复文件：`social_link` 允许多行，UI 选「路径最短且未标记 missing」的一条作为主入口。
4. 本地有、云端无：正常显示，标「仅本地」。
5. 云端有、本地无：显示封面 + 「未下载」，点击可打开平台链接（不自动下载，下载是采集器的事）。
6. 源被移除/重定位：只删该 `source_uuid` 的 `social_link`，`social_item` 保留，重新匹配即可。

#### 5.8.4 生命周期

| 事件 | 行为 |
|---|---|
| 登录成功 | 创建 `profiles/<uuid>/profile.db`；拉一次全量（分页、限速）；写 `account.status=online` |
| 增量同步 | 启动/每 30 分钟/手动刷新；按 `sync_state.cursor` 拉新增；失败指数退避 |
| 令牌过期 | `status=expired`，UI 提示重新扫码；不清空已同步数据 |
| 退出登录 | 删除令牌；`status=logged_out`；询问「保留离线数据 / 一并删除」，默认保留只读副本 |
| 切换账号 | 关闭当前 profile.db 连接 → 打开目标库；UI 全局 `account_uuid` 上下文切换；不合并数据 |
| 删除账号 | 删 profile.db + 凭据 + remote 封面缓存；不影响 library.db |
| 换电脑 | 账号数据不随安装包迁移；重新登录后重拉；本地库可单独迁移 |

#### 5.8.5 写操作（补点赞/补评论）

- 默认**只读**。写能力必须用户在设置里显式开启「允许代操作」，并按账号记录 scope。
- 所有写操作先写 `action_outbox`，由单 worker 串行执行；UI 只乐观更新，不直接发网络请求。
- 限速：点赞 ≥ 3 s/次、评论 ≥ 30 s/次、单日上限可配；连续失败 3 次熔断，转人工确认。
- 幂等：`kind + target_id + 当日` 去重；已点赞不重复点；评论内容做本地草稿保存。
- 审计：每次写操作留 `action_log`（谁、何时、目标、结果），可在设置页导出。

#### 5.8.6 Provider 接口（为采集器/平台变化预留）

```
AccountProvider
  ├─ beginLogin() -> {qrUrl, state}        // 扫码，不在应用内收密码
  ├─ pollLogin(state) -> Session          // 返回 cookie/token，仅交给 vault
  ├─ fetchProfile() -> Profile
  ├─ fetchLikes(cursor) -> Page<SocialItem>
  ├─ fetchFavorites(cursor) -> Page<SocialItem>
  ├─ fetchFollowing(cursor) -> Page<SocialItem>
  ├─ like(bvid) / unlike(bvid)
  └─ comment(bvid, text)
```

- 适配器版本化（`provider.v1`），平台接口变了只换适配器，不动 DB 与 UI。
- 所有返回统一成 `SocialItem`，禁止把平台原始 JSON 塞进业务表。
- 没有官方开放平台权限时，走「官方网页扫码 + 会话复用」；这是**非官方接口**，必须在设置页明确风险提示，并提供「仅本地模式」。

---

## 6. 索引流水线

### 6.1 三级索引，按成本分层

| 层 | 内容 | 触发 | 成本 | 搜索可见 |
|---|---|---|---|---|
| L0 | 路径、文件名、大小、mtime、作者目录 | 首扫 + USN | 1M 文件约 1~3 分钟（NVMe，8 线程） | 立即可搜 |
| L1 | 时长、分辨率、编码、码率、封面 | 后台低优先级队列，最近/常播优先 | 单文件 50~200 ms | 有元数据后可见完整卡片 |
| L2 | 关键帧表、雪碧图、seek 预览 | 首次播放 / 大文件后台 | 单文件 0.5~5 s（读容器索引，不解码） | 仅影响 seek 体验 |

**禁止**在首扫阶段对 100 万文件逐个 ffprobe：按 100 ms/个算是 27 小时，用户会以为卡死。L0 先让库「能用」，L1/L2 在后台补。

### 6.2 首扫

- 用 `FindFirstFileExW` + `FIND_FIRST_EX_LARGE_FETCH`，每目录一次拿一批，减少 syscall。
- 8 个 worker 按顶层作者目录分片，避免同一目录锁竞争；队列深度有界（背压）。
- 只认扩展名白名单：`mp4/mkv/mov/avi/webm/flv/ts/m2ts/m4v`、`jpg/jpeg/png/webp/avif/heic`、`txt/json`（图集/合集描述）。
- 文件夹结构即语义：`作者/年/季度/文件`；解析失败不丢文件，落到 `author=未知`。
- 写入批量 1000 行/事务，`BEGIN IMMEDIATE`；每批更新 `scan_session.done`，崩溃可续。
- 扫描时对源目录设置 IO 优先级为后台（Windows `SetPriorityClass` + `FILE_FLAG_SEQUENTIAL_SCAN`），避免拖慢用户正在看的视频。

### 6.3 增量：USN Journal 为主，目录通知为辅

- NTFS 上用 `FSCTL_READ_USN_JOURNAL` 从 `last_usn` 读到当前，处理 `FILE_CREATE/FILE_DELETE/RENAME/DATA_OVERWRITE`；USN 是卷级持久日志，**应用没运行时也不丢**，比 `ReadDirectoryChangesW` 可靠。
- 非 NTFS（exFAT/U 盘/SMB）退化为 `ReadDirectoryChangesW` + 定时轻量重扫（默认 30 分钟，可关）。
- 重命名在 USN 里是「旧删 + 新创」两条，按 `FileReferenceNumber` 配对，避免作者页闪空。
- 事件合并窗口 2 s：连续拷贝 1000 个文件只触发一次批量 UI 刷新。
- 网络源不做实时监听，只做「手动刷新 + 打开时校验 mtime」。

### 6.4 任务队列与优先级

```
priority 0: 当前视口封面（用户马上要看）
priority 1: 当前作者页 L1 元数据
priority 2: 播放前的 L2 关键帧
priority 3: 后台补全（最近 30 天、常播作者）
priority 4: 全库 L1 补全（空闲/充电/息屏）
```

- 队列持久化在 DB（`task` 表），重启续跑。
- 限流：probe 并发 ≤ 4，ffmpeg 子进程 ≤ 2，CPU 占用上限 30%，磁盘读 ≤ 200 MB/s。
- 用户正在播放时，L1/L2 自动降到 1 并发；播放结束 30 s 后恢复。

### 6.5 文件指纹与重复

- `content_hash` 惰性计算：只在「同大小 + 同 mtime 秒」候选组内算 xxh3-128，避免全库哈希。
- 66 组重复 ID 在 UI 上显示「重复」角标，默认保留路径更短的一条参与推荐，另一条仍可访问。

---

## 7. 搜索设计（百万级）

### 7.1 查询路径

| 输入长度 | 策略 | 索引 |
|---|---|---|
| 1 字符 | 作者名/标题前缀 + 热门补充，限制 200 条 | `ix_author_name`、`ix_work_title_prefix` |
| 2 字符 | 前缀匹配（中文 2 字很常见）+ 结果上限 | 前缀 B-tree |
| ≥3 字符 | FTS5 trigram `MATCH`，按 bm25 + 热度排序 | `work_fts` |
| 含空格/多词 | 拆词 AND，最后一名词做前缀扩展 | FTS + 前缀 |
| 纯符号/通配 | 拒绝执行 FTS，走转义后的 `LIKE` 但强制 `LIMIT` 与超时 | 无 |

关键点：**中文 1~2 字查询不能进 trigram**，否则 0 结果；必须有前缀索引兜底。这是 FTS5 trigram 的已知边界。

### 7.2 排序

```sql
SELECT w.id, w.title, w.cover,
       bm25(work_fts, 8.0, 4.0, 2.0, 1.0, 3.0) AS rank
FROM work_fts
JOIN work_index_src s ON s.rid = work_fts.rowid
JOIN work w ON w.id = s.work_id
WHERE work_fts MATCH ?1
  AND w.source_id = ?2
  AND w.status = 'ok'
ORDER BY rank ASC, w.hot_score DESC
LIMIT 50;
```

- 字段权重：标题 8、作者 4、文件名 3、标签 2、描述 1。
- `hot_score` 离线计算：播放次数、收藏、近 30 天权重、作者作品数；每小时批量更新，不在查询时算。
- 不做 `COUNT(*)` 总数：首屏只给「是否还有下一页」，滚动到底再取；确需总数时用预计算近似值（`meta` 里的 `work_count_est`）。

### 7.3 分页

- 用 keyset（`rank, id` 或 `hot_score, id`），不用 `OFFSET`。`OFFSET 100000` 会扫 10 万行，是典型卡顿源。
- 每页 50，滚动预取下一页；快速滚动时取消过期请求（AbortController + 请求代际号）。

### 7.4 跨源 fan-out

```
query("关键词")
  ├─ source A: 本地 FTS，取 top 50，计时
  ├─ source B: 本地 FTS，取 top 50
  └─ merge: 按 rank 归一化 + 源权重，取 top 50
```

- 并行度 = 源数（一般 ≤ 5），单源超时 80 ms 先返回部分结果，标「部分结果」。
- 不上全局大索引：那会制造第二套真相，正是「串库」的温床。

### 7.5 性能预算与最坏情况

| 场景 | 目标 | 手段 |
|---|---|---|
| 3 字常见词，1M 行 | p50 ≤ 15 ms，p95 ≤ 60 ms | trigram 倒排 + top-N 堆 |
| 生僻词无结果 | ≤ 100 ms | 限制扫描、超时中断 |
| 作者名精确 | ≤ 5 ms | B-tree |
| 首次冷查询（索引未进页缓存） | ≤ 250 ms | `mmap` + 预热常用词 |

> 参照：第三方 100 万条文件名索引的最坏全表查询约 170~320 ms；bilidown 要求 60 ms，靠的是「不全表扫」，不是更快的 CPU。

### 7.6 慢查询治理

- 所有查询走统一 `query()` 包装，记录 `sql_digest + elapsed + rows`；> 50 ms 写 `slow_query.log`。
- CI 里对固定查询集跑 `EXPLAIN QUERY PLAN`，出现 `SCAN work` 直接失败。
- 禁止在 renderer 里拼 SQL；SQL 只在 indexer 的仓储层。

---

## 8. 播放内核

### 8.1 为什么是 libmpv

| 能力 | `<video>`/Chromium | libmpv |
|---|---|---|
| MKV/HEVC/AV1 | 取决于系统/专利 | 内置 FFmpeg，全支持 |
| 10-bit / HDR | 有限 | `gpu-next` + D3D11，HDR 直通 |
| TrueHD/DTS-HD 直通 | 不支持 | `audio-spdif` |
| 精确 seek | 受缓冲与关键帧限制 | `hr-seek` + 自建关键帧表 |
| 蓝光 BDMV | 不支持 | libbluray |
| 字幕/音轨切换 | 弱 | 完整 |

### 8.2 集成方式：render API 共享纹理

```
libmpv (media host)
  └─ mpv_render_context_create(MPV_RENDER_API_TYPE_OPENGL, ANGLE/D3D11)
       └─ 每帧回调 → 渲染到共享 NT handle (RGBA16F)
            └─ Electron sharedTexture → <canvas>/<video> 纹理 → DOM 合成
```

- 官方明确：能用 render API 就不要用 `wid` 窗口嵌入，「窗口嵌入在 GUI 工具链下常出问题」。
- 共享纹理保证视频在 DOM 层内：互动栏、评论抽屉、缩放、圆角、阴影都能正常盖在画面上；这是「1:1 复刻 UI」的前提。
- 软回退：`MPV_RENDER_API_TYPE_SW`，低配/远程桌面时降级为 CPU 帧（帧率降级但不出错）。

**备选方案 B（风险兜底）**：mpv 独立子窗口 + 透明 overlay 窗口。缺点：无法真正 DOM 合成、缩放要同步两窗口、录屏/多屏易错位。只作为 POC 失败时的退路。

### 8.3 mpv 配置基线

```ini
vo=gpu-next
gpu-api=d3d11
gpu-context=d3d11
hwdec=d3d11va
hwdec-codecs=all
vd-lavc-dr=yes
d3d11-output-format=rgb10_a2

cache=yes
demuxer-max-bytes=2GiB
demuxer-max-back-bytes=1GiB
demuxer-readahead-secs=30
cache-pause=yes

hr-seek=no
hr-seek-framedrop=yes

ao=wasapi
audio-channels=auto-safe
audio-spdif=ac3,eac3,dts,dts-hd,truehd

target-colorspace-hint=yes
dither-depth=auto
video-sync=audio
```

说明：

- `hr-seek=no` 是故意的：默认 seek 吸附关键帧，保证「松手即有画面」；精确 seek 由命令显式触发，避免每次拖动都解码一长串 GOP。
- `demuxer-max-bytes=2GiB` 是按 4K 高码率约 2 分钟缓冲估的；低配机按内存动态降到 512 MiB。
- 音频直通只在用户开启「影院模式」时启用；默认解码成立体声，避免无声设备。

### 8.4 两段式 seek

```
pointerdown  → 暂停预览计时，显示雪碧图对应帧（不发 seek）
pointermove  → 只更新 UI；若停留 > 120 ms，发一次 keyframe seek（节流 100 ms）
pointerup    → ① seek <t> absolute          （吸附关键帧，目标 ≤ 300 ms 出帧）
               ② 150 ms 后 seek <t> absolute+exact（精确帧，目标 ≤ 800 ms）
               ③ 若 ② 超时 1.5 s，保留关键帧画面并提示「精确跳转中」
```

- 拖拽期间**绝不**每个 `pointermove` 都发 seek，否则 mpv 队列被灌满，反而更卡。
- 预览优先用预生成雪碧图（每 10 s 一帧，10×10 拼图）；没有雪碧图则用当前帧 + 时间气泡，不阻塞。
- 连续 seek 合并：只保留最后一次目标，前序命令用 `seek` 覆盖。

### 8.5 关键帧索引（L2）

用容器索引而不是解码：

```bash
ffprobe -v error -select_streams v:0 \
  -show_entries packet=pts_time,pos,flags -of csv=p=0 input.mp4
```

- `flags` 含 `K` 即关键帧；`pos` 是字节偏移（可选存）。
- 只读 packet 头，不解码，60 GB 文件通常秒级到十几秒（取决于容器索引位置；MKV cue 在文件头/尾，MP4 moov 可能在尾部）。
- 关键帧表用于：seek 时间轴刻度、雪碧图取帧点、估算「最近关键帧」。
- 文件首次播放时后台建；超过 2 GB 的文件优先建。

### 8.6 缩略图与雪碧图

- 封面：优先同目录 `cover.jpg`/`poster.*`；没有则 ffmpeg 取 10% 处一帧，输出 320×570 WebP（质量 78）。
- 雪碧图：`fps=1/10,scale=160:-2,tile=10x10`，一张 1600×900 JPEG，配 `.vtt` 时间映射；每 100 s 视频约 1 张/1000 s。
- 生成成本：需要顺序读完整个文件，60 GB 约 3~8 分钟；只在「用户播放过 + 空闲」时做，绝不在滚动时同步生成。
- 缓存键 `sha1(rel_path + mtime + size)`，文件变了自动失效。

### 8.7 蓝光 / 大文件 / HDR

- BDMV 目录：`bd://` 由 libmpv 走 libbluray，选主播放列表；ISO 建议系统挂载后按目录播，避免自研 UDF。
- 60 GB Remux：流式读，禁止 `mmap` 整个文件；`cache=yes` 只为回退与反向播放服务。
- HDR：`gpu-next` + `target-colorspace-hint=yes` 把 HDR 元数据交给系统；SDR 屏幕自动 tone-map。验证片源：HLG、PQ、DV（DV 视 mpv 版本，必要时回退 HDR10 基层）。
- 多音轨/字幕：mpv 轨道列表映射到 UI 菜单；字幕默认关闭，外挂字幕按同名 `.srt/.ass` 自动加载。

### 8.8 错误与恢复

| 现象 | 处理 |
|---|---|
| 文件被占用/权限 | 提示 + 重试 3 次（指数退避），不崩溃 |
| 编码不支持 | 尝试软解；仍失败则提示「编码不支持」并给诊断信息 |
| 文件损坏 | 标记 `corrupt`，跳过并继续连播 |
| GPU 设备丢失 | 重建 render context；连续 3 次失败切软渲染 |
| mpv 进程崩溃 | utility process 重启，恢复到上次进度（±2 s） |
| 源离线 | 播放前校验路径；离线则禁用播放并列灰 |

---

## 9. UI 性能设计

### 9.1 虚拟网格

- 首页/推荐/作者页/搜索页统一「行优先瀑布流」：固定列数（按容器宽度 2/3/4/5 列），每行等高。
- 用 TanStack Virtual 或自研 `VirtualGrid`：只挂载视口 + 上下各 2 行；DOM 卡片数 = 列数 × (可见行 + 4)。
- 卡片高度在数据加载前用固定比例占位（封面 3:4 或 9:16），避免图片加载后回流。
- 禁止 CSS `columns`/`masonry`：它们会触发布局重算，且无法与虚拟化配合。

### 9.2 路由切换

- 路由表静态声明；切换只做三件事：卸载旧视口、渲染骨架屏、请求首页数据。
- 首屏数据来自缓存（内存 LRU + IndexedDB 元数据快照），命中即 0 等待；未命中显示骨架，不显示空白。
- 不在路由里做全量统计、不在路由里打开 DB、不在路由里生成缩略图。
- 页面切换动画只做 opacity/transform，200 ms 内结束；大列表容器不加 `filter/backdrop-filter`。

### 9.3 图片

- `srcset` + `sizes`，封面 2 档（320/640）；列表用 320，播放页用 640。
- `loading="lazy"` 对虚拟列表无效（节点本来就不在），改用 `IntersectionObserver` + 预取前后各 1 行。
- `decoding="async"`，大图避免主线程解码；WebP 优先。
- 失败占位用 CSS 渐变，不发二次请求。

### 9.4 缩放

- 根节点 CSS 变量 `--ui-scale`（0.5~2.0），布局用 `rem`/`calc`，一次缩放只触发一次样式计算。
- 缩放期间给 `html` 加 `.resizing`：关闭所有 transition/animation、隐藏非必要阴影与模糊，结束后移除。
- 虚拟列表在 `ResizeObserver` 里重算行高，debounce 1 帧；不在 `scroll` 里读布局。
- 持久化缩放值；`Ctrl +/-` 与设置页滑块共用同一状态。

### 9.5 登录与个人数据的 UI 预留（V1 不启用）

首版所有登录入口可见但为「未登录态」，点击弹「功能预告 / 了解」，不阻断任何本地功能。组件与路由一次到位，后续只换数据源。

| 位置 | 预留内容 | 未登录态 | 登录后态 |
|---|---|---|---|
| 顶栏右侧 | 头像/登录按钮 | 「登录」胶囊按钮 | 头像 + 昵称下拉（切换账号/退出） |
| 我的页 | 账号卡 | 扫码登录卡 + 「登录后同步点赞、收藏、关注」 | 昵称、B站号、同步时间、手动刷新 |
| 我的页 Tab | 作品/点赞/收藏/关注 | 本地点赞/收藏照常；「云端」Tab 显示空态 | 合并展示，角标区分「本地/云端」 |
| 收藏页 | 来源切换 | 本地收藏 | 全部/本地/云端 三段 |
| 关注页 | 作者列表 | 本地作者 | 云端关注 + 本地作者合并，可筛选「未收录」 |
| 视频卡 | 状态角标 | 无 | 「已点赞」「已收藏」「未下载」 |
| 播放页互动栏 | 心/星/评 | 本地点赞/收藏/评论 | 已登录时双写：本地立即生效，云端进 outbox |
| 设置页 | 「账号与安全」分组 | 登录、代理、退出 | 设备管理、同步频率、写权限开关、清空云端缓存 |
| 登录弹窗 | 二维码 + 轮询 | 展示二维码、过期刷新、风险说明 | 成功即关闭并 toast |
| 小窗 | 头像/登录提示 | 不显示 | 可选显示当前账号 |

交互约束：

- 登录弹窗是独立 BrowserWindow（`partition: persist:douyin-<uuid>`），应用主窗口不接触 cookie；二维码图片由主进程取回后以 data URL 给 UI。
- 账号切换是全局上下文切换：先关 profile.db 连接，再换 `account_uuid`，列表重新取数；禁止两个账号数据同时挂在同一个 store。
- 「云端有、本地无」的卡片用远程封面（缓存到 `cache\remote`），点击进详情页只显示元信息 + 「打开B站」，不伪造本地播放。
- 所有同步状态用同一套 `SyncBadge` 组件：同步中/已同步/失败/已过期，避免各页面文案不一致。
- Feature flag：`account.enabled=false` 时入口仍渲染（用于验收布局），点击只展示说明；`true` 时走真实 Provider。

### 9.6 禁止清单（性能红线）

1. 禁止在 renderer 里 `fs.readdir` / `stat` / `ffprobe`。
2. 禁止一次 IPC 传 > 200 条记录或 > 1 MB JSON。
3. 禁止 `SELECT COUNT(*)` 出现在列表接口。
4. 禁止 `LIKE '%x%'` 扫 `work` 主表。
5. 禁止 `OFFSET` 分页。
6. 禁止在滚动/拖拽回调里同步写 DB、同步读文件。
7. 禁止给上千个节点同时加 `box-shadow/filter`。
8. 禁止用 `<video>` 播 MKV/HEVC 作为主路径。

---

## 10. IPC 与并发

### 10.1 协议

- main ↔ indexer：命名管道 + NDJSON，每行一个请求/响应，带 `id` 便于多路复用。
- renderer ↔ main：Electron `invoke`，但只允许白名单方法；大结果走「分页 + 游标」。
- 媒体控制：main ↔ media host 用 `MessagePort`，命令与属性订阅分离；播放进度 4 Hz 上报，不做每帧上报。
- 所有请求带 `timeout`（查询 200 ms、扫描控制 2 s、播放命令 5 s）；超时返回结构化错误，UI 显示可重试。

### 10.2 背压

- 扫描 → DB 写入队列有界（10 万条）；满了扫描暂停，不 OOM。
- 缩略图队列有界（2000 个任务）；满了丢最低优先级，不丢当前视口。
- UI 查询并发 ≤ 2；新查询取消旧查询。

### 10.3 状态一致性

- 播放进度：renderer 先写内存，500 ms 节流落库；崩溃最多丢 0.5 s。
- 本地点赞/收藏：乐观更新 + 失败回滚；`library.db` 是唯一真相。
- 云端点赞/收藏：`profile.db` 只是缓存，平台是真相；写操作进 `action_outbox`，成功后再改缓存，失败保留重试。
- 账号切换：先 `SELECT` 当前账号的 `profile.db` 连接关闭，再切全局上下文；切换期间 UI 显示骨架，禁止旧账号数据残留。
- 评论：插入后返回本地 ID；xlsx 补评论走「导入预览 → 确认 → 批量事务」，失败整批回滚。

### 10.4 账号 IPC 与令牌边界

| 通道 | 方向 | 内容 | 约束 |
|---|---|---|---|
| `account:beginLogin` | renderer → main | `{platform}` | 只返回 `{qrDataUrl, state, expiresAt}`；不返回 cookie |
| `account:pollLogin` | renderer → main | `{state}` | 返回 `{status, nickname, avatar}` 或 `expired` |
| `account:logout` | renderer → main | `{accountId, purge}` | 主进程清凭据、通知 indexer 关库 |
| `account:switch` | renderer → main | `{accountId}` | 全局上下文切换，旧查询取消 |
| `account:sync` | renderer → main | `{accountId, kind}` | 只触发，不等结果；进度走事件 |
| `social:page` | renderer → indexer | `{accountId, kind, cursor, limit}` | 分页 ≤ 50，禁止全量 |
| `social:link` | indexer 内部 | `{accountId, sourceId, bvid}` | 不暴露给 renderer |
| `outbox:enqueue` | renderer → main | `{kind, targetId, payload}` | 只允许已登录 + 已开写权限 |

安全规则：

1. **令牌只在 main/vault**。renderer、日志、崩溃转储、IPC 回包都不得出现 cookie/token；日志脱敏字段名 `cookie|token|authorization|sessionid`。
2. 登录窗口使用独立 session partition，退出即 `clearStorageData`；不复用主窗口 session。
3. 登录只扫码，不提供账号密码输入框，不做验证码代过。
4. scopes 最小化：默认只读 `profile/like/fav/follow`；`like/comment` 写权限单独开关，默认关。
5. 网络请求统一走 main，带 UA/Referer 仅用于兼容官方页面；不伪造设备指纹，不绕过风控。
6. 退出登录默认保留离线副本；选择「一并删除」时删 profile.db + 凭据 + remote 缓存，并 vacuum。
7. 账号数据不出本机：不做云同步、不上传诊断包；导出功能由用户显式触发。

---

## 11. 可靠性、安装与可观测性

### 11.1 安装器

- NSIS（electron-builder），per-machine 安装，默认 `C:\Program Files\bilidown`，允许用户改目录。
- 安装包内置 VC++ 运行库检测；libmpv DLL 随包，不依赖系统。
- 卸载保留用户数据（默认），提供「同时删除数据」勾选。
- 自动更新：差分更新（blockmap），失败回滚到上一版；更新前 checkpoint DB。

### 11.2 日志与指标

- 结构化日志：`ts, level, proc, event, dur_ms, ctx`；滚动 7 天，单文件 20 MB。
- 关键指标：`scan.files_per_s`、`probe.p95_ms`、`fts.p95_ms`、`ttff.p95_ms`、`seek.keyframe.p95`、`seek.exact.p95`、`ui.longtask.count`、`mpv.dropframes`。
- 开发模式 HUD（`Ctrl+Shift+P`）显示 FPS、DOM 节点数、队列深度、缓存命中率。
- 崩溃：Crashpad 本地 dump，不上传；下次启动提示导出诊断包。

### 11.3 数据安全

- 素材只读；所有写操作限定在数据目录，路径做 `canonicalize` 后必须以数据目录为前缀。
- 删除作品只删索引与缓存，绝不删素材文件；「从库中移除」与「删除文件」是两个入口，后者首版不提供。
- DB 文件权限继承用户目录；不写注册表敏感位置。
- 账号令牌只进 Credential Manager，DB/IPC/日志/诊断包四层脱敏；退出登录必须可证明令牌已删除。
- profile.db 与 library.db 分目录存放，账号删除不触碰源库，源删除不触碰账号库。

---

## 12. 性能验收

### 12.1 基准数据集

| 数据集 | 构造 | 用途 |
|---|---|---|
| S1 真实库 | 现有 402 GB / 74,689 文件 | 功能与回归 |
| S2 百万合成 | 1,000,000 work + 100,000 author，标题/标签随机中文 | 搜索、列表、DB 体积 |
| S3 大文件 | 60 GB 4K HEVC Remux、25 GB 1080p、BDMV 目录 | 播放、seek、HDR |
| S4 双源同 ID | 两库各 1 万条，其中 500 条 `douyin_id` 相同 | 串库测试 |
| S5 双账号 | 两个 profile.db 各 3 万条社媒数据，交集 200 条 | 串号测试、切换、退出清理 |

### 12.2 测试方法

- 搜索：固定 200 条 query（1 字/2 字/3 字/长词/生僻/英文/数字），warm/cold 各跑 20 次，取 p50/p95。
- 播放：20 个随机时间点，脚本发 `seek`，记录 `playback-restart` 事件到首帧的时间；同时录屏做帧分析。
- UI：Chrome DevTools Protocol `Tracing`，统计 `longtask`、`frames`；缩放用 CDP `Emulation.setPageScaleFactor` + 真实滚轮两种。
- 隔离：S4 上跑全部页面快照，断言不出现另一源的标题/作者/路径。
- 账号：S5 上执行登录切换、退出、删除，断言页面不出现另一账号的点赞/收藏/关注。
- 令牌：全量日志、IPC 回包、诊断包做正则扫描（`cookie|token|authorization|sessionid`），命中即失败。

### 12.3 CI 门禁

| 门禁 | 阈值 | 失败动作 |
|---|---|---|
| `fts_p95` | ≤ 60 ms | 阻塞合并 |
| `route_p95` | ≤ 150 ms | 阻塞合并 |
| `dom_nodes`（首页） | ≤ 400 | 阻塞合并 |
| `EXPLAIN` 出现 SCAN work | 0 次 | 阻塞合并 |
| 双源串库断言 | 0 处 | 阻塞合并 |
| 双账号串号断言 | 0 处 | 阻塞合并 |
| 令牌泄漏扫描 | 0 命中 | 阻塞合并 |
| `ttff`（S3 本地） | ≤ 1.5 s | 警告，不阻塞 |

### 12.4 低配降级矩阵

| 硬件 | 调整 |
|---|---|
| 无独显/老核显 | `hwdec=auto-safe` → 软解；关闭 HDR 直通；缩略图 480p |
| 8 GB 内存 | demuxer 缓存 512 MiB；缩略图并发 1；虚拟列表 overscan 1 行 |
| 机械硬盘 | 首扫并发 2；L1 队列限速；seek 精确目标放宽到 1.5 s |
| 4K 屏 + 200% 缩放 | 图片按 DPR 取 2x；虚拟列表按物理像素算行高 |

---

## 13. 实施计划

| 阶段 | 周期 | 交付 | 退出条件 |
|---|---|---|---|
| M0 技术验证 | 2 周 | Electron + libmpv 共享纹理 POC；60 GB 文件 seek 数据 | P3/P4 达标或给出明确差距 |
| M1 数据与搜索 | 4 周 | Rust sidecar、Schema、L0 扫描、FTS5、虚拟网格 | S2 百万数据 P1 达标 |
| M2 业务闭环 | 5 周 | 作者页/图集/合集/搜索/收藏/历史/评论/点赞/小窗 | PRD P0 全通过 |
| M3 性能硬化 | 3 周 | L1/L2 队列、雪碧图、降级矩阵、CI 门禁 | 六项 SLO 全绿 |
| M4 打包发布 | 2 周 | NSIS 安装器、自动更新、诊断包 | 干净机器安装即用 |

依赖顺序：M0 的纹理方案若失败，立即切备选 B 并重估 M2 的小窗与缩放工作量。

账号预留不单独立项，拆进现有阶段：M1 建 `account` 表、`profile.db` schema 与双账号隔离夹具；M2 出全部「未登录态」UI、`AccountProvider` 空实现 + MockProvider；真实B站登录作为 **M5 独立迭代**（需先确认接口合规与扫码方案），不阻塞首版发布。

---

## 14. 风险与未决

| 风险 | 概率 | 影响 | 对策 |
|---|---|---|---|
| 自研 libmpv 原生插件编译/签名复杂 | 中 | 高 | 先复用 electron-libmpv 路线；锁定 mpv 版本；CI 产预编译 DLL |
| HEVC/HEIF 专利与分发 | 中 | 中 | 依赖系统解码优先；不分发编码器 |
| 100 TB 单卷 MFT 巨大、枚举慢 | 中 | 中 | 分卷分源；USN 增量；首扫限速 |
| 杀软扫描素材导致 IO 抖动 | 高 | 中 | 引导用户加排除项；IO 优先级降级；失败重试 |
| 网络源（SMB）WAL 不可用 | 中 | 中 | DB 永远本地；网络源只读+定时刷新 |
| 缩放 + 高 DPI 下文本模糊 | 低 | 中 | CSS `zoom` 而非 transform；按 DPR 取图 |
| 评论/点赞与未来采集器 schema 冲突 | 中 | 中 | `origin` 字段 + 版本化 `ingest` 协议 |
| B站登录为非官方接口，可能触发风控/失效 | 高 | 中 | 默认只读、低频同步、明确风险提示、适配器可替换、提供纯本地模式 |
| 账号数据合规与隐私 | 中 | 高 | 本地存储、显式授权、可一键删除、不出本机、日志脱敏 |

**待评审拍板**：

1. 是否接受 Electron 的体积/内存代价换取渲染一致性与纹理合成（本文建议接受）。
2. L2 关键帧索引默认覆盖范围：仅「播放过 + >2 GB」，还是全库后台补全（建议前者）。
3. 小窗是否复用同一 mpv 实例（建议复用，切换输出目标而不是新建实例）。
4. 是否接受「官方网页扫码 + 会话复用」作为登录方式；若否，只接官方开放平台，功能范围会缩小。
5. 补点赞/补评论的写权限是否默认关闭（本文建议默认关闭，用户显式开启）。

---

## 15. 参考项目与资料

- SQLite FTS5（trigram、LIKE/GLOB 索引、短词限制）：https://sqlite.org/fts5.html
- SQLite WAL（读写并发、跨 ATTACH 非原子、网络 FS 限制）：https://www.sqlite.org/wal.html
- mpv 手册（`hr-seek` 需从关键帧解码、demuxer 缓存、反向播放）：https://mpv.io/manual/master/
- mpv 选项源码（`--hr-seek` / `--hr-seek-demuxer-offset`）：https://raw.githubusercontent.com/mpv-player/mpv/master/DOCS/man/options.rst
- libmpv render API（推荐 render API 而非窗口嵌入、共享纹理/线程要求）：https://www.ccoderun.ca/programming/doxygen/mpv/render_8h_source.html
- electron-libmpv（Electron + 零拷贝 GPU 共享纹理 + 软回退）：https://www.npmjs.com/package/electron-libmpv
- mpv.net 架构（libmpv 封装、属性/命令/事件）：https://deepwiki.com/mpvnet-player/mpv.net/2-core-architecture
- Jellyfin Desktop（Web UI + libmpv 分层）：https://deepwiki.com/jellyfin/jellyfin-desktop
- Everything FAQ（MFT 索引、USN 监控、100 万文件约 1 分钟）：https://www.voidtools.com/en-us/faq/
- Everything 论坛（MFT + USN + 字节码搜索的官方说法）：https://www.voidtools.com/forum/viewtopic.php?t=9407
- Microsoft USN Change Journal（持久、卷级、比目录通知高效）：https://learn.microsoft.com/en-us/windows/win32/fileio/change-journals
- FastFind.Windows（USN 吞吐 13.6~17.7 万条/秒、100 万条查询 170~320 ms）：https://feed.nuget.org/packages/FastFind.Windows/2.6.0
- ffprobe packet flags 取关键帧（不解码，比 `-skip_frame nokey` 快）：https://www.learninternetgrow.com/video-seeking-keyframes/
- HDR / mpv 配置（`gpu-next`、`d3d11va`、`audio-spdif`、`target-colorspace-hint`）：https://r-htpc.github.io/wiki/hdr
- TanStack Virtual（10 万项虚拟化、只渲染可视区）：https://tanstack.com/blog/tanstack-virtual-perf-and-ios
- Tauri vs Electron 实测（体积/内存差距、渲染一致性代价）：https://vipertecpro.com/blog/tauri-vs-electron-2026
- Rustify Tauri vs Electron（体积/内存/启动区间，作为量级参考）：https://rustify.rs/articles/rust-tauri-vs-electron-2026
