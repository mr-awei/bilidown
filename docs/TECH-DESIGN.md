# bilidown 技术设计

- 版本：v0.2.9（2026-12-29）
- 对应代码：`D:\Programs\bilidown` `main` 分支
- 目标：说明当前实际架构、模块边界、数据流与已知技术债，作为维护和排查依据。

## 1. 技术栈

- 桌面壳：Electron `^45.6.1`（Windows x64），无框架、无打包器，渲染层为原生 HTML/CSS/JS 普通脚本。
- 主进程：Node.js 22（随 Electron），数据库使用内置 `node:sqlite` 的 `DatabaseSync`，未引入 better-sqlite3。
- 网络：`electron.net.fetch` + Node `http/https/tls`（WBI 签名、代理 CONNECT 隧道）；Cookie 使用持久会话分区 `persist:bili`。
- 媒体处理：外部 ffmpeg（下载合并/转码/抽帧/字幕/GIF/封面章节写入）；播放使用随包内置 `vendor/mpv/mpv.exe`，通过命名管道 IPC 控制；在线进度条预览使用 B 站 `videoshot` 官方雪碧图，由主进程带 Referer 代理为 dataURL。
- 打包：electron-builder `^26.18.0`，NSIS 安装包；便携版由 `release/win-unpacked` 压缩生成。

## 2. 源码结构

```
src/
├─ main/
│  ├─ main.js           主进程入口、窗口/托盘/协议、全部 IPC、采集调度、重试调度、任务与页面数据接口
│  ├─ bilibili.js       B 站 Web API、WBI、登录/账号/列表/取流/字幕弹幕/评论/互动等数据通道
│  ├─ library.js        SQLite 索引、扫描、下载合并、缩略图、播放器数据、备份/体检/查重、多 P 归档等
│  ├─ mpv.js            mpv 引擎：子进程、IPC、画面窗口、透明交互浮层与预览状态通道
│  ├─ components.js / components-config.js  组件检查/修复（mpv 等）
│  ├─ config.js         data/config.json 读写
│  └─ log.js            日志落盘/读取
├─ preload.js           contextBridge 暴露 window.idy API（214 个 IPC 通道）
├─ mini-preload.js      小窗页面 preload
├─ mpv-surface-preload.js  画面/浮层窗口 preload（overlay/state/preview/ctx/input）
└─ renderer/
   ├─ index.html        主界面框架、播放器 DOM、弹幕栏、视频选集容器、进度条预览 DOM、弹窗
   ├─ mini.html         小窗播放器
   ├─ mpv-video.html / mpv-surface.html  原生画面承载页与透明浮层页
   ├─ style.css / extra.css / 局部内联样式
   └─ js/
      core.js           全局状态、$ / esc / toast / fmt、路由返回栈、roving 工具
      feed.js           首页在线推荐（B 站官方推荐流）、本地信息流、VirtualFeed 虚拟滚动
      pages-browse.js   采集页（含模式、采集列表页 `#/collect-author/:id`）、本地/热门/收藏/搜索/我的/B 站列表/UP 主库与主页（右键菜单、多选批量、合集分区）等
      pages-lib.js      设置（6 分组）、存储/导出、看板等页面
      admin.js          合集、统计、回收站、日志、修复、存储、体检、弹窗与评论抽屉
      tasks.js          任务抽屉、任务进度订阅
      player.js         播放器打开/切换/队列/在线播放、B 站作品页 URL
      timeline.js       播放器作品页信息、视频选集分 P 切换、截帧/GIF 时间线、在线弹幕/CC/画质/音质
      ui.js             卡片右键菜单、多选批量操作、播放进度条悬停预览（本地抽帧/在线雪碧图）
      keys.js           快捷键定义、自定义、Esc 分层关闭
      mpv-video.js      接管 #vid 的媒体适配层，对接 mpv 引擎与浮层事件/预览
      boot.js           启动、导航、事件订阅、状态刷新
tools/                  lint、CDP、e2e、扫描、mpv 检查、冒烟、图标与开发辅助脚本
test/                   node:test 单元测试（18 项）
build/                  icon.ico / icon.png
vendor/mpv/             内置 mpv.exe 与 fonts.conf
```

当前静态检查基线：**41 个源码文件 / 214 个 IPC 通道 / 12 个渲染层脚本**。

## 3. 主进程启动与进程模型

1. `app.requestSingleInstanceLock()` 保证单实例；第二次启动会通过 `showMainWindow()` 唤醒已有窗口（复位 `mpv.hostMinimized` 并调用 `applyMpvRect()` 恢复画面/浮层），若无窗口则补建。
2. 数据目录 `DATA_DIR` 优先级：`BILIDOWN_DATA_DIR` → `userData/location.json` 中迁移后的 `dataDir` → `app.getPath('userData')/data`（Windows 默认 `%APPDATA%\bilidown\data`）。源码运行与安装版一致，不再回退源码仓库 `data/`，与项目所在盘符/目录解耦。
3. `app.whenReady()`：初始化日志、`Config`、`Library`、`ComponentManager`、`Bilibili` 实例、注册 `idy://` 协议与 IPC、设置网络/自动扫描/自动备份/文件监听、创建主窗口与托盘。
4. 主窗口：无边框（`frame:false`）、默认 `1440×900`、最小 `1080×680`；`contextIsolation:true`、`nodeIntegration:false`、`sandbox:false`、`spellcheck:false`；窗口位置/大小写入 `config.json`。
5. 关闭行为：默认拦截 `close` 隐藏到托盘（`trayOnClose` 可关）；最小化到托盘可单独配置；托盘菜单「退出 bilidown」或系统退出才真正结束。
6. 未捕获异常只写 `error.log` 与日志模块，不弹 Electron 默认错误框。
7. 开发模式（非打包且 `npm start`）：递归监听 `src` 的 js/css/html，主进程/preload 改动自动重启，渲染层改动刷新窗口。

## 4. IPC 与进程边界

- 主进程用 `rpc(channel, fn)` 统一 `ipcMain.handle` 注册并记录通道集合；重复注册只记日志不覆盖，避免启动崩溃。
- preload 通过 `contextBridge.exposeInMainWorld('idy', {...})` 逐项转发到 `ipcRenderer.invoke` / `on`。
- 主进程用 `broadcast(channel, payload)` 向所有窗口广播：任务更新、扫描进度、库重载、下载记录、采集/重试状态、`collect:author` 实时本地数、登录/同步进度、mpv 状态等。
- 渲染层禁止直接 `require`/Node 访问；媒体读取统一走自定义协议 `idy://`。
- IPC 入参必须是可结构化克隆的纯数据：渲染层 `VirtualFeed` 的 `opt.isSelected` 回调不能透传，`loadWorksPage` 在调 `window.idy.works` 前剔除 `isSelected`，避免 Electron 抛 `An object could not be cloned` 导致作者/合集页信息流整体加载失败。
- 合集下载新增 RPC `mix:download`（preload `mixDownload(id)`）：校验合集存在、`source='bili'`、作者 MID 与 `bili_kind/bili_id`，经 `dy.resource('collection', '<kind>:<mid>:<sid>')` 拉全量 BV 后构造 `type:'video'` 目标送入 `runCollect`。
- mpv 浮层链路：`mpv:overlay`（HTML 指纹相同不重建）、`mpv:state`（每 250ms 轻量状态：seek/seekPct/cur/dur/play/speed/vol/muted）、`mpv:preview`（悬停预览增量：show/left/time/bg/pos/size）、`mpv:ctx`、`mpv:input`（浮层回传 click/range/ov-move/ov-click/ov-wheel/ov-context）。
- 历史兼容命名保留：`window.idy`、`idy://`、`douyin_id`、`dy_*` 等是内部稳定标识；新功能按 B 站语义实现。

## 5. 自定义协议与资源访问

- `protocol.registerSchemesAsPrivileged` 注册 `idy`：`standard/secure/supportFetchAPI/stream/bypassCSP/corsEnabled`（`corsEnabled` 为 canvas 截帧/GIF 所需）。
- 路由形式：
  - `idy://media/<workId>`：作品文件（支持 Range 206，供 `<video>`/mpv 适配）。
  - `idy://thumb/<id>`、`idy://avatar/<id>`、`idy://cover/...`：缓存图。
  - `idy://cache/<file>`：`DATA_DIR/transcode` 下转码产物。
- `allowedPath()` 仅允许素材根目录与数据目录内路径，防止路径越界读取。
- 响应增加 `Access-Control-Allow-Origin: *` 与 `Cross-Origin-Resource-Policy: cross-origin`。

## 6. 网络层（`src/main/bilibili.js`）

### 6.1 请求管线

- 所有 API 请求经 `enqueue()` 串行化，受最小间隔（`minGap`，默认 260ms，可由采集 gap 调整至 300–8000ms）与风险冷却 `cooldownUntil` 约束。
- 请求实现：`electron.net.fetch`（作为浏览器上下文，复用 `persist:bili` 会话 Cookie）；代理下载/特殊接口走 Node `https` + `ProxyHttpsAgent`（只接受 `http://`、`https://` 代理，支持 Basic 认证，CONNECT 隧道）。
- WBI：启动/过期时拉取 `img_key/sub_key`，按 `MIXIN_KEY_ENC_TAB` 混排后对签名参数排序、过滤 `!'()*`、附加 `w_rid/wts`。
- 指纹：缺少 `buvid3/buvid4` 时通过指纹 SPI 播种（`ensureBuvid`），降低匿名请求被 `-352` 拦截概率。
- 风控：HTTP 403/412/429、业务码 -352/-401/-412/-799 等触发退避（`riskBackoff`，冷却 `cooldownUntil`）；CDN 单节点 412/429 单独拉黑 10 分钟，不拖死整批；可重试错误按上限等待并重取指纹/WBI 后重试。
- 连接预算：全局 24 连接（`acquireConn`），按活动文件数公平配额；线程数用 `effThreads` 按活动文件数动态分配（最多 8）。
- 限速：下载器按 `speedLimitKB` 节流（0 不限，上限 204800 KB/s）。

### 6.2 数据与取流能力

- 账号：扫码登录二维码生成/轮询、密码登录、Cookie 保存/导入导出/多账号快照、用户信息、退出清理。
- 在线内容：`online:home`（B 站官方首页推荐流，过滤广告条目）、`online:videoInfo`、`online:stream`（普通/PGC playurl，返回 video/audio/progressive 地址）、`online:danmaku`（XML 转 ASS 临时文件）、`online:subtitleFile`（CC 字幕临时文件）、`online:videoshot`（进度条预览雪碧图与时间表；主进程带 `Referer: https://www.bilibili.com/`、UA 和 12s 超时下载雪碧图并转 dataURL，保留 images 槽位、失败为空串，至少一张成功才返回；内存缓存 30 分钟、最多 12 条）、`bili:*` 互动（查询状态/点赞/投币/收藏/关注/发弹幕）。
- 列表：UP 主投稿（`spaceList` 参数对齐 Bili23-Downloader / yt-dlp：`mid/pn/ps=40/tid=0/keyword=''/order='pubdate'/order_avoided='true'/platform='web'/special_type=''/index=0`；`pn>100` 硬上限提前终止并标记 incompleteReason）、合集/系列（`collections(mid)` 拉空间合集/系列全部分页：`/x/polymer/web-space/home/seasons_series` 每页 20 最多 30 页；season 用 `/x/polymer/web-space/seasons_archives_list` 每页 30、分页上限 `min(80, ceil(total/30)+2)`；series 用 `/x/series/archives` 每页 30；请求间 700–1300ms 抖动间隔）、收藏夹/全部收藏夹、稍后再看、历史、热门、每周必看、关注、追番、动态/opus、番剧/课程、视频相关推荐、搜索（视频/UP 主）、评论；同步合集一键下载通过 `resource('collection', '<kind>:<mid>:<sid>')` 复用同一套合集分页接口按当前合集重新取全量 BV。
- 稿件：`detail`（含分 P、互动数据、章节、字幕、弹幕元数据、`staff` 联合投稿名单）、`pages`、`playUrl`、字幕/弹幕解析、互动状态查询与提交。
- `playUrl(bvid, cid, qn=127, extra)`：
  - DASH 请求 `fnval=4048&fnver=0&fourk=1`，返回 `videos`（含 `id/url/backupUrls/bandwidth/width/height/codecs`）与 `audios`（含 `id/codecs` 等），按带宽降序。
  - 非 DASH 的 `durl` 回退把字节数按视频时长换算成估算带宽。
  - 接口模式：`web` 使用 WBI `/x/player/wbi/playurl`；`tv` / `app` 走对应端点；`intl` 走 `api.bilibili.tv`，失败回退 web；PGC（番剧/课程）走 `/pgc/player/web/playurl`。
  - 支持附加最多 12 个自定义播放参数。
- 搜索分页按 `size=clamp(count,1,20)` 计算 `pn=Math.floor(offset/size)+1`，`hasMore=items.length>=size`。

## 7. 数据层（`src/main/library.js`）

### 7.1 SQLite 表结构

数据库 `DATA_DIR/library.db`，`WAL` 模式、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、64MB 页缓存、2GB mmap；退出/启动时执行 WAL checkpoint 与自动裁剪。

- `meta`：键值元数据（扫描时间、自动备份时间、文件监听/自动重扫开关、上次同步时间等）。
- `author`：UP 主（目录名、MID/sec_uid、昵称、别名、签名、头像、作品/粉丝/关注/获赞数、隐藏/屏蔽/采集移除/订阅/置顶等扩展列）。
- `work`：作品（作者、标题、文件名、相对/绝对路径、大小、时长、分辨率、封面、合集、年/季度、状态、`part_no`、`cid`、画质、视频源地址等；`douyin_id` 列实际存 B 站 BV/稿件 ID）。
- `work_fts`：FTS5 trigram 虚拟表（标题、作者、文件名、简介）。
- `author_audit`：UP 主身份变更审计。
- `mix`：合集/分组；`source` 区分来源（`dir` 本地目录合集默认值 / `bili` B站同步合集），并保存 `bili_kind`（`season`/`series`）、`bili_id`、`cover_url`、`description`、`remote_total`、`synced_at`。
- `collection` / `collection_item`：用户本地手动创建/整理的合集/标签与条目；与 `mix` 分开存储，合集总页/作者主页/详情据此区分「本地创建合集」。
- `staged_work`：仅采集列表元数据，唯一键 `(author_id,bvid)`，字段 `id`（`stg:<authorId>:<bvid>`）、`author_id`、`author_name`、`bvid`、`cid`、`title`、`cover_url`、`duration_ms`、`create_time`、`plays`、`updated_at`；按 `author_id,create_time DESC` 建索引。
- `collect_decision`：采集人工决策，主键 `(author_id,bvid)`，`manual_at`（手动跳着下载时间戳）与 `skip_at`（主动不下载时间戳）；`collectDecisionMap()`、`markCollectManual()`、`clearCollectSkip()`、`markStagedSelection()` 维护。勾选下载记 `manual` 并清 `skip`，未勾选且未下载记 `skip`，本地已有项只清 `skip` 不记 `skip`；作者隔离，重开数据库持久化。
- `comment`、`fav`、`watch`（播放进度/完成状态）、`like_state`：本地状态。
- `scan_run`：扫描历史；自动裁剪保留最近 50 次、观看记录最多 3000 条、回收站超过 30 天记录。
- `work_fp`：近似重复视频指纹缓存（大小/修改时间/抽帧数/哈希）。
- `stream_probe`：降档核算缓存（`work_id` 主键、`bvid`、`cid`、`at`、`ok`、`error`、`streams` JSON 为 B站 playurl 真实返回的 `{id,width,height,bandwidth,codecs}` 数组、`audio_bw` 最高音轨码率），有效期 7 天，支持取消后续查/强制刷新。

旧库通过 `ensureColumns()` 逐步补列，不重建表。

### 7.2 扫描与缩略图

- 扫描流程：递归素材根 → 识别 `<UP主>/<年份>年/第N季度/`、合集目录与散落视频 → 读取视频元信息（ffprobe/ffmpeg）与图片信息 → upsert `work`/`author`/`mix` → 重建对应 FTS、统计与虚拟分组。
- 支持全量/增量、取消、扫描进度广播；文件监听（Win/macOS）8 秒 debounce + 90 秒冷却触发增量扫描；自动重扫可选 30 分钟定时（默认关）；切回窗口执行文件对账隐藏失效记录。
- 缩略图队列分高/低优先级，限制并发；顺序：缓存命中 → 已知 B 站封面（每视频进程内最多试一次）→ ffmpeg 抽帧；失败有冷却记忆，避免死循环。
- 头像：缓存到 `DATA_DIR/cache/avatars/<id>.jpg`，可补写素材目录 `作者头像.jpg`（仅缺失时写入，不覆盖已有）。

### 7.3 下载流水线（`Library.downloadAweme`）

1. 解析设置：`mediaMode`（all/video/audio/cover）、`coverMode`（none/cache/save/embed）、画质 `qn`、编码优先级、音频优先级、字幕/弹幕/章节/NFO/线程/aria2c/接口模式。
2. 计算目标目录与文件名：`dirRel/year/quarter` + `fileBase` 模板；多 P 作品带 `_P{n}` 后缀；标题做非法字符/`#@`清理与截断。
3. **仅封面**：直接按目标目录下载原图 `..._封面.jpg`，不受 `coverMode=none/cache` 影响。
4. **探流指定流**：若传入 `streamPick.videoKey/audioKey`，播放接口固定用 `qn=127`，直接在原始流数组里按 `key = id|codecs|bandwidth` 选取，绕过画质上限与默认排序；同时匹配 `bvid` 或探流输入的原始 `inputId`（如 `av...`）。
5. **自动选流**：按清晰度等级、编码优先级、带宽/分辨率加权从可用流中选择；账号权限不足时自然落到最高可用档。
6. **传输**：`dl()` 根据连接预算/线程数选择 `downloadParallel`（Range 分块并发，约 8MB 一片，分片与 `meta.json` 落 `.chunks`，可续传）或 `bili.download`（单流 + Range 断点续传，`.part`）；填写 `aria2c` 时优先 `downloadAria2`（`--continue` 保留 `.aria2`，失败回退内置）；暂停/停止时保留分片，`shouldStop` 驱动中断；上报阶段、百分比、速度、ETA。
7. **合并**：ffmpeg 优先 `-c copy` 合并 DASH 并写 `faststart`；校验输出是否含音频轨；校验失败清理后回退 AAC（192k）重编码音频；仍失败清理目标并抛错。仅视频模式无音轨校验。下载失败或停止按 `retryable`/`aborted` 保留临时分片供续传。
8. **附加产物**：字幕（srt/ass/lrc/txt/json）、弹幕（xml/ass/json，并生成 `.danmaku.ass`）、文案 Markdown、NFO、封面（保存/嵌入）、章节（外置并嵌入 MP4），失败不阻塞主视频（封面/章节嵌入失败保留外置）。
9. **落盘**：最终文件移入素材根目标目录，设置文件时间（可选），写入 `work`、FTS、作者统计、缩略图与观看元数据。

### 7.4 备份、体检、修复、查重

- 备份：SQLite 在线备份到 `DATA_DIR/backups/`；支持列表、检查、整库恢复、按表恢复；自动备份默认开启（24 小时、保留 10 份，可设 6h/24h/72h/168h 与 5/10/20 份），仅空闲时执行。
- 体检：数据库完整性、素材根存在性、路径失效、缺失文件、重复索引、无封面/无缩略图、观看记录/回收站；返回分项状态与修复建议。
- 修复：按 UP 主补全/绑定 MID、刷新资料、清理孤儿索引、重新生成缩略图/封面；操作留日志。
- 存储分析：按作者/类型汇总占用；精确重复按大小+哈希；近似重复按 4 帧 9×8 灰度差分指纹计算相似度；支持取消。
- 数据统计（`storage:stats`，60 秒缓存，`force` 可绕过）：返回 `total`（条数/字节/总时长）、`byKind`/`byAuthor`/`byDuration`/`byCount`（按 `author_id` 聚合防同名混账）、`biggest`/`byDurationWork`、`byResolution`、`byYear`、`byMonth`（近 12 个月入库）、`watch`、`trash`、`app`（缓存/DB/WAL）、`disk`（`statfsSync` 素材根所在分区 `bavail*bsize` 剩余、`blocks*bsize` 总量）、`slim.cache`（可删缓存字节，不含估算降档）。
- 无损降档核算（`slim:plan` / `slim:cancel`，广播 `slim:progress`，preload `slimPlan`/`slimCancel`/`onSlimProgress`）：`Library.slimCandidates()` 取有 BV 号、分辨率 ≥1080 且（≥1440 或画质档 ≥112 或码率 >3500kbps）的本地视频；对未缓存/强制刷新项逐条 `dy.detail` 取 cid（多 P 按 `_P{n}` 选页）→ `dy.playUrl(bvid,cid,127)` 取真实 `videos[].bandwidth/codecs` 与最高音轨 `bandwidth` 写入 `stream_probe`（间隔 260–500ms，可取消续查）。`computeSlimPlan(works, probes, {screenIn, distCm})`：`visionMetrics` 以 16:9 屏幕高 = 对角线×9/√337 求垂直视角与各分辨率 PPD（极限 60 ppd）；每档清晰度取 AVC 优先代表流；降分辨率仅选高度更低且目标 PPD ≥ 60 的最低码率档，同分辨率降码率仅当前档 ≥112（非 4K/8K）且 B站标准 1080P 真实码率 < 本地 70%；目标体积 =（目标视频码率 + 最高音轨码率）× 时长 ÷ 8；过滤省 <20 MB 或 <15% 的条目。观看条件持久化在渲染层 `localStorage['idy-slim-view']`，页面加载先以 `probe:false` 只读缓存快速出结果。
- 回收站：只改 `work.status`/索引，不删磁盘文件；30 天后自动清记录；可恢复或清空。
- 彻底删除：`Library.deleteWorksFromDisk(ids)` 校验源文件位于素材根目录 `isInside`，删除视频及同名旁挂（md/nfo/chapters.txt/ass/srt/lrc/txt/json/xml/jpg/jpeg/png/webp、`.danmaku.*` 等）与缩略图，清理 `collection_item/fav/watch/like_state/comment/work` 关联并取消作者置顶；越界或不存在记录写入 `skipped` 不删，返回 `deleted/files/skipped`。

### 7.5 仅采集列表与B站合集同步

- `stageWork(authorId, authorName, item)`：校验 BV 号后 upsert `staged_work`，重复扫描只更新变化字段；`stagedList({authorId, ids, offset, limit})` 单页上限 2000，联查本地同作者 `douyin_id=bvid` 的 `status='ok'` 作品填充 `localId/localCount`；`stagedStats` 返回采集数/本地视频数及更新时间。
- `syncAuthorCollections(authorId, dy)`：仅操作该作者 `source='bili'` 或 `bili_id` 非空的合集；事务内先清空旧 B站合集的 `work.mix_id`，upsert 新合集（ID `idOf('mix:bili:<authorId>:<kind>:<sid>')`），按本地 `work.douyin_id`（BV）匹配并写回 `mix_id`；已有非 B站合集归属不覆盖，同一视频只归首个匹配合集；删除远端已不存在的旧 B站合集；写 `meta.collections_synced_at`。
- `syncAllAuthorCollections(dy, {force})`：遍历所有含 `sec_uid` 作者，逐个调用并间隔 900ms；仅无失败时写 `meta.collections_backfilled_at` 一次性回填标记；返回 `authors/collections/matched/failed`。
- `getAuthor` 返回 `mixes`（本地目录+B站）与 `collections`（本地创建合集）；`listAllMixes()`/`getMix(id)` 供合集总页按 `source` 分区和服务端详情使用。

## 8. 采集调度（`src/main/main.js`）

- 状态对象 `collectState = { running, stop, paused, riskAbort, riskReason }`；失败重试独立 `retryState = { running, paused, stop, stats }`。
- `parseTarget()` 统一解析链接（见 PRD 支持列表）；`runCollect(targets, opt)` 是唯一采集入口，供采集页、批量追更、作者多选采集共用。
- 列表型目标先展开为视频列表，再逐条按 `skipExisting / 过滤条件 / 去重` 处理；UP 主目标走并发池（默认 3，范围 1–8，运行中按风控/成功率动态调整），带请求间隔随机抖动、增量页数判断、风控连续失败熔断（`RISK_ABORT_STREAK`）。
- 多 P 与联合投稿：`normalizeSpaceItem` 保留 `cid/videos/pages`；单视频目标一次解析全部分 P，`?p=N`/探流选分 P 时只下对应分 P；UP 主列表条目 `itemSec !== targetSec` 时请求详情取 `staff`，把 `detailStaff` 挂到 `full.staff`，下载门禁核对目标 MID 在 `staff` 即放行；补缺采集时按存储的 `pages` 补齐未下载分 P。
- 实时本地数：每条下载完成后 `broadcast('collect:author', { id, workCount: lib.playableAuthorCount(id) })`，`playableAuthorCount` 只统计完整可播放文件。
- 采集模式：`collectSettings.collectMode` 默认 `'download'`，可选 `'collect'`；`runAuthorPool` 在两种模式下都会调用 `lib.stageWork` 沉淀列表元数据，仅采集模式跳过下载；只采集一个作者时渲染层自动进入 `#/collect-author/:id`。
- 采集列表下载：`staged:download` 在已有采集运行时拒绝（「已有采集任务在进行中，请先等当前任务结束」），选中 ID 上限 2000，逐个构造 `{type:'video', awemeId:r.bvid, allParts:true}` 调 `runCollect(..., {collectMode:'download', skipExisting:true})`，分 P 下载全部、已下载跳过。
- 采集模型：`runCollect(targets, opt)` 中 `fullScan` 表示全量补漏；`includeSkipped` 仅在全量补漏且用户选择包含时生效。日常增量（`incremental:true`）按时间倒序翻页，某页所有条目都被“顺序覆盖”（本地已有且非 `manual`-only、主动跳过、过滤）才累计 `knownStreakPages`，连续达到 `collectSettings.incrementalPages`（默认 2，范围 1–10）即 `incrementalCaughtUp` 停止，结果标未采完并提示「全量补漏」；本地已有但 `staged_work` 无记录且 `collect_decision.manual_at>0` 的手动下载条目只计 `manualJumps`，不计 `pageHandled`，因此随机跳下不会让增量误判追平。命中 `skip_at>0` 的条目增量默认跳过并记入 `skippedDecision`，全量补漏 `includeSkipped=true` 时清除 `skip` 并重新纳入。`staged:download` 调 `markStagedSelection` 后再 `runCollect`。
- 空间接口分页：`spaceList` 每页 40 条；B站 `pn>100` 一律 HTTP 412，达到第 100 页且有更多时设 `listIncomplete` 并给出原因，不当作风控熔断。
- 启动合集回填：`main.js` 启动 12 秒后执行 `tryCollectionBackfill`；若 `collectState.running || retryState.running` 则 30 秒后重试让路；否则调用 `lib.syncAllAuthorCollections(dy)`，有更新时广播 `library:reloaded`。RPC `col:syncAuthor` 与 `col:syncAll`（`force:true`）供手动刷新。
- B站合集一键下载：`mix:download` 在 `collectState.running || retryState.running` 时返回「已有采集/重试任务在进行中」；从 `mix` 读取 `author_id/bili_kind/bili_id`，用作者 `sec_uid` 调 `dy.resource('collection', kind + ':' + mid + ':' + sid)` 取全量条目，按 `awemeId` 去重并筛选 `^BV[0-9A-Za-z]+$`；构造带作者目录 `alias` 的 `{type:'video', awemeId, raw, alias, allParts:true}` 目标，调用 `runCollect(targets, {collectMode:'download', fullScan:false, incremental:false, skipExisting:true})` 后台执行（不阻塞 RPC），返回 `{ok:true,total,started}`；下载走统一多P并发与跳过已下载逻辑。
- 失败重试：`collect:retryRecent` 按失败快照整批排队（单次上限 1000 条），`retryGate` 在暂停/停止时中断当前下载并保留分片、标记 `wait`，继续后断点续传；`collect:list` 返回 `running` 合并 retry 状态并带 `retrying`；`dy:collectStop` / `dy:collectPause` 同时作用于 `collectState` 与 `retryState`。
- 下载使用统一的 `downloadOptionsFromSettings(st, extra)`，保证采集、追更、重试路径不会漏画质/字幕/弹幕等设置（当前版本无下载水印功能）。
- 进度写入统一任务系统（`taskStart/taskUpdate/taskFinish`，保留最近 30 条结束任务）并通过 `broadcast('task:update')` 推给任务抽屉；下载记录通过 `collect:item` 广播并通过 `collect-recent.json` 持久化（最多 4000 条）。
- 启动时把上次残留的 `downloading` 记录按数据库完成情况修正为 `done` 或 `fail`（原因「上次下载中断」）。
- 自动追更、UP 主资料刷新、置顶同步、关注列表同步各有独立 stop 标志与风控熔断，互斥检查避免与采集同时抢分页配额。

## 9. 播放器架构

### 9.1 mpv 引擎（`src/main/mpv.js`）

- 进程：`spawn(mpv.exe, [...])`，参数含 `--no-config --idle=yes --force-window=yes --keep-open=no --keepaspect-window=yes --background-color=#000000 --hwdec=auto-safe --vo=gpu-next --gpu-api=d3d11 --gpu-context=d3d11 --d3d11-flip=yes --profile=high-quality --dscale=ewa_lanczossharp --cscale=ewa_lanczossharp --deband=yes --target-colorspace-hint=auto --hdr-compute-peak=yes --video-sync=display-resample --cache=yes --demuxer-max-bytes=512MiB --demuxer-readahead-secs=60 --osc=no --osd-level=0 --input-default-bindings=no --input-vo-keyboard=no --no-window-dragging --title=bilidown 播放器 --audio-client-name=bilidown --audio-exclusive=yes --audio-channels=auto-safe --audio-pitch-correction=yes --volume-max=100 --http-header-fields=Referer: https://www.bilibili.com/ --no-border`，通过 `--input-ipc-server=\\.\pipe\idy-mpv-<pid>-<ts>` 通信。
- 画面窗口：`surface` 透明 `BrowserWindow`（`show:true` 先停在屏外，`focusable:false`），`--wid` 指向该窗口 HWND；启动后按渲染层上报的 CSS 矩形换算屏幕坐标贴位，并随播放器滚动/缩放裁剪在播放器视口内，避免画面越出程序界面。
- 交互浮层：`overlay` 独立透明窗口压在 surface 之上，接收鼠标/滚轮/右键/悬停；它不能使用 `hide()/show()`（会破坏透明渲染子窗口），改为屏外停靠与 `moveTop()` 恢复。
- 主窗口显隐/最小化/恢复：`setHostMinimized(true/false)` 控制 surface 隐藏与浮层停靠；所有从托盘或后台恢复主窗口的入口（托盘菜单/点击、第二实例唤醒、迷你窗口展开）必须走 `showMainWindow()` 统一复位 `hostMinimized` 并调用 `applyMpvRect()`，否则 surface 保持隐藏会造成“有声无画”。
- mpv 自身吞鼠标事件：通过临时 `input.conf` 将左键/右键/滚轮映射为 `script-message idy-input ...`，经 IPC 转回主窗口渲染层。
- 主窗口移动/缩放/最大化/全屏/最小化/恢复时同步 surface/overlay 矩形与显隐；主窗口 focus 时重新抬升 overlay。
- 调试：`BILIDOWN_MPV_DEBUG=1` 输出 mpv 日志到系统临时目录。
- 二进制定位：`BILIDOWN_MPV` → `DATA_DIR/components/mpv/mpv.exe` → `process.resourcesPath/mpv/mpv.exe` → 开发目录 `vendor/mpv/mpv.exe`。

### 9.2 渲染层适配

- `mpv-video.js` 接管页面中的 `<video id="vid">`（play/pause/currentTime/duration/volume/rate 等）并转发到 mpv IPC；mpv 不可用时回退原生 `<video>`。闲置时停止 rAF 轮询，避免无播放时持续占 CPU。
- `timeline.js` 负责播放器作品页信息、选集卡片、在线弹幕/CC/画质音质、截帧/GIF 时间线；`player.js` 负责打开作品/队列/上下条切换/在线播放与 B 站官网 URL；`ui.js` 负责右键菜单、批量操作与进度条悬停预览。
- 在线播放：在线首页/收藏/点赞未落盘视频通过 `window.idy.mpv.loadDash/loadUrl` 播放 B 站直链（DASH 视频 + 音频），失败回退 progressive，仍失败用默认浏览器打开；在线视频隐藏截帧/GIF/小窗，保留点赞/投币/收藏/分享/弹幕/CC/选集等在线能力。
- **作品页选集**：`renderVpPages()` 按 B 站样式渲染「视频选集 (当前/总数)」卡片；`switchPlayerPart()` 优先匹配本地 `workParts` 记录切换 `<video>` 源，缺失分 P 时构造在线作品并走 `resolveOnlineWork`；观看进度键按稿件+分 P 区分。
- **进度条预览**：
  - 本地：`ui.js` 维护 `vpPrev` 状态与 `vpHoverRatio/vpHoverHide`，防抖 80ms 调 `frame:preview`，dataURL 以 0.5 秒时间桶缓存最多 80 条；主进程 `previewJob` 单飞，新请求先 kill 上一次 ffmpeg 子进程，旧请求返回 `{error:'cancelled'}` 并清理临时文件；抽帧命令 `-ss <秒> -i <file> -frames:v 1 -vf scale=320:-2 -q:v 5 <tmp>`，超时 20s。
  - 在线：调 `online:videoshot` 取主进程代理后的 dataURL 雪碧图与时间表，按 `index` 选最接近帧并用 background-position/size 裁切；找不到当前 sheet 时回退 `.find(Boolean)` 首张非空图。
  - 防黑块：`vpSetThumb` 第 4 参传签名 `sig`，避免每次大 dataURL 逐字符比较；`vpDomThumbSync` 避免每帧重复设置大背景；缩略图节点只在拿到有效 `bg` 时显示（`th.style.display = bg ? '' : 'none'`），已移除加载中占位块样式，加载中/失败时只显示时间气泡；`shots.some(Boolean)` 至少一张成功才展示。
  - mpv 浮层：`mpv-video.js` 在 `ov-move` 输入时调用 `vpHoverRatio`，通过 `mpv:preview` 把 show/left/time/bg/pos/size 推给 `mpv-surface.html` 的 `applyPreview`；`mpvOverlayHTML()` 固定预览节点初始状态，避免悬停改主 DOM 触发浮层 HTML 指纹变化和整层重建。
- 截帧/GIF：canvas 从 `idy://media` 取帧，时间线逐帧微调；GIF 最长 30 秒，由 ffmpeg 生成到缓存；生成中关闭弹窗会重新启用确定按钮。
- 小窗：独立 `mini.html` 无边框置顶窗口 `360×640`，重复唤起时切换当前作品；在线视频不支持小窗。

## 10. 渲染层架构

- **加载模型**：12 个普通脚本共享全局词法作用域，加载顺序固定在 `index.html`：`core → feed → pages-browse → pages-lib → admin → tasks → player → timeline → ui → keys → mpv-video → boot`，不可随意调序。
- **路由**：hash 路由（`#/bhome` 默认首页、`#/home` 本地、`#/hot` 热门、`#/stats` 数据统计、`#/fav`、`#/collections`、`#/history`、`#/authors`、`#/me`、`#/collect`、`#/collect-author/:id` 单作者采集列表、`#/trash`、`#/settings` 等），`ROUTE_PARENT` 为二级页提供返回锚点（`#/collect-author → #/collect`），`ROUTE_EPOCH` 在切页时递增，`routeAlive(epoch)` 用于异步逻辑防串页；`NAV_TRAIL` 保存内部返回栈，不依赖 `history.length`。
- **列表与菜单**：`VirtualFeed` 卡片支持 `data-staged/data-bvid/data-cid/data-local-id`，仅采集列表悬停时通过 `onlineStream(bvid,cid,{qn:32})` 取 progressive 地址做静音循环预览；`pages-browse.js` 的 `showAuthorContextMenu` 被 UP 主库卡片与作者主页头部复用；作者主页多选批量菜单中的彻底删除必须通过输入「确认删除」二次确认后才调用 `work:deleteDisk`。
- **多选卡片**：`cardHTML` 在所有卡片封面内渲染 `.card-check` 圆形选择框，默认隐藏，卡片悬停或容器 `.multi-mode` 时显示；作者主页与 `#csWrap` 采集列表的点击处理识别 `.card-check`，点击直接切换选中并自动进入多选。多选模式只在 `.card.sel` 上加 outline，不修改 `.card` 的 `position`，避免破坏 `.vgrid>.card{position:absolute}` 虚拟列表定位导致错位。
- **合集一键下载交互**：`pages-browse.js` 提供 `downloadBiliMix(id)`（确认后调 `window.idy.mixDownload(id)` 并 toast，不自动跳页）；详情页头部按钮与作者/合集页 B站同步合集卡片统一带 `data-mixdl`，`ui.js` 全局点击代理优先拦截 `[data-mixdl]` 并阻止冒泡，避免触发卡片 `[data-mix]` 跳转。
- **合集分区**：`admin.js` 合集总页分本地创建/B站同步/本地目录三段；`pages-browse.js` 作者主页合集 tab 同样三段并显示各自数量/徽标；详情页副标题按 `collection` / `mix.source==='bili'` / `dir` 标注来源。
- **状态刷新**：`refreshState()` 统一拉取主进程状态；`runLeaveCleanups()` 在离开路由时执行页面注册的取消订阅/清理函数。
- **信息流与分页**：`VirtualFeed`（首页在线推荐与本地大数据量虚拟滚动 + 空态提示）与 `PagedList`（搜索/收藏/历史/UP 主分页加载与失败重试）；作者主页多选使用卡片点击/Ctrl/Shift 连选，批量动作通过所选 work ID 列表调用既有 RPC（`toggleFav`、`saveWatch`、`transcode`、`archiveWorks`、`workTrash`、`workDeleteDisk` 等），彻底删除仅通过精确输入「确认删除」后才调用 `workDeleteDisk`。
- **弹窗/提示**：`pickModal`、`askText`、评论弹窗、时间线弹窗支持 Esc 关闭和重入取消；提示统一走 `toast()`；任务抽屉订阅 `task:update`。
- **页面滚动**：全页面 wheel 滚动统一走平滑增量逻辑，停止闲置 mpv rAF；作品页滚动时 mpv 画面/浮层按播放器区域裁剪，避免画面超出界面。
- **播放器页面**：`openPlayer/openWork/closePlayer/switchWork` 管队列与播放器显示；`mpv-video.js` 把媒体接口切到 mpv；`keys.js` 处理快捷键、输入焦点保护、Esc 分层关闭、弹窗打开时不穿透。

## 11. 数据目录与配置

- `DATA_DIR` 统一为 `%APPDATA%\bilidown\data`（`BILIDOWN_DATA_DIR` → `userData/location.json` → `userData/data`），与源码目录解耦；`DATA_DIR/config.json`：`sourceRoot`、窗口 bounds、`collectSettings`（含 `collectMode: 'download'|'collect'`，默认 `download`）、`trayOnClose/trayOnMin`、`autoBackup/autoBackupHours/autoBackupKeep`、`autoplay`、`autoDownload` 等。
- `DATA_DIR/library.db`（+`-wal/-shm`）：主索引库。
- `DATA_DIR/collect-recent.json`：下载列表记录（最多 4000）。
- `DATA_DIR/collect-authors.json`：采集页 UP 主列表状态。
- `DATA_DIR/backups/`、`cache/thumbs/`、`cache/avatars/`、`cache/covers/`、`transcode/`、`components/`、`logs/`。
- 素材根：用户配置目录或 `BILI_SOURCE_ROOT`，默认 `F:\Bilibili工具x64\作品\作者作品`；扫描只读，下载/归档才写入。
- 数据目录迁移：通过设置页选择新目录 → 复制/移动数据、写覆盖配置 → 自动重启；目标为 `<新目录>/bilidown-data`，与当前目录相同会拒绝。

## 12. 环境变量

| 变量 | 用途 |
| --- | --- |
| `BILIDOWN_DATA_DIR` | 覆盖数据目录 |
| `BILI_SOURCE_ROOT` | 覆盖默认素材根目录 |
| `BILIDOWN_FFMPEG` | 指定 ffmpeg 可执行文件（抽帧/媒体处理兜底） |
| `BILIDOWN_MPV` | 指定 mpv 可执行文件 |
| `BILIDOWN_MPV_DEBUG` | 输出 mpv 调试日志 |
| `BILIDOWN_COMPONENT_DIR` | 组件目录（主进程自动设置） |
| `BILIDOWN_<ID>_EXE` | 组件级可执行文件覆盖（如 `BILIDOWN_MPV_EXE`） |

## 13. 构建、发布与质量检查

- `npm run dist`：electron-builder 打包 `release/win-unpacked` 与 `bilidown-<version>-win-x64-setup.exe`（NSIS：非一键、可选安装目录、桌面/开始菜单快捷方式；`artifactName` 固定命名格式）。
- `package.json` 的 `files` 包含 `src/**/*`、`package.json`、`build/icon.png`、`build/icon.ico`；`extraResources` 将 `vendor/mpv/{mpv.exe,fonts.conf}` 放入 `resources/mpv`。**ffmpeg 不随包内置**，依赖本机环境。
- 便携包：压缩 `release/win-unpacked` 内容为 `bilidown-<version>-win-x64-portable.zip`；发布目录同步生成 `SHA256SUMS.txt`，清理旧版本安装包/便携包/`.blockmap`/`builder-debug.yml`/临时 `win-unpacked`（若需要便携包，打包后压缩再清理）。
- 静态检查 `node tools/lint.js`：扫描 41 个源码文件、214 个 IPC 通道、12 个渲染脚本，检查 JS 语法与 IPC 引用匹配。
- 单元测试 `npm test`：`node --test`，18 项（`isInside` 防越界、标题控制字符、多 P 聚合分页、storageStats 汇总、visionMetrics 60 ppd 换算、computeSlimPlan 真实码率降档、`collect_decision` 手动/跳过/作者隔离/持久化等）。
- 冒烟与引擎：`npm run mpv:check` 使用真实短视频校验 mpv 启动/加载/推进/暂停/跳转/倍速/音量/静音/截帧/停止/事件流；`npm run smoke` 以 `BILIDOWN_SOURCE_DATA` 或 `%APPDATA%\bilidown\data` 只读复制数据库到隔离临时目录，验证 mpv 浮层控件/进度同步/返回/Esc/模态框/最小化恢复/真实鼠标点击画面空白/二级页返回键；测试默认数据目录与源码盘解耦。
- 端到端辅助：`tools/cdp.js`（通过远程调试端口执行页面表达式）、`tools/e2e-download.js`、`tools/player-smoke.js`、`tools/mpv-check.js`。
- 发布流程：更新版本号与 CHANGELOG/文档 → 提交 → 打 `vX.Y.Z` tag → 推送到 `gitee` 与 `github` 双仓库 → 构建安装包/便携包/SHA256 → 清理旧产物 → 发布 Release 附件。

## 14. 已知技术债与限制

- `main.js`、`library.js`、`pages-browse.js` 体量较大，职责仍偏集中；后续可按领域拆分但需保持 IPC 通道与 preload 兼容。
- 内部兼容字段（`douyin_id`、`dy_*`、`window.idy`、`idy://`、`refreshWorkFromDouyin` 等）沿用历史命名，重命名成本高，当前只保证用户可见层为 B 站语义。
- ffmpeg 依赖本机路径/PATH，未做随包内置或自动下载校验（mpv 有组件检查/修复入口）。
- 代理仅支持 HTTP/HTTPS，不含 SOCKS；在线播放依赖 B 站直链时效与防盗链。
- 下载记录与部分同步状态为 JSON 文件，无跨进程锁；单实例限制下可用。
- 无自动更新器，版本升级通过重新安装/替换便携包完成。
- 进度条本地预览依赖 ffmpeg 抽帧，悬停快速滑动时段会做 80ms 防抖、主进程取消过期抽帧与 80 条缓存；在线预览依赖 B 站 `videoshot` 可用性，只缓存 12 个作品的雪碧图（30 分钟）以减少大 dataURL 内存占用。
- 仅采集列表页单页上限 2000 条；封面使用 B 站远程 URL（`referrerpolicy=no-referrer`）；`staged_work` 无自动清理策略，删除 UP 主或彻底删除视频不会同步清采集列表。
- B站合集同步为全量分页拉取（页间抖动休眠），大合集/多作者时耗时较长；同一本地视频命中多个 B站合集时只归入首个匹配合集，同一 BV 多 P 会产生多条本地归属；未下载视频不在本地合集详情展示。
- B站同步合集一键下载需先在线重新拉取该合集全量 BV（复用合集分页接口，最多 50 页/合集），拉取失败或合集无 BV 会直接返回错误；进入队列后按视频逐条请求详情并下载，大量视频受 B 站风控与并发/间隔设置影响。
- B站空间投稿接口单排序深度上限 100 页（每页 40 条约 4000 条），超过需按分区拆分采集；当前采集器会在第 100 页提前终止并说明，不会自动分区拆分。
- 在线预览图以 dataURL 保存在主进程内存缓存和渲染层背景中，缓存上限 12 个作品，未做磁盘缓存。
- 评论入口仅保留列表右键与缓存弹窗，作品页评论按钮按需求隐藏。