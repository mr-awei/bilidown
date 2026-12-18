# bilidown 技术设计

- 版本：1.0（2026-12-18）
- 对应代码：`E:\bilidown`，package `0.1.0`
- 目的：记录当前真实架构、模块边界、数据与关键实现，替代自 IDY 继承的旧设计稿。

## 1. 总体架构

```text
┌─────────────────────────────────────────────────────────────┐
│ Renderer (Chromium, contextIsolation=true, nodeIntegration=false) │
│ index.html / mini.html / mpv-surface.html + 12 个 JS 脚本      │
└───────────────▲─────────────────────────────────────────────┘
                │ window.idy (preload.js, 177 IPC 通道)
┌───────────────┴─────────────────────────────────────────────┐
│ Main Process (src/main/main.js)                              │
│ 窗口/托盘/协议/设置/任务中心/IPC/采集编排/parseTarget/runCollect │
│   ├─ library.js      SQLite 库、扫描、下载落盘、附加内容、维护   │
│   ├─ bilibili.js     B 站接口、签名、取流、登录态、分块下载       │
│   ├─ mpv.js          mpv 进程/IPC/画面窗/浮层/轨道              │
│   ├─ components.js   mpv 校验与镜像修复                         │
│   └─ config.js/log.js/components-config.js                    │
└───────────────┬─────────────────────────────────────────────┘
                │ HTTP(S) / ffmpeg / mpv / SQLite(node:sqlite)
        api.bilibili.com / api.bilibili.tv / CDN / 本地文件系统
```

单进程 Electron 桌面应用；无后端服务。数据全部本地：SQLite（Node 内置 `node:sqlite` `DatabaseSync`）、JSON 配置/账号文件、文件系统素材目录。

## 2. 进程与窗口

- 主窗口：1440×900（最小 1080×680），`frame:false`，自绘标题栏；窗口 bounds 防抖保存到 `config.json`。
- `contextIsolation:true`、`nodeIntegration:false`、`sandbox:false`、preload 暴露 `window.idy`（保留旧命名）。
- 小窗：独立 `BrowserWindow`（`mini.html`），预加载 `mini-preload.js`。
- mpv 画面窗：独立 BrowserWindow 内嵌在播放器区域，由主进程按主窗口位置计算 rect；透明控制浮层窗口位于其上，接收鼠标交互；主窗口最小化/聚焦时同步隐藏/抬升。
- 托盘：`Tray` 常驻，右键菜单导航/显示/退出；关闭/最小化到托盘由配置控制。
- 单实例锁：`app.requestSingleInstanceLock()`，二次启动激活已有窗口。
- 自定义协议：`idy://` 通过 `protocol.handle` 提供本地文件访问；拦截 `bilibili://` 等外链协议防系统弹窗。

## 3. 模块说明

### 3.1 `src/main/main.js`

- **启动**：解析 `BILIDOWN_DATA_DIR` / `location.json` / 开发版 `data` 得到 `DATA_DIR`；初始化 Library、Config、mpv、组件修复；创建窗口、托盘、协议。
- **IPC**：`rpc(name, handler)` 注册 `ipcMain.handle`；`sub` 对应 `webContents.send`。共 177 个通道，`tools/lint.js` 校验 preload 与 main 对齐。
- **采集设置**：`COLLECT_DEF` 定义字段及默认值；`collectSettings()` 读取 `config.json` 并归一化校验；`applyNetSettings()` 同步网络项到 `bilibili.setNetOptions`。
- **链接识别**：`parseTarget(line)` 按顺序匹配 following → bangumiFollow → opus → dynamic → collection → collectiondetail → favlist → favAll → author → watchlater → history → popular → weekly → bangumi/cheese(ep/ss/md) → audioAlbum → audio → BV/av → b23 短链 → 纯 ID；`|别名` 提取。
- **解析与采集**：`runCollect(targets, opt)` 对作者类走分页采集，对其余类型调用 `bili.resource(kind, id, raw)` 得统一条目；应用 `filterReason`、去重、上限、并发池（默认 3，风控降并发）、暂停/停止；单条调用 `downloadOne()`；多 P 按 `partSel` 逐 P 下载。
- **探流**：`dy:inspectStream` 调 `detail` + `playUrl`，返回 `videos/audios/pages`，选流作为 `streamPick` 回传。
- **任务**：`taskStart/taskFinish` 统一任务中心；扫描、同步、置顶、查重、备份可取消/进度推送。
- **维护**：备份/恢复/按表回滚、数据目录迁移、导出 CSV/文案、日志尾部/清空、错误概览、接口自检、采集看板。

### 3.2 `src/main/bilibili.js`

**网络与签名**
- `raw(url, opts)`：Node `http/https`；支持 HTTP/HTTPS 代理 `ProxyHttpsAgent`（CONNECT）；超时与错误处理。
- `_httpOnce(pathName, params, {signed, method, body})`：支持绝对 URL（用于 `api.bilibili.tv`）；GET 拼接 query；`signed=true` 时取 WBI 密钥、加 `wts`、按字段排序过滤字符、MD5 签名加 `w_rid`。
- 统一请求头：自定义或默认 Chrome UA、`Referer: https://www.bilibili.com/`、`Origin`、Cookie（从 `persist:bili` 会话取）。
- `http()`：对风控/网络错误按通道重试，命中风控刷新 WBI 密钥与 buvid 并冷却。
- 响应解析：`json.data !== undefined ? json.data : json.result`（兼容 PGC/课程 `result` 包裹）。
- 风控：`noteRisk/noteHealthy` 维护冷却；`ensureBuvid` 播种 buvid3/buvid4；`ensureKeys` 拉取并缓存 WBI 密钥。
- 设置：`setNetOptions({speedLimitKB, proxy, playApi, playExtra, ua})`。

**登录态**
- `persist:bili` 分区 Cookie 持久化；`restoreCookies(list)` 恢复 `SESSDATA` 等；登录窗由主进程打开官方 `passport.bilibili.com/login` 并轮询 Cookie。
- 多账号快照保存在 `data/bili-accounts.json`；`data/bili-cookies.json` 保存最近登录 Cookie。

**取流**
- `playUrl(bvid, cid, qn, extra)`：
  - Web：`/x/player/wbi/playurl?qn&fnval=4048&fnver=0&fourk=1`。
  - TV/APP：appkey + secret MD5 签名请求对应 playurl，失败回退 Web。
  - 国际版：`https://api.bilibili.tv/intl/gateway/web/playurl`（境外 IP），失败回退 Web。
  - `extra.extra`：用户 `k=v&k2=v2` 追加参数；`extra.pgc/epId` 用于番剧课程。
- 流选择：按分辨率、HDR/Dolby Vision id（125/126）、编码偏好（AVC/HEVC/AV1）、音频偏好（AAC/FLAC/EC-3）排序选择并回退。

**下载**
- `download(urls, dest, {timeoutMs, attempts, onProgress})`：多 CDN 地址依次重试、冷却退避，单连接流式写入并回调进度。
- `downloadParallel(urls, dest, n, opts)`：Range 分片并发（1–16），分片保存 `dest.chunks/` 与 `meta.json`；重启根据已有分片续下；服务器不支持 Range 回退单连接。
- `downloadAria2`：外部 aria2c 进程（多连接、限速、代理/UA 透传），失败返回 0 由上层清理并回退内置。
- `_downloadChunk` 支持追加写与进度合并。

**解析接口**
- `detail(bv)`：稿件详情（含 pages/cid/标题/简介/时长/统计/分 P/章节）。
- `resource(kind, id, raw)`：支持 `popular`、`weekly`、`watchlater`、`history`、`favlist`、`favAll`、`followings`、`bangumiFollow`、`collection`、`bangumi`、`cheese`、`dynamic`、`opus`、`audio`、`audioAlbum`。
- `chapters(bvid, cid)`：`/x/player/v2` 的 `view_points`。
- `subtitle(bvid, cid)`：字幕列表 + URL 抓取，格式化为统一 `{from,to,text}`。
- `danmaku(cid)`：`comment.bilibili.com/{cid}.xml` 原始 deflate，`zlib.inflateRawSync` 解析。
- 搜索（视频/UP）、相关推荐、评论列表、我的资料/关注/粉丝。

**资源解析细节**
- 合集：`/x/polymer/web-space/seasons_archives_list`（season）或 `/x/series/archives`（series）。
- 收藏夹：`/x/v3/fav/folder/created/list-all` 取全部公开夹，`/x/v3/fav/resource/list` 分页。
- 稍后再看：`/x/v2/history/toview`；历史：`/x/web-interface/history/cursor`。
- 番剧：`/pgc/view/web/season?season_id=`；md 链接抓 HTML 正则提取 season_id。
- 课程：`/pugv/view/web/season?season_id=`。
- 动态：`/x/polymer/web-dynamic/v1/opus/detail`，回退 `/x/polymer/web-dynamic/v1/detail`；抽作品条目。
- 每周必看：`/x/web-interface/popular/series/one?number=N`。
- 音频旧接口（`music-service-c`）B 站已 404，代码保留明确错误提示。

### 3.3 `src/main/library.js`

**数据库（SQLite，`data/library.db`）**
- 主要表：`author`、`work`、`work_image`、`work_fts`、`collection`、`collection_item`、`fav`、`like`、`watch`、`tag`、`comment_cache`、`audit` 等；结构迁移采用 `ALTER TABLE` 加列。
- `work.id`：`idOf('video:' + ...)` SHA1 前 16 位，扫描规则与下载入库一致（作者目录/年份子目录/分组目录）。

**扫描与对账**
- `scan(mode)`：遍历 `sourceRoot` 子目录作为作者；读取 `作者信息.txt` / `作者头像.jpg`；视频与图集入库；增量按目录 mtime 跳过。多 P 文件名 `ID_标题_P{n}.mp4` 各自独立入库。
- `reconcileFiles()`：核对磁盘存在性，丢失标 `missing` 隐藏，恢复还原；素材根不可读时跳过。
- `watchFiles` + 2.5 秒防抖触发增量扫描；`autoscan` 每 30 分钟。
- `refreshCounts`、`repairList`、`healthCheck/healthFix`、`storageStats`、`duplicates/nearDup`、`coverRebuild/prewarmThumbs`。

**下载 `downloadAweme(item, onProgress, opts)`**
- `opts`：`quality`、`codecPriority`、`mediaMode`、`audioPrefer`、`coverMode`、`subtitles`、`subtitleFormat`、`danmaku`、`danmakuFormat`、`danmakuStyle`、`chapters`、`nfo`、`threads`、`aria2c`、`apiMode`、`playExtra`、`streamPick`、`tpl`、`dirRel`、`partNo` 等。
- 输出目录：`sourceRoot/作者[/分组][/年份或季度]`；文件名 `fileBase(item, awemeId, opts) + (_P{n}) + 扩展名`。
- 流程：取流 → 选视频/音频 → 逐流下载（aria2c/并行/单线程，失败回退）→ `_mergeDash`（`-c copy` 无损优先，失败或音轨异常转 AAC 192k 重试，`_hasAudio` 校验）→ 封面处理（cache/save/embed）→ 字幕/弹幕/章节/NFO/文案 → SQLite upsert → 刷新计数 → 进度 done。
- `mediaMode`：`all` 合并 MP4；`video` 仅视频；`audio` 保存 M4A；`cover` 仅封面。
- 附加内容：`subtitleText` 支持 SRT/ASS/LRC/TXT/JSON；`danmakuText` 支持 XML/ASS/JSON；非 ASS 格式额外写 `.danmaku.ass`；`_embedCover`/`_embedChapters` 以 ffmpeg 改写 MP4 容器。
- 属性：`workId`、`file`、`size`、`fileBase`、`safeName`、静态格式化工具。

**维护**
- 备份/恢复/按表恢复、导出 CSV、文案导出、归档、CapCut 素材包（按序号复制 + 文案清单）、导入外部目录、回收站、清理缓存/缩略图/头像/转码。

### 3.4 `src/main/mpv.js`

- 定位 mpv：`BILIDOWN_MPV` → 数据目录 `components/mpv` 修复版 → 随包 `resources/mpv` → 开发 `vendor/mpv` → PATH/常见路径。
- 启动 `mpv --wid=<handle> --input-ipc-server=<pipe> --idle=yes --force-window=no ...`；命名管道 JSON 通信。
- `PROPS` 同步 `time-pos/duration/pause/eof-reached/video-params/speed/volume/mute/idle-active` 等到渲染层。
- `_loadSidecars`：自动 `sub-add` 同名 `.srt/.ass/.vtt` 及 `.danmaku.ass`。
- `tracks()` 返回字幕/音轨列表，`setTrack(kind,id)` 切换；`shot()` 截图；`load/loadUrl/play/pause/seek/speed/volume/mute/stop`。
- 画面窗口/浮层窗口 rect/visible/overlay 管理，主窗口 move/resize 跟随；失败回退 `<video>`。

### 3.5 渲染层

- `src/renderer/index.html` + `style.css`/`extra.css`：B 站 PC 浅色默认（`#fb7299` 粉、`#00aeec` 蓝），深色主题切换。
- `js/core.js`：全局状态、主题、toast、工具；`boot.js`：启动、状态刷新、路由监听；`tasks.js`：路由调度 `renderRoute` 与任务栏。
- `pages-browse.js`：采集页（链接、选项、探流、队列、最近记录、导入导出、采集项目）与作者/合集/搜索/我的/项目页。
- `pages-lib.js`：收藏、历史、设置页（全部设置分区与保存逻辑）、数据源页。
- `admin.js`：回收站、备份恢复、存储分析、缓存、体检、看板、日志等管理面板。
- `player.js` / `mpv-video.js` / `timeline.js`：播放器控制条、mpv 浮层、小窗、字幕/音轨选择、时间轴截帧、快捷键、GIF/截图/转码。
- `feed.js` / `ui.js` / `feed.js`：信息流、虚拟网格、弹出层、右键菜单。
- `src/preload.js`：`window.idy` API；`mini-preload.js` / `mpv-surface-preload.js` 用于小窗与浮层。

### 3.6 组件修复 `components.js`

- 清单 `components-config.js`：mpv v0.42.0，校验 `mpv.exe` 最小体积与 SHA256（允许仓库随包版/修复包版两种哈希）。
- 启动后台检查，缺失/损坏时按镜像顺序下载 zip（`gh-proxy.com`、`ghfast.top`、GitHub 原始地址，可加 `BILIDOWN_MPV_URLS`），校验压缩包与解压文件 SHA256 后写入 `data/components/mpv/mpv.exe`。
- `components:status/check/repair`，进度与状态事件；设置页「校验并修复」。

## 4. 数据与文件约定

### 4.1 数据目录

| 文件/目录 | 用途 |
|---|---|
| `library.db` | SQLite 主库 |
| `config.json` | 窗口、主题、采集设置、网络设置等 |
| `bili-cookies.json` | 当前登录 Cookie |
| `bili-accounts.json` | 多账号快照 |
| `collect-authors.json` | 采集项目/作者 |
| `collect-recent.json` | 最近下载记录（含失败原因） |
| `error.log` | 错误日志（2MB 轮转） |
| `location.json` | 数据目录迁移位置 |
| `backups/` | 数据库备份 |
| `cache/` | 封面/头像/转码缓存 |
| `components/` | 自动修复的 mpv |

### 4.2 素材目录

```text
素材根/
  作者目录/                          # 本地原目录名，不改名
    作者信息.txt                     # 只补缺失，不覆盖
    作者头像.jpg/png                 # 只补缺失
    BV..._标题.mp4                   # 或 av...
    BV..._标题_P2.mp4                # 多 P
    BV..._标题.jpg / .srt / .ass / .danmaku.ass/.xml/.json / .nfo / .chapters.txt
    文案.md
    2026年/ ...                      # 归档模式
    第4季度/ ...
```

- 多 P：`partNo` 追加 `_P{n}`；同一 BV 不同分 P 文件名不同，各自入库。
- 下载失败不写数据库；临时分片在 `dest.chunks/`，成功后清理；断点续传时保留并校验 `meta.json`。

## 5. 关键设计决策

1. **单主进程 + 薄 preload**：渲染层不做网络与文件操作，统一经 IPC；保留 `window.idy`、`idy://`、旧 DB 列名降低迁移成本。
2. **纯 Node HTTP + 手动签名**：不依赖隐藏浏览器；WBI/APP/TV 签名在 Node 侧 MD5 计算；便于代理、限速与测试。
3. **音频优先与强制音轨校验**：DASH 合并后 `_hasAudio` 检查，无声/非 AAC 回退重封装，解决历史「下载视频没声音」问题。
4. **并行分块断点续传**：`dest.chunks/meta.json` 记录分片大小与数量，配合同目录追加写；不依赖额外下载器。
5. **mpv 独立窗口**：解决 Electron `<video>` 对 HEVC/MKV/DTS 等支持差；透明浮层承载原生 HTML 控制条；失败静默回退。
6. **采集节流与熔断**：页面/条目/作者随机间隔、失败降并发、风控冷却与密钥刷新、多账号切换。
7. **只读素材约束**：扫描不改已有文件；只有用户发起采集/下载/归档操作时才在素材目录新建/移动产物。
8. **测试可插拔**：`bilibili.js` 可脱离 Electron 在 Node 侧运行；`tools/lint.js` 做 IPC 对齐静态检查；`tools/mpv-check.js`、`tools/player-smoke.js` 做链路测试。

## 6. 已知技术债/限制

- 无自动化 UI 端到端测试（仅工具脚本 + 单元测试）。
- 在线播放未接入（`mpv.loadUrl` 存在但无在线播放页面与弹幕渲染数据源）。
- 旧音频接口不可用（B 站下线），仅给出错误提示。
- 代理仅实现 HTTP/HTTPS CONNECT，无 SOCKS。
- `api.bilibili.tv` 在中国大陆 IP 下返回区域限制（10003003），自动回退 Web。
- 外置 aria2c 未在本机验证真实下载。
- 互动视频仅默认分支，未遍历互动树。
- 关注列表抽样策略需按风控情况调整。
- 设置项 `dmOpacity=0` 等边界值已修复，其他数值项通过 `collectSettings()` 归一化校验。