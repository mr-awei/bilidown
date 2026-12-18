# bilidown

哔哩哔哩 PC 风格的本地素材采集、下载、管理与播放工具。基于 Electron 45 + `node:sqlite`，下载流由 ffmpeg 合并/转码，播放使用内置 mpv。

当前版本：**v0.2.0**

## 功能概览

- 采集并下载 B 站视频：UP 主全部投稿、单视频/多 P、合集/系列、收藏夹（含他人收藏夹）、稍后再看、历史记录、热门/每周必看、番剧/影视、课程、关注/追番列表、动态/图文动态里的视频。
- 最高画质优先：默认请求 `qn=127`，支持 8K / 杜比视界 / HDR / 4K / 1080P60 / 1080P+ / 1080P / 720P / 480P / 360P，按账号实际权限自动降级。
- 下载前探流：输入 BV、av、b23 短链或视频链接，可查看分 P、全部视频流/音频流并手动指定某一条流下载。
- 可选下载内容：完整视频、仅视频、仅音频（M4A）、仅封面；可选编码优先级 AVC / HEVC / AV1；可选音频优先级 AAC / Hi-Res / 杜比全景声。
- 可选附加产物：字幕（SRT/ASS/LRC/TXT/JSON）、弹幕（XML/ASS/JSON，可调字体/字号/颜色/透明度/区域）、封面（不保存/仅缓存/保存原图/保存并嵌入视频）、章节、NFO、标题与简介 Markdown。
- 可选烧录 B 站风格水印（右上角 logo + `bilibili`），并可在多位作者采集时单独为某位 UP 主关闭水印。
- 增量采集 / 全量补漏、按日期/时长/播放量/点赞数/关键词筛选、按年/季度归档、可自定义文件名模板与文件发布时间。
- 本地素材库：扫描视频与图片、按 UP 主/合集分组、数据库搜索、收藏、合集/标签、观看进度、回收站、按 UP 主重新归档、缺失与重复文件修复。
- 播放器：本地文件与部分未下载的收藏/点赞视频在线直链播放；倍速、音量、字幕/弹幕轨、音轨切换、播放队列、小窗、全屏、截帧、导出 GIF（最长 30 秒）、转码、选择音轨/字幕轨。
- UP 主管理：MID 绑定与联网核验、身份审计、隐藏/屏蔽/移出采集、恢复、订阅更新、置顶视频、关注列表管理。
- 桌面集成：托盘常驻、关闭到托盘继续后台任务、任务中心、快捷键自定义、浅色/深色主题、本地数据备份与恢复。

## 运行要求

- Windows 10/11 x64。
- 系统需要可用的 **ffmpeg**：优先读取环境变量 `BILIDOWN_FFMPEG`，否则查找 `D:\ffmpeg\bin\ffmpeg.exe`、`C:\ffmpeg\bin\ffmpeg.exe`，再回退到 PATH 中的 `ffmpeg`。
- 应用已内置 mpv（`vendor/mpv/mpv.exe`，打包后位于 `resources/mpv`）。
- 从源码运行需要 Node.js 22+；播放器下载功能需要能访问 B 站接口与 CDN。

## 快速开始

```powershell
cd E:\bilidown
npm install
npm start
```

首次使用：

1. 点击左下角「登录」，使用 B 站 App 扫码登录（Cookie 保存在应用数据目录，不写入项目配置）。
2. 打开「设置 → 存储与路径」，选择要扫描的本地素材根目录（默认 `F:\Bilibili工具x64\作品\作者作品`，可自行修改）。
3. 在顶栏搜索框粘贴 BV/av/视频链接/UP 主空间链接/b23 短链/收藏夹/番剧等链接，或进入「采集」页使用采集输入框。
4. 需要手动选画质/流时，先在采集输入框输入视频链接，点击「探流选择」，勾选具体分 P 与视频/音频流后再开始下载。

## 支持的输入

| 输入类型 | 示例 / 形式 |
| --- | --- |
| 单视频 | `BV1xx...`、`av170001`、`https://www.bilibili.com/video/BV...` |
| 分 P | 视频链接带 `?p=2` 只下第 2 分 P；不带 `p` 或 `?p=all` 下载全部分 P |
| 短链 | `b23.tv/...`（先重定向再解析） |
| 分享文本 | 含上述链接的整段文字；每行一条可批量输入，`链接\|别名` 可指定归档目录名 |
| UP 主 | `space.bilibili.com/<MID>`、纯 MID、UP 主主页分享链接 |
| UP 主合集/系列 | `space.bilibili.com/<MID>/lists/<sid>`（season/series）、旧版 `collectiondetail?...sid&mid` |
| 收藏夹 | `?fid=...`、`medialist/detail/ml...`、`/list/ml...`、`space.bilibili.com/<MID>/favlist`（该 UP 主全部收藏夹） |
| 账号列表 | 稍后再看、历史记录、关注列表、追番列表 |
| 榜单 | 热门 `/popular`、每周必看 `number`/`num` 参数 |
| 番剧 / 课程 | `/bangumi/play/ep`、`/bangumi/play/ss`、`/bangumi/media/md`、`/cheese/play/ep`、`/cheese/play/ss` |
| 动态 | `bilibili.com/opus/<id>`、`t.bilibili.com/<id>`（只处理其中可下载的视频） |

## 采集设置说明

设置页「采集与下载」中的关键项（括号内为默认值）：

- 清晰度（127 最高 / 8K）、编码优先级（`avc`）、音频优先级（`aac`）、下载内容（`all` 完整音视频；`video` 仅视频；`audio` 仅音频 M4A；`cover` 仅封面）。
- 文件名模板（`%ID_%Desc`）：支持 `%ID %Desc %Author %Date %date %Year %year %Month %Day %Time %Hour %Min %Sec %Ratio %Digg %Comment %Collect %Share`，默认标题最多保留 88 字。
- 按年/季度归档（均开启）；默认素材路径形如 `<素材根>/<UP主名>/<年份>年/第N季度/<模板名>.mp4`。
- 每位 UP 主最多新视频数（0 不限）、起始/结束日期、视频最大时长（秒，0 不限）、最低播放量、最低点赞数、标题排除关键词、跳过置顶。
- 增量模式连续多少页都已存在后停止（2 页）；「全量补漏」显式翻到末页。
- 单条失败重试次数（3）、同时采集 UP 主数（3，运行中可动态调节）、请求间隔（1200ms，范围 300–8000ms）。
- 分块并发线程数（4，范围 1–8；1 为顺序下载）；外置 `aria2c` 路径可留空，失败自动回退内置下载。
- 限速 KB/s（0 不限）、代理（仅支持 `http://` / `https://` 代理，不支持 SOCKS）、自定义 User-Agent、取流接口（web / tv / app / intl；intl 在大陆区域受限时可能回退）、自定义播放参数。
- 字幕格式（`srt`）、弹幕格式（`xml`）与弹幕样式；水印默认关闭。

## 文件与数据目录

- 源码运行数据目录：`E:\bilidown\data`；安装版：`%APPDATA%\bilidown\data`（可用 `BILIDOWN_DATA_DIR` 覆盖）。
  - `library.db`：SQLite 索引库（作者、作品、合集、收藏、观看进度、回收站、审计等）。
  - `config.json`：窗口状态、采集设置、水印关闭作者列表等。
  - `collect-recent.json`：最近 400 条下载记录（重启保留，开始采集前自动清空，可手动清空；失败项最多重试 100 条）。
  - `collect-authors.json`：采集列表与选择状态。
  - `backups/`：手动/自动数据库备份（默认保留 10 份，自动备份默认 24 小时一次，仅空闲时执行）。
  - `cache/thumbs`、`cache/avatars`、`transcode/`、`components/`：缩略图、头像、转码产物、组件状态。
- 素材根目录只读扫描，不移动/改名用户文件；下载产物与「按 UP 主归档」写入素材根。
- 回收站为软删除，只改索引不改磁盘文件；30 天后自动清除索引记录，可手动恢复或清空回收站。

可覆盖的环境变量：`BILIDOWN_DATA_DIR`、`BILI_SOURCE_ROOT`、`BILIDOWN_FFMPEG`、`BILIDOWN_MPV`、`BILIDOWN_MPV_DEBUG`、`BILIDOWN_COMPONENT_DIR`、`BILIDOWN_MPV_EXE` 等组件级 `BILIDOWN_<ID>_EXE`。

## 页面导航

- 顶栏：推荐、热门、收藏、合集、历史，以及全局搜索框。
- 左侧：首页、精选、关注、我的、登录、采集、设置。
- 采集页：采集输入、探流选择、UP 主采集列表、当前任务、右侧「下载列表」。
- 我的：B 站账号数据（关注、收藏、历史、稍后再看等入口）、UP 主项目管理、体检与修复、数据备份、设置入口。
- 设置：常规与采集下载、外观/播放/托盘、网络/代理/限速、存储与路径、备份与导出、日志/体检。

## 快捷键（可在 `?` 快捷键面板自定义）

`?` 快捷键面板；`空格` 播放/暂停；`←/→` 后退/前进 5 秒；`,` / `.` 逐帧；`↑/↓` 音量；`m` 静音；`s` 循环倍速；`f` 全屏；`c` 加入合集/标签；`PageUp/PageDown` 或 `k/j` 上一条/下一条；`/` 聚焦搜索框；`Esc` 逐层关闭弹窗/播放器。

## 开发与检查

```powershell
npm run lint          # 语法 / IPC / 渲染脚本静态检查
npm test              # node:test 单元测试
npm run scan          # 增量扫描素材根
npm run scan:full     # 全量扫描
npm run mpv:check     # 检查 mpv
npm run smoke         # 播放器冒烟
```

当前基线：34 个源码文件、177 个 IPC 通道、12 个渲染脚本，`npm run lint` 与 `npm test`（5 项）通过。

## 构建与打包

```powershell
npm run dist
```

- electron-builder 输出到 `release/`：NSIS 安装包 `bilidown Setup <version>.exe`，以及免安装目录 `release/win-unpacked`。
- 便携版：将 `release/win-unpacked` 整体压缩为 `release/bilidown-<version>-win-x64-portable.zip`。
- 发布用副本：`bilidown-<version>-win-x64-setup.exe` 与便携 zip，同目录生成 `SHA256SUMS.txt`。
- 发布说明与版本号同时维护在 `package.json` 与 `CHANGELOG.md`。

## 当前限制

- 不提供历史旧音频/歌单/音乐专辑链接的识别与下载；不支持 SOCKS 代理。
- 在线播放仅用于收藏/点赞列表中尚未落盘的视频，依赖 B 站直链有效性；过期或防盗链时自动改用浏览器打开，且在线视频不支持截帧/GIF/小窗/评论等本地能力。
- 下载过程中可停止采集/重试失败项，但不支持暂停单个文件传输后再续传；已存在分片支持断点续传。
- 关注/追番列表解析受登录态与 B 站风控影响；连续失败会自动熔断并提示冷却。
- 番剧/课程受账号权限与地区限制，拿不到播放流时会回退或报错。

## 文档

- [产品需求说明](docs/PRD.md)
- [技术设计](docs/TECH-DESIGN.md)
- [功能核对清单](docs/bili-feature-checklist.html)
- [更新记录](CHANGELOG.md)