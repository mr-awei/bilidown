# bilidown

哔哩哔哩 PC 风格的 Windows 桌面端**本地素材库 + 采集下载器 + 播放器**。Electron 45 + Node.js 内置 SQLite + ffmpeg + mpv（失败回退 Chromium `<video>`）。

程序默认**不修改素材根目录里的已有作品**；下载/字幕/弹幕/封面/NFO 等新产物按采集设置落到素材根目录的作者目录中。

## 功能概览

### 本地素材库
- 扫描素材根目录（默认 `F:\Bilibili工具x64\作品\作者作品`，可在设置页修改，或设置 `BILI_SOURCE_ROOT`），以「子目录 = 作者」入库。
- 读取作者目录的 `作者信息.txt`、`作者头像.jpg/png`；作者原目录名保持不变，B 站昵称单独缓存。
- SQLite 索引：作者、作品、图集、合集、标签、收藏、点赞、观看历史、回收站、评论缓存、采集项目。
- 增量扫描 / 全量重建、文件监听（2.5 秒防抖）、30 分钟自动重扫、文件对账（隐藏失效作品）、缩略图预热、封面重建。
- 页面：推荐/精选/热门、作者列表与作者主页/时间线、搜索、合集、收藏、观看历史、我的、回收站。
- 数据体检、精确/近似重复文件检测、存储分析、缓存清理、数据库备份与恢复（含按表回滚）、数据目录迁移。

### 采集与解析
采集页一次可粘贴多条文本，每行一条链接，可用 `链接|别名` 指定别名。支持：

| 类型 | 链接 / 输入 |
|---|---|
| UP 主全部投稿 | `space.bilibili.com/<MID>`、纯 MID |
| 合集 / 系列 | `space.bilibili.com/<MID>/lists/<SID>?type=season\|series`、旧 `collectiondetail?...` |
| 收藏夹 | `space.bilibili.com/<MID>/favlist?fid=...`、`medialist/detail/ml...`、`/list/ml...`、`/<MID>/favlist`（全部公开收藏夹） |
| 番剧 / 影视 / 课程 | `/bangumi/play/ep...`、`/bangumi/play/ss...`、`/bangumi/media/md...`、`/cheese/play/ep...`、`/cheese/play/ss...` |
| 稍后再看 / 历史记录 | `watchlater` 页面链接、`history` 页面链接（需登录） |
| 关注 / 追番 | `space.bilibili.com/<MID>/following`、`space.bilibili.com/<MID>/bangumi` |
| 热门 / 每周必看 | `/popular`、`/v/popular/weekly`、`/popular/series...?number=N` |
| 动态 / 图文动态 | `t.bilibili.com/<id>`、`bilibili.com/opus/<id>` |
| 视频 | `BV...`、`av...`、`b23.tv` 短链；`?p=N` 指定分 P，不带 `p` 或 `p=all` 下载全部分 P |
| 旧音频 / 专辑 | `audio/au...`、`audio/am...`、`music/album/...`（B 站旧音频接口已下线，见「已知限制」） |

- 多 P 视频在采集前可「探流选择」：查看各分 P 与可用视频/音频流，手动指定流与分 P。
- 条件过滤：每位作者新采上限、发布时间范围、最长时长、最低点赞、最低播放量、排除词、跳过置顶。
- 采集后自动按模板命名、保存文案 Markdown、统计信息、封面、字幕、弹幕、章节、NFO。
- 多作者并发采集池，遇风控自动降并发/退避/冷却，支持暂停与停止。
- 下载记录落盘（`data/collect-recent.json`），失败项可单条/批量重试；支持任务文件与采集列表的导入导出（JSON/CSV/TXT）。

### 画质与下载链路
- 默认请求最高画质（8K qn=127），按账号权限与可用流自动降级；支持 4K/HDR（qn=125）/杜比视界（qn=126）。
- 编码优先级：AVC / HEVC / AV1。
- 音频优先级：AAC / Hi-Res 无损（FLAC）/ 杜比全景声（EC-3）；合并后自动校验音轨，无声自动回退 AAC 重新封装。
- 下载内容：视频+音频（MP4）、仅视频、仅音频（M4A）、仅封面（JPG）。
- 取流接口：Web（默认）、TV、APP、国际版（仅境外 IP；大陆访问会区域受限并回退 Web）。
- 多线路重试；并行 Range 分块下载（1–16 线程）+ 分片级断点续传；外置 `aria2c` 可选，失败自动回退内置下载。
- 限速（KB/s）、HTTP/HTTPS 代理、自定义 User-Agent、自定义 playurl 参数、风控指纹与 WBI 签名自动刷新。
- 实时进度：百分比、阶段（视频/音频/合并/附加内容）、速度、ETA。

### 附加内容
- 字幕：CC / AI 字幕，输出 SRT / ASS / LRC / TXT / JSON。
- 弹幕：XML / ASS / JSON；选择 XML/JSON 时额外生成 `.danmaku.ass` 供 mpv 自动挂载；ASS 可配置字体、字号、颜色、透明度、显示区域。
- 封面：不保存 / 仅缓存 / 保存原图 / 保存并嵌入 MP4。
- 章节：查询 `player/v2` 的 `view_points`，写入 `.chapters.txt` 并嵌入 MP4（MP4 才支持）。
- NFO：Kodi / Jellyfin / Emby 兼容。
- 文件命名模板（`%ID_%Desc` 等）、按年/季度归档、文件时间设为发布时间。

### 账号
- 「我的」页登录：弹出 B 站官方登录页（支持扫码与密码/短信验证），轮询 Cookie 后保存。
- Cookie 导出 / 从剪贴板导入、多账号快照切换、退出登录。
- 关注列表、追番、稍后再看、历史、收藏夹、评论、字幕等登录接口统一使用当前账号。

### 播放器
- mpv 独立画面窗口 + 透明控制浮层，libmpv 通过命名管道 JSON IPC 控制；mpv 不可用时回退 `<video>`。
- 自动加载同名字幕与 `.danmaku.ass`；控制条「字幕」「音轨」可切换。
- 倍速、音量/静音、循环、全屏、小窗、置顶、时间轴截帧预览、截图、GIF 片段导出、转码、自动连播、观看进度续播、自定义快捷键。
- 本地评论缓存（B 站接口）与相关推荐。

### 系统与维护
- 无边框自绘标题栏、B 站 PC 浅色主题 + 深色主题、系统托盘（关闭/最小化到托盘）、窗口位置记忆。
- mpv 组件完整性校验与自动修复（内置国内镜像，SHA256 校验，安装到数据目录）。
- 任务中心、运行日志、错误概览、采集看板、B 站接口自检。

## 运行与打包

环境：Windows 10/11 x64、Node.js 22+（开发）、ffmpeg（合并/抽帧，默认查找 `D:\ffmpeg\bin\ffmpeg.exe`，可用 `BILIDOWN_FFMPEG` 指定）。

```powershell
cd E:\bilidown
npm install
npm start          # 启动开发版
npm run lint       # 34 个文件 / 177 个 IPC 通道语法检查
npm test           # node:test 单元测试
npm run dist       # electron-builder 生成 Windows NSIS 安装包到 release\
```

环境变量：

| 变量 | 作用 |
|---|---|
| `BILI_SOURCE_ROOT` | 素材根目录默认值 |
| `BILIDOWN_DATA_DIR` | 数据目录覆盖 |
| `BILIDOWN_FFMPEG` | ffmpeg 可执行文件路径 |
| `BILIDOWN_MPV` | 指定 mpv.exe 路径 |
| `BILIDOWN_MPV_URLS` | 追加 mpv 修复包镜像地址（分号分隔） |
| `BILIDOWN_MPV_DEBUG` | mpv 调试日志 |

## 目录结构

```text
E:\bilidown
├─ src
│  ├─ main
│  │  ├─ main.js          主进程：窗口、托盘、协议、177 个 IPC、采集/解析/任务
│  │  ├─ bilibili.js      B 站接口：WBI/签名、登录态、取流、分块续传、资源解析
│  │  ├─ library.js       SQLite 库、扫描、对账、下载落盘、附加内容、维护工具
│  │  ├─ mpv.js           mpv 进程与 IPC、字幕/音轨、浮层窗口
│  │  ├─ components.js    mpv 组件完整性校验与镜像修复
│  │  ├─ config.js / log.js / components-config.js
│  ├─ preload.js          渲染层 API 桥（window.idy，保留旧命名兼容）
│  ├─ renderer            页面、样式、播放器/小窗/浮层
├─ build                  图标与打包图标
├─ vendor/mpv             随包 mpv（打包时进 extraResources）
├─ tools                  扫描、lint、E2E、播放器烟雾测试等
├─ test                   node:test 单元测试
├─ docs                   本项目的 PRD、技术设计、功能清单
├─ data                   开发期数据（不提交）
└─ release                打包产物（不提交）
```

## 数据目录

- 开发版：`E:\bilidown\data`
- 安装版：`%APPDATA%\bilidown\data`（可用 `BILIDOWN_DATA_DIR` 或设置页迁移）
- 主要文件：`library.db`、`config.json`、`bili-cookies.json`、`bili-accounts.json`、`collect-authors.json`、`collect-recent.json`、`error.log`、`backups/`、`cache/`、`components/`。

## 已知限制

- 仅 Windows x64；无便携模式/自动更新检查。
- 未实现在线播放：播放器只播本地文件；相关推荐/评论读取 B 站接口并缓存。
- 互动视频只解析默认分支。
- B 站旧音频接口（`au`/`am` 歌单/专辑）已下线并返回 404；音乐区内容请用视频 BV/合集链接并选「仅音频」。
- 国际版取流接口需境外 IP，大陆网络会区域受限并回退 Web。
- 代理仅支持 HTTP/HTTPS，不支持 SOCKS。
- 关注列表抽样处理前 20 位 UP 主（每位约 3 条）以降低风控。
- 外置 aria2c 未随包，需用户自行填写路径。
- 字幕/高画质/会员内容依赖登录账号权限。

更多：见 [docs/PRD.md](docs/PRD.md)、[docs/TECH-DESIGN.md](docs/TECH-DESIGN.md)、[docs/bili-feature-checklist.html](docs/bili-feature-checklist.html)、[CHANGELOG.md](CHANGELOG.md)。