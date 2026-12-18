# bilidown — 哔哩哔哩作者作品本地采集下载播放器

B 站电脑版风格的本地素材采集下载播放器，素材目录只读，不污染。工程由 IDY（抖音版）按同一套软件逻辑移植，平台接口替换为哔哩哔哩 Web 接口。

## 当前状态

首个可运行版本已在 `E:\bilidown` 落地：Electron + SQLite 索引 + B 站风格 UI。

- 素材扫描：默认 `F:\Bilibili工具x64\作品\作者作品`，可在设置页改为任意目录（写入 `data/config.json`）
- 本地库：`E:\bilidown\data\library.db`（开发版）；安装版在 `%APPDATA%\bilidown\data`
- 已实现：推荐/精选网格、作者主页、搜索、全屏播放、小窗、本地评论、点赞/收藏/历史、深浅主题、索引重建
- 采集链路：粘贴 UP 主空间主页链接（`space.bilibili.com/<MID>`）或稿件链接（`/video/BV…`、`/av…`、`b23.tv` 短链），批量采集列表内作者的全部稿件；按 MID 校验作者身份，防串目录
- 下载落盘：DASH 视频流 + 音频流分别下载，ffmpeg 合并为 mp4；封面、简介、发布时间、播放/弹幕/点赞/评论/收藏/分享数一并入库
- 接口：`x/web-interface/view`（详情）、`x/web-interface/card` + `x/space/navnum`（作者资料）、`x/space/wbi/arc/search`（作品列表，WBI 签名）、`x/player/wbi/playurl`（DASH 流）；匿名可看公开详情与热门，登录后解锁完整列表与高清晰度
- 登录：「我的」页扫码登录，登录态保存在 `persist:bili` 分区并在启动时自动回灌；分区自动播种 buvid3/buvid4 设备指纹
- 作者资料：扫描时读 `作者信息.txt`（MID / UID / B站号 / 作品数 / 获赞 / 粉丝 / 头像地址 / 签名 / 最后作品ID）；头像按需从 CDN 缓存
- 播放内核：libmpv；Chromium `<video>` 作为回退

## 采集项目删除规则

- 采集列表或作者项目管理中的「删除选中项目」只停止后续采集，已有作品不进回收站，首页、搜索、作者页、收藏、历史等入口仍可正常播放。
- 「彻底删除项目」只把作者从采集列表和项目管理列表移除，不删除磁盘文件、作品索引、作者资料，也不影响关注页展示；重新添加作者链接或 MID 可恢复采集。
- 关注作者页的「移除」只隐藏作者集合入口并跳过本地目录扫描，不删除作品；可在作者项目管理的「显示已删除」中恢复。
- 作者项目管理支持新增/导入项目、批量迁移目录、暂停采集、更新原始昵称、查重、恢复采集和导出采集列表。

## 组件完整性与自动修复

- 启动后在后台校验 `mpv.exe` 等运行组件的体积与 SHA256；新版本首次启动、覆盖安装和全新安装都会执行检查。
- 发现组件缺失或哈希不匹配时，自动从国内 GitHub 代理镜像下载固定版本压缩包；下载包和解压文件均通过 SHA256 校验后才安装到 `data/components/`，不替换系统 PATH 中的 mpv。
- 设置 → 通用中可查看播放内核状态，也可手动点「校验并修复」。修复完成后重新播放或重启应用生效。
- 可用 `BILIDOWN_MPV` 指定自定义 mpv 路径，用 `BILIDOWN_MPV_URLS` 追加私有下载镜像（多个地址用分号分隔）。

## 界面与稳定性

- 桌面图标、窗口、托盘和应用内标识已统一为黑底白字的B站风格。
- 列表分页、快速切页、播放器进度恢复、时间轴预览、评论弹窗、拖拽导入、回收站操作和异步回填均做过竞态与失败提示修复。
- 采集启动、批量删除和运行中目录迁移增加重入/任务状态保护，避免连点和采集运行时误操作。

## 开发

```powershell
cd E:\bilidown
npm start          # 启动桌面版
npm run scan       # 增量扫描（只处理变化目录）
npm run scan:full  # 全量重建索引
npm run lint       # 全部 JS 语法检查
npm test           # 单元测试（node:test）
npm run dist       # 生成 Windows 安装包到 release\
```

安装包：`release\bilidown Setup 0.1.0.exe`，安装时可自选目录，桌面/开始菜单快捷方式为“bilidown”。

## 目录

| 路径 | 用途 |
|---|---|
| `PRD.md` | 需求文档（自 IDY 继承，平台相关口径见 B 站接口矩阵） |
| `docs/TECH-DESIGN.md` | 技术设计（自 IDY 继承） |
| `src/main/bilibili.js` | B 站数据通道：WBI 签名、指纹、扫码登录、DASH 播放流 |
| `src/main/` | 主进程：窗口、`idy://` 协议、IPC、扫描、配置、日志 |
| `src/renderer/` | 渲染层：B站风 UI、虚拟网格、播放器、小窗 |
| `src/main/config.js` | 本地配置（素材根、窗口位置、自动连播） |
| `src/main/log.js` | 统一错误日志，落 `data/error.log` |
| `src/main/components.js` | 运行组件校验、镜像下载与自动修复 |
| `tools/scan.js` | 命令行扫描入口 |
| `tools/lint.js` | 轻量语法检查 |
| `test/` | 单元测试 |
| `data/` | 开发期索引与封面缓存（不提交） |
| `build/` | 安装包、窗口和托盘图标；可用 `tools/make-icon.ps1` 重新生成 |
| `release/` | 安装包输出 |

## 关键约束

- 素材根只读，零写入；程序、索引、缓存、截图均不得落到素材目录
- 导航仅 7 项：精选/推荐/关注/我的/收藏/历史/设置；不做直播、放映厅、短剧、热点、游戏
- 首版含小窗播放、本地评论；账号登录已启用
- 数据结构预留采集器升级空间：`work` 表保留 `douyin_id/year/quarter/mix_id`，新字段以加列迁移

## B 站接口矩阵（自检结果）

所有接口共用 `persist:bili` 分区会话，设置页「接口自检」可一键复跑。WBI 签名在主进程 Node 侧用 md5 纯算，无需页内执行脚本。

| 接口 | 路径 | 状态 | 说明 |
| --- | --- | --- | --- |
| 作者资料 | `/x/web-interface/card` + `/x/space/navnum` + `/x/relation/stat` | 可用 | 昵称/签名/头像/稿件数/粉丝/关注 |
| 作品列表 | `/x/space/wbi/arc/search` | 需登录更稳 | 按发布时间倒序分页，带封面/时长/播放/评论/弹幕；匿名易 -352 风控 |
| 稿件详情 | `/x/web-interface/view` | 可用 | bvid/aid/cid/标题/简介/时长/尺寸/统计/分 P |
| 播放流 | `/x/player/wbi/playurl` | 需登录 | DASH 分离视频/音频流，ffmpeg 合并；匿名最高 480P |
| 评论列表 | `/x/v2/reply` | 可用 | 按 aid，含作者/点赞/回复数/时间 |
| 相关推荐 | `/x/web-interface/related` | 可用 | 每条稿件的相关稿件 |
| 热门榜 | `/x/web-interface/popular` | 可用 | 综合热门，匿名可取 |
| 稿件搜索 | `/x/web-interface/wbi/search/type`（video） | 需登录 | WBI 签名 |
| 用户搜索 | `/x/web-interface/wbi/search/type`（upuser） | 需登录 | 搜索候选 UP 主加入采集列表 |
| 我的资料 | `/x/web-interface/nav` | 需登录 | 登录后自动可用 |
| 我的关注 | `/x/relation/followings` | 需登录 | 返回用户列表 |
| 我的粉丝 | `/x/relation/followers` | 需登录 | 返回用户列表 |

登录：`我的`页点「登录」弹出 520×800 窗口加载 bilibili.com，主进程轮询 `SESSDATA`/`DedeUserID` cookie，命中即关闭并显示真实昵称与关注/粉丝数。登录态保存在 `persist:bili` 分区，启动时从 `data/bili-cookies.json` 自动回灌。

接口实现：主进程 Node 侧用 `electron.net.fetch` 直连 `api.bilibili.com`，会话绑定 `persist:bili` 分区（自动带 SESSDATA / buvid3 / buvid4），WBI 签名纯本地计算，不依赖隐藏窗口。

## 已知坑：外链协议弹窗

B 站网页脚本可能把页面跳到 `bilibili://`、`b23.tv` 等外部协议。`main.js` 里对所有 webContents 拦截非 http(s)/file/idy 协议的 `will-navigate`、`will-frame-navigate`、`setWindowOpenHandler`，命中写 `data/nav-block.log`，避免系统弹出应用选择框。

## 作者资料采集

设置页「作者资料采集 · 采集/更新」会按 MID 拉 `card` + `navnum`，补齐头像（下载缓存到 `data/cache/avatars`）、简介、UID、作品数/粉丝/关注；缺失 MID 的作者用最近 5 条本地稿件的 bvid 逐条反查，已删/私密稿件拿不到就跳过。

作者姓名永远保持本地目录名：`author.name` 只由扫描写入，UP 主改名只更新 `dy_nickname`，作者页标题显示原姓名，副行写「UP 当前昵称：xxx」。

## 数据维护与新能力

- 增量扫描：按作者目录 mtime 跳过未变化目录；`npm run scan` 默认增量，`npm run scan:full` 全量重建；设置页对应「增量更新 / 全量重建」
- 账号修复中心：设置页 → 账号修复中心，集中列出缺 MID / 缺头像 / 置顶未同步的作者，可粘贴主页链接、搜索候选账号人工确认，并列出本地缺失的置顶作品（打开原片 / 复制链接）
- 素材根目录：设置页可选择任意目录，目录不可读时首页给出引导卡片而不是空列表
- 备份与恢复：`data/backups/` 保存 `library-时间戳.db`，设置页可一键备份与恢复
- 存储分析：按类型/作者统计体积，同尺寸文件比对前 256KB 哈希找重复，给出可释放空间
- 文案导出：全部作品或单个合集导出 txt（作者 / 标题 / 文案 / 链接）
- 自动连播：播完自动下一条，可在设置页开关（默认开启）
- 搜索历史：设置页可一键清空
- 窗口位置：拖动/缩放后自动保存到 `data/config.json`，下次启动恢复
- 错误日志：统一写入 `data/error.log`，超过 2MB 自动轮转；未捕获的 Promise 异常也会记录
