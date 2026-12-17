# IDY — 抖音作者作品本地播放器

抖音电脑版风格的本地素材播放器，素材目录只读，不污染。

## 当前状态

首个可运行版本已在 `E:\idy` 落地：Electron + SQLite 索引 + 抖音风格 UI。

- 素材扫描：默认 `F:\抖音工具x64\作品\作者作品`，可在设置页改为任意目录（写入 `data/config.json`）；实测 102 位作者 / 54,563 个视频 / 3,061 个图集 / 123 个合集 / 约 402 GB
- 本地库：`E:\idy\data\library.db`（开发版）；安装版在 `%APPDATA%\IDY\data`
- 已实现：推荐/精选网格、作者主页、搜索、全屏播放、图集、小窗、本地评论、点赞/收藏/历史、深浅主题、索引重建
- 增量扫描：按作者目录 mtime 跳过未变化目录，重扫只处理新增/修改/删除的素材
- 封面：优先抖音原封面（`idy://thumb` 首次访问时按 aweme id 拉取详情并缓存），取不到再用 ffmpeg `thumbnail` 滤镜在前 10 秒挑代表帧
- 抖音数据：在隐藏窗口的页内上下文发请求，复用 douyin.com 自己的 cookie/ttwid 签名；`user/profile/other`、`aweme/post` 稳定可用。`aweme/detail` 常被签名拦截，单条刷新已改为「详情 → 作者作品列表逐页回退」，失败会明确提示
- 接口版本：COMMON 参数内置 `19.5.0` 与 `29.1.0` 两套版本，旧版本返回空壳时自动换新版重试
- 作者资料：扫描时读 `作者信息.txt`（SEC_UID / UID / 抖音号 / 作品数 / 获赞 / 粉丝 / 头像地址 / 签名 / 最后作品ID）；没有信息文件的作者用最近作品 id 反查 SEC_UID，头像按需从 CDN 缓存
- 登录：已启用。「我的」页扫码登录后可拉取点赞/收藏/关注；登录态保存在 `persist:douyin` 分区并在启动时自动回灌
- 播放内核：首版 Chromium `<video>`；libmpv 作为后续替换点，接口保持不变

## 采集项目删除规则

- 采集列表或作者项目管理中的「删除选中项目」只停止后续采集，已有作品不进回收站，首页、搜索、作者页、收藏、历史等入口仍可正常播放。
- 「彻底删除项目」只把作者从采集列表和项目管理列表移除，不删除磁盘文件、作品索引、作者资料，也不影响关注页展示；重新添加作者链接或 SEC_UID 可恢复采集。
- 关注作者页的「移除」只隐藏作者集合入口并跳过本地目录扫描，不删除作品；可在作者项目管理的「显示已删除」中恢复。
- 作者项目管理支持新增/导入项目、批量迁移目录、暂停采集、更新原始昵称、查重、恢复采集和导出采集列表。

## 组件完整性与自动修复

- 启动后在后台校验 `mpv.exe` 等运行组件的体积与 SHA256；新版本首次启动、覆盖安装和全新安装都会执行检查。
- 发现组件缺失或哈希不匹配时，自动从国内 GitHub 代理镜像下载固定版本压缩包；下载包和解压文件均通过 SHA256 校验后才安装到 `data/components/`，不替换系统 PATH 中的 mpv。
- 设置 → 通用中可查看播放内核状态，也可手动点「校验并修复」。修复完成后重新播放或重启应用生效。
- 可用 `IDY_MPV` 指定自定义 mpv 路径，用 `IDY_MPV_URLS` 追加私有下载镜像（多个地址用分号分隔）。

## 界面与稳定性

- 桌面图标、窗口、托盘和应用内标识已统一为黑底白字的抖音风格。
- 列表分页、快速切页、播放器进度恢复、时间轴预览、评论弹窗、拖拽导入、回收站操作和异步回填均做过竞态与失败提示修复。
- 采集启动、批量删除和运行中目录迁移增加重入/任务状态保护，避免连点和采集运行时误操作。

## 开发

```powershell
cd E:\idy
npm start          # 启动桌面版
npm run scan       # 增量扫描（只处理变化目录）
npm run scan:full  # 全量重建索引
npm run lint       # 全部 JS 语法检查
npm test           # 单元测试（node:test）
npm run dist       # 生成 Windows 安装包到 release\
```

安装包：`release\IDY Setup 0.2.0.exe`，安装时可自选目录，桌面/开始菜单快捷方式为“IDY 抖音本地版”。

## 目录

| 路径 | 用途 |
|---|---|
| `PRD.md` | 当前有效需求文档 v4.1 |
| `docs/TECH-DESIGN.md` | 技术设计 v1.1 |
| `prototype-v2/` | 第二版单页原型 + 截图（仅供比对） |
| `src/main/` | 主进程：窗口、`idy://` 协议、IPC、扫描、配置、日志 |
| `src/renderer/` | 渲染层：抖音风 UI、虚拟网格、播放器、小窗 |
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

## 抖音接口矩阵（自检结果）

隐藏窗口页内 fetch 方式验证：所有接口共用 `persist:douyin` 会话，设置页「抖音接口自检」可一键复跑。

| 接口 | 路径 | 状态 | 说明 |
| --- | --- | --- | --- |
| 用户资料 | `/aweme/v1/web/user/profile/other/` | 可用 | 昵称/签名/作品数/获赞/粉丝/关注/抖音号/头像 |
| 作品列表 | `/aweme/v1/web/aweme/post/` | 可用 | 每页 8~18 条，带封面/时长/统计/`mix_info` |
| 作品详情 | `/aweme/v1/web/aweme/detail/` | 不稳定 | 常被签名拦截返回空体；单条刷新已加作品列表回退 |
| 评论列表 | `/aweme/v1/web/comment/list/` | 可用 | 含作者/点赞/回复数，示例作品 2056 条 |
| 相关推荐 | `/aweme/v1/web/aweme/related/` | 可用 | 每页 10 条 |
| 合集列表 | `/aweme/v1/web/mix/aweme/` | 可用 | 需 `mix_id`，可取自 post 返回的 `mix_info.mix_id` |
| 热搜榜 | `/aweme/v1/web/hot/search/list/` | 可用 | 30 条，含热度值 |
| 搜索 | `/aweme/v1/web/general/search/single/` | 需登录 | 未登录返回 `status_code=2483`「请先登录，再继续搜索吧」 |
| 我的资料 | `/aweme/v1/web/user/profile/self/` | 需登录 | 已实现，登录后自动可用 |
| 我的点赞 | `/aweme/v1/web/aweme/favorite/` | 需登录 | 已实现，返回 aweme 列表 |
| 我的收藏 | `/aweme/v1/web/listcollection/` | 需登录 | 已实现，返回 aweme 列表 |
| 我的关注 | `/aweme/v1/web/user/following/list/` | 需登录 | 已实现，返回用户列表 |
| 我的粉丝 | `/aweme/v1/web/user/follower/list/` | 需登录 | 已实现，返回用户列表 |

登录：`我的`页点「登录」弹出 520×760 窗口，加载 douyin.com 后自动唤出扫码弹窗，主进程轮询 `sessionid` cookie，命中即关闭并在页面显示真实昵称与喜欢/关注/粉丝数。登录态与隐藏数据窗口共用 `persist:douyin`，个人接口随即可用。

不走隐藏窗口的替代方案已验证失败：主进程 `session.fetch` 直连返回 `403 Blocked by ArgusSecurityPlugin Uifid Not Found`（`uifid` 由站点 JS 注入，无法自行构造），因此接口层必须保留页内 fetch。

## 已知坑：bitbrowser:// 协议弹窗

抖音网页脚本会周期性把页面跳到 `bitbrowser://cc`（指纹浏览器探测/唤起）。普通 Chrome 静默丢弃，Electron 会转给 Windows ShellExecute，系统在无 handler 时弹出「获取打开此'bitbrowser'链接的应用」。

修法：`main.js` 里对所有 webContents 拦截非 http(s)/file/idy 协议的 `will-navigate`、`will-frame-navigate`、`setWindowOpenHandler`，命中写 `data/nav-block.log`。系统侧可另加静默 handler（`tools/bbhook.vbs`）兜住其它程序，不需要时 `Remove-Item 'HKCU:\Software\Classes\bitbrowser' -Recurse` 删除。

## 作者资料采集（2026-12-05）

设置页「作者资料采集 · 采集/更新」会按 SEC_UID 拉 `user/profile/other`，补齐头像（下载缓存到 `data/cache/avatars`）、简介、抖音号、UID、作品数/获赞/粉丝/关注；缺失 SEC_UID 的作者用最近 5 条本地作品的 aweme id 逐条反查，私密/已删作品拿不到就跳过。

作者姓名永远保持本地目录名：`author.name` 只由扫描写入，抖音改名只更新 `dy_nickname`，作者页标题显示原姓名，副行写「抖音当前昵称：xxx」。

当前覆盖：100/102 位作者有头像文件；置顶数据覆盖 100/102 位，共 187 条置顶作品（其中 8 条因本地未下载无法标记，明细见 `data/pins-missing.json`）。

剩下 2 位（我是一只小小七 / 马思雨大美女）作品全部是「因作品权限设置，暂时无法查看」，作品详情接口、作品页 SSR、昵称搜索都无法定位账号，公开渠道拿不到身份信息。可在「设置 → 账号修复中心」手动粘贴主页链接，或搜索候选账号人工确认后再补头像和置顶。

命令行批量补齐：`electron tools/sync-pins-cli.js all`（参数 `probe` / `pins` / `avatars` / `all`，环境变量 `PIN_DELAY` 控制作者间隔，`PIN_FORCE=0` 只补未同步作者）。

## 数据维护与新能力（2026-12-06）

- 增量扫描：按作者目录 mtime 跳过未变化目录；`npm run scan` 默认增量，`npm run scan:full` 全量重建；设置页对应「增量更新 / 全量重建」
- 账号修复中心：设置页 → 账号修复中心，集中列出缺 SEC_UID / 缺头像 / 置顶未同步的作者，可粘贴主页链接、搜索候选账号人工确认，并列出本地缺失的置顶作品（打开原片 / 复制链接）
- 素材根目录：设置页可选择任意目录，目录不可读时首页给出引导卡片而不是空列表
- 备份与恢复：`data/backups/` 保存 `library-时间戳.db`，设置页可一键备份与恢复
- 存储分析：按类型/作者统计体积，同尺寸文件比对前 256KB 哈希找重复，给出可释放空间
- 文案导出：全部作品或单个合集导出 txt（作者 / 标题 / 文案 / 链接）
- 自动连播：播完自动下一条，可在设置页开关（默认开启）
- 搜索历史：设置页可一键清空
- 窗口位置：拖动/缩放后自动保存到 `data/config.json`，下次启动恢复
- 错误日志：统一写入 `data/error.log`，超过 2MB 自动轮转；未捕获的 Promise 异常也会记录
