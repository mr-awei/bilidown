'use strict';

// 收藏、历史、设置、素材源
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
async function renderFavs() {
  const epoch = ROUTE_EPOCH;
  if (paged) { paged.destroy(); paged = null; }
  pageQueue = [];
  const page = $('#page');
  const head = await window.idy.favs(0, 1).catch(() => ({ total: 0 }));
  if (!routeAlive(epoch)) return;
  page.innerHTML = pageShell('收藏', '本地收藏 · 播放页点收藏即可加入', `<span class="muted">${fmtCount(head.total || 0)} 条</span>`) +
    `<div class="vwrap"><div class="grid" id="favGrid"></div></div>`;
  paged = new PagedList(page, $('#favGrid'), (o, l) => window.idy.favs(o, l),
    (arr) => (arr.length ? arr.map(cardHTML).join('')
      : '<div class="empty" style="grid-column:1/-1"><div class="big">♡</div>还没有收藏，去视频页点星号</div>'),
    { onItems: (arr) => pageQueue.push(...arr) });
}

async function renderHistory() {
  const epoch = ROUTE_EPOCH;
  if (paged) { paged.destroy(); paged = null; }
  pageQueue = [];
  const page = $('#page');
  const head = await window.idy.history(0, 1).catch(() => ({ total: 0 }));
  if (!routeAlive(epoch)) return;
  page.innerHTML = pageShell('观看历史', '本地进度记忆 · 可单条删除', `<span class="muted">${fmtCount(head.total || 0)} 条</span><button class="btn sm ghost" id="histClearAll">清空全部</button>`) +
    `<div class="vwrap"><div id="histList"></div></div>`;
  const row = (w) => `<div class="panel-row" style="cursor:pointer" data-work="${w.id}">
      <div style="width:72px;height:96px;border-radius:5px;overflow:hidden;background:var(--card);flex:0 0 72px"><img src="idy://thumb/${w.id}" style="width:100%;height:100%;object-fit:cover" onerror="this.style.display='none'"></div>
      <div style="flex:1;min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(w.title || w.desc || w.filename || '未命名视频')}</div>
      <div class="muted" style="font-size:12px;margin-top:4px">${esc(w.author)} · ${fmtTime(w.posMs / 1000)} / ${fmtTime(w.durMs / 1000)}</div></div>
      <button class="btn sm" data-hist-play="${w.id}">继续播放</button>
      <button class="btn sm ghost" data-hist-del="${w.id}" title="从历史中删除">✕</button></div>`;
  paged = new PagedList(page, $('#histList'), (o, l) => window.idy.history(o, l),
    (arr) => (arr.length ? arr.map(row).join('') : '<div class="empty"><div class="big">◷</div>暂无观看记录</div>'),
    { onItems: (arr) => pageQueue.push(...arr) });
  $('#histList').onclick = async (e) => {
    const del = e.target.closest('[data-hist-del]');
    if (del) {
      e.stopPropagation();
      const r = await window.idy.historyRemove(del.dataset.histDel).catch((err) => ({ error: err.message }));
      if (!routeAlive(epoch)) return;
      if (r && r.error) return toast('删除失败：' + r.error);
      toast('已从历史中删除');
      renderHistory();
      return;
    }
    const play = e.target.closest('[data-hist-play]');
    if (play) { e.stopPropagation(); openWork(play.dataset.histPlay); return; }
  };
  if ($('#histClearAll')) $('#histClearAll').onclick = async () => {
    if (!confirm('清空全部观看记录？（素材文件不受影响）')) return;
    const r = await window.idy.historyClear().catch((err) => ({ error: err.message }));
    if (!routeAlive(epoch)) return;
    if (r && r.error) return toast('清空失败：' + r.error);
    toast('观看历史已清空');
    renderHistory();
  };
}

// 设置页当前分组（采集页「采集设置」按钮会先把它设成 collect 再跳过来）
let settingsSec = 'look';
const hexRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
};
const applyAccent = (c) => {
  const root = document.documentElement;
  if (c) { root.style.setProperty('--red', c); const rgb = hexRgb(c); if (rgb) root.style.setProperty('--red-rgb', rgb); }
  else { root.style.removeProperty('--red'); root.style.removeProperty('--red-rgb'); }
};
async function renderSettings() {
  const epoch = ROUTE_EPOCH;
  const s = STATE.stats;
  const dy = await window.idy.dyStatus().catch(() => ({ loggedIn: false, syncedAt: 0, authors: 0 }));
  const cs = await window.idy.collectSettings().catch(() => ({}));
  const accInfo = await window.idy.dyAccounts().catch(() => ({ accounts: [], current: '' }));
  const trayCfg = await window.idy.trayGet().catch(() => ({ onClose: true, onMin: false, available: false }));
  const compState = await window.idy.components.status().catch(() => null);
  if (!routeAlive(epoch)) return;   // 加载期间已切到别的页面，不能把新页面盖掉
  const trayState = { onClose: trayCfg.onClose !== false, onMin: trayCfg.onMin === true };
  const ck = (k) => (cs[k] ? 'checked' : '');
  const mi = window.idy.mpv.infoSync();
  const engine = mi && mi.available
    ? `libmpv · ${String(mi.bin || 'mpv.exe').split(/[\\/]/).pop()}`
    : 'Chromium 原生 video（libmpv 不可用）';
  const mpvComp = compState?.results?.find((x) => x.id === 'mpv');
  const compText = {
    ok: '<span class="pill ok">完整</span>',
    external: '<span class="pill ok">系统版本</span>',
    missing: '<span class="pill bad">缺失</span>',
    corrupt: '<span class="pill bad">损坏</span>',
  }[mpvComp?.status] || '<span class="pill">未校验</span>';
  const appVersion = compState?.appVersion || '未知';
  const dark = document.documentElement.dataset.theme === 'dark';
  const sw = (id, on) => `<button class="switch ${on ? 'on' : ''}" id="${id}" type="button" role="switch" aria-checked="${on ? 'true' : 'false'}"><i></i></button>`;
  const setSw = (sel, on) => { const el = $(sel); if (el) { el.classList.toggle('on', !!on); el.setAttribute('aria-checked', on ? 'true' : 'false'); } };
  const sec = (k, title, sub, body) => `<section class="${settingsSec === k ? 'set-sec' : 'set-sec hidden'}" data-sec="${k}">
      <div class="set-sec-head"><h3>${title}</h3><p>${sub}</p></div>${body}</section>`;
  const nav = [
    ['look', '通用', '◐'], ['data', '素材与索引', '▤'], ['collect', '采集设置', '⇩'],
    ['dy', 'B站与UP主', '◎'], ['store', '存储与备份', '◫'], ['adv', '维护与诊断', '☰']
  ];
  $('#page').innerHTML = pageShell('设置', '按用途分组，改动即时生效', '') + `<div class="pg">
    <div class="set-layout">
      <aside class="set-nav" id="setNav">${nav.map(([k, t, ic]) => `<button data-sec-btn="${k}" class="${settingsSec === k ? 'on' : ''}"><span class="ic">${ic}</span>${t}</button>`).join('')}</aside>
      <div class="set-pane">
      ${sec('look', '通用', '外观与播放偏好', `
        <div class="set-group-t">外观</div>
        <div class="panel">
          <div class="panel-row"><span class="k">主题<small>深色 / 浅色</small></span><span class="v" id="themeVal">${dark ? '深色' : '浅色'}</span><span class="acts">${sw('themeRow', dark)}</span></div>
        </div>
        <div class="set-group-t">播放</div>
        <div class="panel">
          <div class="panel-row"><span class="k">自动连播<small>播完自动下一条</small></span><span class="v" id="autoPlayVal">--</span><span class="acts">${sw('autoPlayBtn', AUTOPLAY)}</span></div>
          <div class="panel-row"><span class="k">关闭窗口时<small>关闭按钮不退出，隐藏到系统托盘继续后台采集/下载</small></span><span class="v" id="trayCloseVal">${trayState.onClose ? '隐藏到托盘' : '退出程序'}</span><span class="acts">${sw('trayCloseSw', trayState.onClose)}</span></div>
          <div class="panel-row"><span class="k">最小化时<small>点最小化按钮时隐藏到系统托盘</small></span><span class="v" id="trayMinVal">${trayState.onMin ? '隐藏到托盘' : '最小化到任务栏'}</span><span class="acts">${sw('trayMinSw', trayState.onMin)}</span></div>
          <div class="panel-row"><span class="k">系统托盘<small>托盘图标常驻；单击恢复主界面，右键可打开各页面或退出 bilidown</small></span><span class="v">${trayCfg.available === false ? '<span class="pill bad">未就绪</span>' : '<span class="pill ok">常驻中</span>'}<span class="muted">退出请用托盘右键菜单（或关闭「关闭窗口时」后点关闭）</span></span></div>
          <div class="panel-row"><span class="k">快捷键<small>可自定义，按 ? 随时查看</small></span><span class="v muted">播放器快捷键</span><span class="acts"><button class="btn sm ghost" id="shortcutBtn">打开面板</button></span></div>
          <div class="panel-row"><span class="k">播放内核<small>缺失或损坏时自动从国内镜像修复</small></span><span class="v" id="compVal">${compText}<span class="muted">${esc(engine)}</span></span><span class="acts"><button class="btn sm ghost" id="compCheckBtn">校验并修复</button></span></div>
          <div class="panel-row"><span class="k">版本</span><span class="v muted">${esc(appVersion)}</span></div>
        </div>`)}
      ${sec('data', '素材与索引', '素材根目录、索引扫描与文件监听', `
        <div class="set-group-t">素材目录</div>
        <div class="panel">
          <div class="panel-row"><span class="k">素材根目录<small>只读扫描，不修改原素材</small></span><span class="v"><span class="path">${esc(STATE.sourceRoot || '未设置')}</span>${s.rootExists === false ? '<span class="pill bad">不可读</span>' : '<span class="pill ok">可读</span>'}</span><span class="acts"><button class="btn sm" id="rootBtn">选择目录</button></span></div>
          <div class="panel-row"><span class="k">数据目录<small>数据库 / 缓存 / 备份</small></span><span class="v"><span class="path">${esc(STATE.dataDir)}</span></span><span class="acts"><button class="btn sm ghost" id="dataDirBtn">打开</button></span></div>
          <div class="panel-row"><span class="k">数据库</span><span class="v"><span class="path">${esc(s.dbPath || '')}</span></span></div>
          <div class="panel-row"><span class="k">索引概况</span><span class="v">${s.authors} 位UP主 · ${fmtCount(s.works)} 视频 · ${s.mixes} 合集 · 素材 ${fmtBytes(s.bytes || 0)}</span></div>
        </div>
        <div class="set-group-t">扫描与监听</div>
        <div class="panel">
          <div class="panel-row"><span class="k">扫描进度</span><span class="v" id="scanProgVal">空闲</span><span class="acts"><button class="btn sm" id="scanIncBtn">增量更新</button><button class="btn sm ghost" id="rebuildBtn">全量重建</button><button class="btn sm ghost hidden" id="scanCancelBtn">取消扫描</button></span></div>
          <div class="panel-row"><span class="k">文件对账<small>资源管理器删除或移动后，隐藏失效视频；切回窗口也会自动校对</small></span><span class="v" id="reconcileVal">${s.missing ? `${fmtCount(s.missing)} 条失效已隐藏` : '无失效记录'}${s.lastReconcile ? ` · 上次 ${new Date(s.lastReconcile).toLocaleString()}` : ''}</span><span class="acts"><button class="btn sm ghost" id="reconcileBtn">刷新文件状态</button></span></div>
          <div class="panel-row"><span class="k">自动重扫<small>每 30 分钟增量检查新文件</small></span><span class="v" id="autoVal">--</span><span class="acts">${sw('autoBtn', false)}</span></div>
          <div class="panel-row"><span class="k">文件监听<small>素材变化后 2.5 秒内增量入库</small></span><span class="v" id="watchVal">--</span><span class="acts">${sw('watchBtn', false)}</span></div>
          <div class="panel-row"><span class="k">缩略图预热<small>给缺封面的视频补抽帧封面</small></span><span class="v" id="thumbVal">未运行</span><span class="acts"><button class="btn sm ghost" id="thumbBtn">开始预热</button><button class="btn sm ghost hidden" id="thumbStopBtn">停止</button></span></div>
          <div class="panel-row"><span class="k">补齐官方封面<small>抓取 UP 主上传的 B 站封面，替换抽帧缩略图；按作者分页批量匹配，漏掉的逐条兜底</small></span><span class="v" id="coverFillVal">检查中…</span><span class="acts"><button class="btn sm" id="coverFillBtn">补齐封面</button><button class="btn sm ghost hidden" id="coverFillStopBtn">停止</button></span></div>
          <div class="panel-row"><span class="k">数据目录迁移<small>整体搬到别的盘，完成后自动重启</small></span><span class="v muted">数据库 / 缓存 / 备份会一起复制</span><span class="acts"><button class="btn sm ghost" id="migrateBtn">迁移</button></span></div>
        </div>`)}
      ${sec('collect', '采集设置', '批量采集UP主视频时的范围、保存方式与节奏', `
        <div class="set-group-t">采集范围</div>
        <div class="panel">
          <div class="panel-row"><span class="k">每位UP主最多新采<small>已下载的不计数，0 = 不限</small></span><span class="v"><input id="csMaxNew" type="number" min="0" step="1" value="${Number(cs.maxNew) || 0}" style="width:90px"><span class="muted">条</span></span></div>
          <div class="panel-row"><span class="k">发布时间范围<small>留空不限 · 翻到起始日期之前自动停</small></span><span class="v"><input id="csStart" type="date" value="${esc(cs.startDate || '')}"><span class="muted">至</span><input id="csEnd" type="date" value="${esc(cs.endDate || '')}"></span></div>
          <div class="panel-row"><span class="k">视频最长时长<small>0 = 不限</small></span><span class="v"><input id="csMaxDur" type="number" min="0" value="${Number(cs.maxDur) || 0}" style="width:90px"><span class="muted">秒</span></span></div>
        </div>
        <div class="set-group-t">内容过滤</div>
        <div class="panel">
          <div class="panel-row"><span class="k">最低点赞数<small>低于该点赞数的视频跳过，0 = 不限</small></span><span class="v"><input id="csMinLikes" type="number" min="0" step="100" value="${Number(cs.minLikes) || 0}" style="width:100px"><span class="muted">赞</span></span></div>
<div class="panel-row"><span class="k">最低播放量<small>低于该播放量的视频跳过，0 = 不限</small></span><span class="v"><input id="csMinPlays" type="number" min="0" step="1000" value="${Number(cs.minPlays) || 0}" style="width:110px"><span class="muted">播放</span></span></div>
          <div class="panel-row"><span class="k">标题排除关键词<small>标题里含任一关键词就跳过，多个用逗号或空格分隔</small></span><span class="v"><input id="csExWords" value="${esc(cs.excludeWords || '')}" placeholder="例如：广告, 直播预告" style="width:240px"></span></div>
          <div class="panel-row"><span class="k">置顶视频</span><span class="v"><label><input id="csSkipTop" type="checkbox" ${ck('skipTop')}> 跳过置顶视频（不下载）</label></span></div>
        </div>
        <div class="set-group-t">保存与命名</div>
        <div class="panel">
          <div class="panel-row"><span class="k">目录结构</span><span class="v"><label><input id="csByYear" type="checkbox" ${ck('byYear')}> 分年度（2026年）</label><label><input id="csByQuarter" type="checkbox" ${ck('byQuarter')}> 分季度（第4季度）</label><span class="muted">存进UP主现有目录</span></span></div>
          <div class="panel-row"><span class="k">附加保存</span><span class="v"><label><input id="csSetTime" type="checkbox" ${ck('setFileTime')}> 文件时间 = 发布时间</label></span></div>
          <div class="panel-row"><span class="k">文件名模板</span><span class="v"><input id="csTpl" value="${esc(cs.tpl || '%ID_%Desc')}" style="width:210px"><span class="muted">标题保留</span><input id="csDescLen" type="number" min="0" max="200" value="${cs.descLen === undefined ? 88 : Number(cs.descLen) || 0}" style="width:70px"><span class="muted">字</span></span></div>
        </div>
        <div class="set-group-t">画质与媒体</div>
        <div class="panel">
          <div class="panel-row"><span class="k">默认清晰度<small>默认 8K/最高，按账号权限自动降级；1080P+/4K/HDR/杜比/8K 需有效大会员，非会员 B 站只下发 1080P</small></span><span class="v"><select class="ipt" id="csQuality">
            <option value="127">8K / 最高（默认）</option><option value="126">杜比视界</option><option value="125">HDR 真彩</option><option value="120">4K 超清</option><option value="116">1080P 60帧</option><option value="112">1080P+ 高码率</option><option value="80">1080P 高清</option><option value="64">720P</option><option value="32">480P</option>
          </select></span></div>
          <div class="panel-row"><span class="k">编码优先级<small>同分辨率下优先选择的编码</small></span><span class="v"><select class="ipt" id="csCodec"><option value="avc">AVC / H.264（兼容最好）</option><option value="hevc">HEVC / H.265</option><option value="av1">AV1</option></select></span></div>
          <div class="panel-row"><span class="k">下载内容<small>全量=音视频；也可只下视频、音频或封面</small></span><span class="v"><select class="ipt" id="csMediaMode"><option value="all">视频 + 音频（完整 MP4）</option><option value="video">仅视频（无音轨）</option><option value="audio">仅音频（M4A）</option><option value="cover">仅封面（JPG）</option></select></span></div>
          <div class="panel-row"><span class="k">音频优先级<small>同视频下优先选择的音轨；Hi-Res / 杜比失败自动回退 AAC</small></span><span class="v"><select class="ipt" id="csAudioPrefer"><option value="aac">AAC（兼容最好）</option><option value="hires">Hi-Res 无损（FLAC）</option><option value="dolby">杜比全景声（EC-3）</option></select></span></div>
<div class="panel-row"><span class="k">封面处理<small>缓存不落素材目录；嵌入会把封面写入 MP4</small></span><span class="v"><select class="ipt" id="csCoverMode"><option value="none">不保存</option><option value="cache">仅缓存（列表缩略图）</option><option value="save">保存原图到视频旁</option><option value="embed">保存并嵌入视频</option></select></span></div>
        </div>
        <div class="set-group-t">附加内容</div>
        <div class="panel">
          <div class="panel-row"><span class="k">字幕下载<small>拉取 CC / AI 字幕并转换格式</small></span><span class="v"><label><input id="csSubtitles" type="checkbox" ${ck('subtitles')}> 下载字幕</label><select class="ipt" id="csSubFormat"><option value="srt">SRT</option><option value="ass">ASS</option><option value="lrc">LRC</option><option value="txt">TXT</option><option value="json">JSON</option></select></span></div>
          <div class="panel-row"><span class="k">弹幕下载<small>保存 B 站弹幕并支持转 ASS / JSON</small></span><span class="v"><label><input id="csDanmaku" type="checkbox" ${ck('danmaku')}> 下载弹幕</label><select class="ipt" id="csDmFormat"><option value="xml">XML</option><option value="ass">ASS</option><option value="json">JSON</option></select></span></div>
          <div class="panel-row"><span class="k">弹幕样式<small>ASS 弹幕的字体 / 字号 / 透明度 / 颜色 / 显示区域（垂直占比）</small></span><span class="v"><input id="csDmFont" value="${esc(cs.dmFont || 'Microsoft YaHei')}" placeholder="Microsoft YaHei" style="width:130px"><input id="csDmFontSize" type="number" min="14" max="96" value="${Number(cs.dmFontSize) || 36}" style="width:60px"><span class="muted">号</span><input id="csDmOpacity" type="number" min="0" max="100" value="${cs.dmOpacity === undefined ? 85 : Number(cs.dmOpacity)}" style="width:60px"><span class="muted">%</span><input id="csDmArea" type="number" min="20" max="100" value="${Number(cs.dmArea) || 100}" style="width:60px"><span class="muted">%区域</span><input id="csDmColor" type="color" value="${esc(cs.dmColor || '#ffffff')}"></span></div>
          <div class="panel-row"><span class="k">章节与元数据<small>章节写入 MP4；NFO 供 Kodi / Jellyfin / Emby 刮削</small></span><span class="v"><label><input id="csChapters" type="checkbox" ${ck('chapters')}> 章节信息</label><label><input id="csNfo" type="checkbox" ${ck('nfo')}> NFO 元数据</label></span></div>
        </div>
        <div class="set-group-t">网络与限速</div>
        <div class="panel">
          <div class="panel-row"><span class="k">外置 aria2c<small>aria2c.exe 路径，留空用内置单流下载（支持断点续传）；填了则用多连接下载，失败自动回退内置下载</small></span><span class="v"><input id="csAria2" value="${esc(cs.aria2c || '')}" placeholder="留空或 D:\aria2\aria2c.exe" style="width:240px"></span></div>
<div class="panel-row"><span class="k">取流接口<small>Web 失败会自动回退；TV / APP / 国际版按需选择</small></span><span class="v"><select class="ipt" id="csApiMode"><option value="web">Web（默认）</option><option value="tv">TV 接口</option><option value="app">APP 接口</option><option value="intl">国际版接口（仅境外IP）</option></select></span></div>
          <div class="panel-row"><span class="k">自定义播放参数<small>追加到 playurl 请求，格式 k=v&k2=v2，最多 12 项</small></span><span class="v"><input id="csPlayExtra" value="${esc(cs.playExtra || '')}" placeholder="try_look=1&platform=pc" style="width:240px"></span></div>
          <div class="panel-row"><span class="k">单任务限速<small>KB/s，0 = 不限速</small></span><span class="v"><input id="csSpeedLimit" type="number" min="0" max="204800" step="128" value="${Number(cs.speedLimitKB) || 0}" style="width:100px"><span class="muted">KB/s</span></span></div>
          <div class="panel-row"><span class="k">代理设置<small>支持 http:// 或 https://（可带账号密码），留空=直连；同时作用于接口、下载与播放器</small></span><span class="v"><input id="csProxy" value="${esc(cs.proxy || '')}" placeholder="http://127.0.0.1:7890" style="width:240px"></span></div>
<div class="panel-row"><span class="k">自定义 User-Agent<small>留空使用内置 Chrome UA；修改后对接口、下载与登录窗口生效</small></span><span class="v"><input id="csUA" value="${esc(cs.userAgent || '')}" placeholder="留空 = 默认 UA" style="width:260px"></span></div>
        </div>
        <div class="set-group-t">节奏与去重</div>
        <div class="panel">
          <div class="panel-row"><span class="k">请求间隔<small>越大越慢越稳，建议 ≥1200 毫秒</small></span><span class="v"><input id="csGap" type="number" min="300" max="8000" step="100" value="${Number(cs.gap) || 1200}" style="width:90px"><span class="muted">毫秒</span></span></div>
          <div class="panel-row"><span class="k">每位UP主最多翻页<small>0 = 不限制；日常增量通常追到已下载页即停</small></span><span class="v"><input id="csMaxPages" type="number" min="0" max="100000" step="1" value="${Number(cs.maxPages) || 0}" style="width:90px"><span class="muted">页（约 18 条/页）</span></span></div>
          <div class="panel-row"><span class="k">下载失败重试<small>网络抖动时单条重试次数</small></span><span class="v"><input id="csRetries" type="number" min="1" max="8" step="1" value="${Number(cs.retries) || 3}" style="width:70px"><span class="muted">次</span></span></div>
            <div class="panel-row"><span class="k">同时采集UP主数<small>默认 3 个UP主并行采集；遇到风控/连续失败自动降并发，稳定后自动回升</small></span><span class="v"><input id="csConcurrency" type="number" min="1" max="8" step="1" value="${Number(cs.concurrency) || 3}" style="width:70px"><span class="muted">个（动态调整范围 1～max(设定,5)）</span></span></div>
          <div class="panel-row"><span class="k">去重与翻页</span><span class="v"><label><input id="csSkip" type="checkbox" ${ck('skipExisting')}> 已下载跳过</label><label><input id="csForce" type="checkbox" ${ck('forceAll')}> 日常也全量翻页（慢、风控风险高）</label></span></div>
          <div class="set-foot">模板标签：%ID %Desc %Author %Date %Year %Month %Day %Time %Ratio %Digg %Comment %Collect %Share · 分年/季目录：UP主/2026年/第4季度/BV号_标题.mp4 · 改动即保存，采集页生效</div>
        </div>`)}
      ${sec('dy', 'B站与UP主', '账号登录、UP主资料、置顶补齐与接口自检', `
        <div class="set-group-t">账号与同步</div>
        <div class="panel">
          <div class="panel-row"><span class="k">账号登录<small>登录窗内支持扫码 / 密码登录；也可用 Cookie 快速切换账号</small></span><span class="v">${dy.loggedIn ? '<span class="pill ok">已登录</span><span class="muted">可拉取关注 / 收藏 / 稍后再看 / 历史</span>' : '<span class="pill">未登录</span><span class="muted">不登录也能同步UP主公开数据</span>'}</span><span class="acts"><button class="btn sm ghost" id="setCookieExport">导出 Cookie</button><button class="btn sm ghost" id="setCookieImport">从剪贴板导入</button><button class="btn sm ghost" id="setLogin">${dy.loggedIn ? '退出登录' : '登录B站'}</button></span></div>
          <div class="panel-row"><span class="k">多账号切换<small>登录不同账号后自动保存 Cookie 快照，点击账号即可切换</small></span><span class="v" style="flex-wrap:wrap">${(accInfo.accounts && accInfo.accounts.length) ? accInfo.accounts.map((a) => `<span style="display:inline-flex;gap:4px;align-items:center;margin:2px"><button class="btn sm ${a.uid === accInfo.current ? '' : 'ghost'}" data-acc-switch="${esc(a.uid)}" title="UID ${esc(a.uid)}">${esc(a.nickname || a.uid)}${a.uid === accInfo.current ? '（当前）' : ''}</button><button class="btn sm ghost" data-acc-del="${esc(a.uid)}" title="删除快照">×</button></span>`).join('') : '<span class="muted">暂无快照：登录后自动保存</span>'}</span></div>
          <div class="panel-row"><span class="k">UP主资料采集<small>头像 / 简介 / B站号按需补齐</small></span><span class="v" id="setDyVal">${dy.syncedAt ? '上次采集 ' + new Date(dy.syncedAt).toLocaleString() : '尚未采集'}</span><span class="acts"><button class="btn sm" id="dySyncAll">采集/更新</button><button class="btn sm ghost hidden" id="dyStop">停止</button></span></div>
          <div class="panel-row"><span class="k">自动追更下载<small>检查关注UP主更新时自动下新视频（最多 5 条/UP主）</small></span><span class="v" id="autoDlVal">--</span><span class="acts">${sw('autoDlBtn', false)}</span></div>
        </div>
        <div class="set-group-t">UP主内容</div>
        <div class="panel">
          <div class="panel-row"><span class="k">UP主置顶补齐<small>慢速逐位UP主拉取，失败会给出原因</small></span><span class="v" id="pinsVal">等待操作</span><span class="acts"><button class="btn sm" id="pinsBtn">补齐置顶</button><button class="btn sm ghost hidden" id="pinsStop">停止</button><button class="btn sm ghost" id="pinsBulk">批量粘链接</button></span></div>
          <div class="panel-row"><span class="k">UP主资料修复<small>缺 MID / 缺头像 / 置顶未同步，集中处理</small></span><span class="v muted">按 UP主 列出问题并给出修复动作</span><span class="acts"><button class="btn sm ghost" id="repairBtn">打开</button></span></div>
        </div>
        <div class="set-group-t">接口诊断</div>
        <div class="panel">
          <div class="panel-row"><span class="k">B站通道</span><span class="v" id="dyStateVal">--</span><span class="acts"><button class="btn sm ghost" id="dyStateBtn">刷新</button></span></div>
          <div class="panel-row"><span class="k">B站接口自检<small>逐项请求核心接口，定位哪一项不可用</small></span><span class="v" id="probeVal">未检测</span><span class="acts"><button class="btn sm" id="probeBtn">开始检测</button></span></div>
          <div id="probeList" class="panel-bd" style="padding-top:0"></div>
        </div>`)}
      ${sec('store', '存储与备份', '空间分析、缓存、备份恢复与导出', `
        <div class="set-group-t">空间与缓存</div>
        <div class="panel">
          <div class="panel-row"><span class="k">存储分析<small>按UP主 / 类型统计，精确重复与视频指纹查重</small></span><span class="v muted">含深度查重与可释放空间</span><span class="acts"><button class="btn sm" id="storageBtn">查看</button></span></div>
          <div class="panel-row"><span class="k">缓存管理</span><span class="v" id="cacheVal">--</span><span class="acts"><button class="btn sm ghost" id="cacheRefresh">刷新</button></span></div>
          <div class="panel-row"><span class="k">清理缓存<small>可重新生成，不影响素材文件</small></span><span class="v"></span><span class="acts">
            <button class="btn sm ghost" data-cache="thumbs">缩略图</button>
            <button class="btn sm ghost" data-cache="avatars">头像</button>
            <button class="btn sm ghost" data-cache="transcode">转码</button></span></div>
        </div>
        <div class="set-group-t">备份与恢复</div>
        <div class="panel">
          <div class="panel-row"><span class="k">备份与恢复<small>备份整个数据库，可按表回滚</small></span><span class="v" id="backupVal">--</span><span class="acts"><button class="btn sm" id="backupBtn">立即备份</button><button class="btn sm ghost" id="restoreBtn">恢复</button><button class="btn sm ghost" id="backupTimeline">时间线</button></span></div>
          <div id="backupList" class="panel-bd" style="padding-top:0"></div>
          <div class="panel-row"><span class="k">自动备份<small>空闲时按间隔自动备份，保留指定份数</small></span><span class="v" id="autoBackupVal">--</span><span class="acts">${sw('autoBackupBtn', false)}</span></div>
          <div class="panel-row"><span class="k">备份间隔与保留<small>改完立即生效</small></span><span class="v"><select class="ipt" id="backupHours"><option value="6">每 6 小时</option><option value="24">每天</option><option value="72">每 3 天</option><option value="168">每周</option></select><select class="ipt" id="backupKeep"><option value="5">保留 5 份</option><option value="10">保留 10 份</option><option value="20">保留 20 份</option></select></span></div>
        </div>
        <div class="set-group-t">导出与清理</div>
        <div class="panel">
          <div class="panel-row"><span class="k">回收站</span><span class="v" id="trashVal">--</span><span class="acts"><button class="btn sm ghost" id="trashBtn">打开</button></span></div>
          <div class="panel-row"><span class="k">标题导出</span><span class="v muted">导出全部视频的标题与B站链接</span><span class="acts"><button class="btn sm ghost" id="exportDescBtn">导出</button></span></div>
          <div class="panel-row"><span class="k">导出 CSV</span><span class="v muted">视频 / UP主 / 观看记录</span><span class="acts"><button class="btn sm ghost" data-csv="works">视频</button><button class="btn sm ghost" data-csv="authors">UP主</button><button class="btn sm ghost" data-csv="watch">观看</button></span></div>
          <div class="panel-row"><span class="k">搜索历史</span><span class="v" id="histVal">--</span><span class="acts"><button class="btn sm ghost" id="histClear">清空</button></span></div>
        </div>`)}
      ${sec('adv', '维护与诊断', '体检、任务、日志与运行错误', `
        <div class="set-group-t">维护入口</div>
        <div class="panel">
          <div class="panel-row"><span class="k">数据体检<small>索引 / 缓存 / 日志一次检查，给出修复建议</small></span><span class="v muted">发现问题可直接修复</span><span class="acts"><button class="btn sm" id="healthBtn">打开</button></span></div>
          <div class="panel-row"><span class="k">任务中心<small>扫描 / 同步 / 置顶 / 查重 / 备份的进度与取消</small></span><span class="v muted">右上角任务按钮也可打开</span><span class="acts"><button class="btn sm ghost" id="taskOpen">打开</button></span></div>
          <div class="panel-row"><span class="k">采集看板<small>扫描成功率 / 耗时趋势 / B站通道状态</small></span><span class="v muted">最近 40 次扫描</span><span class="acts"><button class="btn sm ghost" id="dashBtn">打开</button></span></div>
          <div class="panel-row"><span class="k">运行日志<small>错误日志尾部 + 关键词过滤 + 复制</small></span><span class="v muted">不用再去文件夹翻</span><span class="acts"><button class="btn sm ghost" id="logViewBtn">打开</button></span></div>
        </div>
        <div class="set-group-t">运行错误</div>
        <div class="panel">
          <div class="panel-row"><span class="k">错误概览</span><span class="v" id="errVal">--</span><span class="acts"><button class="btn sm ghost" id="errBtn">刷新</button><button class="btn sm ghost" id="errOpenBtn">定位日志</button><button class="btn sm ghost" id="errClearBtn">清空</button></span></div>
          <div id="errList" class="panel-bd" style="padding-top:0"></div>
        </div>`)}
      </div>
    </div>
  </div>`;
  // 设置分组切换
  $$('[data-sec-btn]').forEach((b) => b.onclick = () => {
    settingsSec = b.dataset.secBtn;
    $$('[data-sec-btn]').forEach((x) => x.classList.toggle('on', x === b));
    $$('[data-sec]').forEach((secEl) => secEl.classList.toggle('hidden', secEl.dataset.sec !== b.dataset.secBtn));
    const host = $('#page');
    if (host) host.scrollTop = 0;
  });
  // 采集设置：改动即保存
  const csPatch = () => ({
    maxNew: Math.max(0, Number($('#csMaxNew').value) || 0),
    startDate: $('#csStart').value || '',
    endDate: $('#csEnd').value || '',
    maxDur: Math.max(0, Number($('#csMaxDur').value) || 0),
    minLikes: Math.max(0, Number($('#csMinLikes').value) || 0),
    minPlays: Math.max(0, Math.round(Number($('#csMinPlays').value) || 0)),
    excludeWords: $('#csExWords').value.trim().slice(0, 300),
    skipTop: $('#csSkipTop').checked,
    maxPages: Math.max(0, Math.min(100000, Number($('#csMaxPages').value) || 0)),
    retries: Math.max(1, Math.min(8, Number($('#csRetries').value) || 3)),
    concurrency: Math.max(1, Math.min(8, Number($('#csConcurrency').value) || 3)),
    byYear: $('#csByYear').checked,
    byQuarter: $('#csByQuarter').checked,
    setFileTime: $('#csSetTime').checked,
    cover: $('#csCoverMode').value === 'cache',
    coverMode: $('#csCoverMode').value,
    quality: Number($('#csQuality').value) || 127,
    codecPriority: $('#csCodec').value,
    mediaMode: $('#csMediaMode').value,
    audioPrefer: $('#csAudioPrefer').value,
    subtitles: $('#csSubtitles').checked,
    subtitleFormat: $('#csSubFormat').value,
    danmaku: $('#csDanmaku').checked,
    danmakuFormat: $('#csDmFormat').value,
    dmFontSize: Math.max(14, Math.min(96, Number($('#csDmFontSize').value) || 36)),
    dmOpacity: $('#csDmOpacity').value === '' ? 85 : Math.max(0, Math.min(100, Number($('#csDmOpacity').value) || 0)),
    dmColor: $('#csDmColor').value || '#ffffff',
    dmFont: ($('#csDmFont').value || 'Microsoft YaHei').trim().slice(0, 40),
    dmArea: Math.max(20, Math.min(100, Number($('#csDmArea').value) || 100)),
    chapters: $('#csChapters').checked,
    nfo: $('#csNfo').checked,
    speedLimitKB: Math.max(0, Number($('#csSpeedLimit').value) || 0),
    // 分块线程只作用于外置 aria2c，内置下载固定单流；界面上不再单独设置，沿用已保存值
    aria2c: ($('#csAria2').value || '').trim().slice(0, 260),
    apiMode: $('#csApiMode').value,
    playExtra: $('#csPlayExtra').value.trim().slice(0, 300),
    proxy: $('#csProxy').value.trim().slice(0, 200),
    userAgent: ($('#csUA').value || '').trim().slice(0, 200),
    tpl: $('#csTpl').value.trim() || '%ID_%Desc',
    descLen: Math.max(0, Math.min(200, Number($('#csDescLen').value) || 0)),
    gap: Math.max(300, Math.min(8000, Number($('#csGap').value) || 1200)),
    skipExisting: $('#csSkip').checked,
    forceAll: $('#csForce').checked,
  });
  let lastCs = cs;
  $$('[data-sec="collect"] input, [data-sec="collect"] select').forEach((el) => el.addEventListener('change', async () => {
    if (el.id === 'csStart' || el.id === 'csEnd') {
      const sv = $('#csStart').value, ev = $('#csEnd').value;
      if (sv && ev && sv > ev) {
        toast('时间范围不对：起始日期不能晚于结束日期');
        if (el.id === 'csStart') $('#csStart').value = lastCs.startDate || '';
        else $('#csEnd').value = lastCs.endDate || '';
        return;
      }
    }
    const r = await window.idy.collectSettings(csPatch()).catch(() => null);
    if (!r) { toast('保存失败，请检查磁盘/权限后重试'); return; }
    lastCs = r;
    if ($('#csByQuarter')) {
      $('#csByQuarter').checked = !!r.byQuarter;   // 不分年时季度会被强制关掉
      $('#csByQuarter').disabled = !r.byYear;
      if ($('#csGap') && document.activeElement !== $('#csGap')) $('#csGap').value = r.gap;
    }
  }));
  $('#csByQuarter').disabled = !cs.byYear;
  [['csQuality', cs.quality], ['csCodec', cs.codecPriority], ['csMediaMode', cs.mediaMode], ['csAudioPrefer', cs.audioPrefer], ['csCoverMode', cs.coverMode], ['csSubFormat', cs.subtitleFormat], ['csDmFormat', cs.danmakuFormat], ['csApiMode', cs.apiMode]].forEach(([id, v]) => { const el = $('#' + id); if (el) el.value = String(v || el.options[0].value); });
  $('#dataDirBtn').onclick = () => window.idy.reveal(STATE.dataDir);
  $('#shortcutBtn').onclick = () => showHelp();
  const compBtn = $('#compCheckBtn');
  const compVal = $('#compVal');
  if (compBtn) {
    compBtn.onclick = async () => {
      if (compBtn.disabled) return;
      compBtn.disabled = true;
      if (compVal) compVal.innerHTML = '<span class="muted">正在校验/下载组件…</span>';
      try {
        const r = await window.idy.components.repair();
        const mpv = (r.results || []).find((x) => x.id === 'mpv');
        if (mpv && (mpv.status === 'ok' || mpv.status === 'external')) {
          if (compVal) compVal.innerHTML = `<span class="pill ok">${mpv.repaired ? '已修复' : '完整'}</span>`;
          toast(mpv.repaired ? '播放内核已修复，重新播放或重启后生效' : '组件完整');
        } else {
          if (compVal) compVal.innerHTML = '<span class="pill bad">修复失败</span>';
          toast(mpv?.repairError || '组件修复失败，请检查网络后重试');
        }
      } catch (e) {
        if (compVal) compVal.innerHTML = '<span class="pill bad">修复失败</span>';
        toast('组件修复失败：' + e.message);
      } finally {
        compBtn.disabled = false;
      }
    };
    const offCompProgress = window.idy.components.onProgress((p) => {
      if (!p || p.id !== 'mpv' || !compVal || !document.contains(compVal)) return;
      if (p.phase === 'done') compVal.innerHTML = '<span class="pill ok">已修复</span>';
      else if (p.message) compVal.innerHTML = `<span class="muted">${esc(p.message)}</span>`;
    });
    onLeave(offCompProgress);
  }
  $('#healthBtn').onclick = () => { location.hash = '#/health'; };
  $('#taskOpen').onclick = () => openTaskDrawer(true);
  $('#errOpenBtn').onclick = () => window.idy.errorsOpen();
  $('#errClearBtn').onclick = async () => {
    if (!confirm('清空全部运行错误日志？清空后无法恢复。')) return;
    const r = await window.idy.errorsClear().catch(() => null);
    if (!routeAlive(epoch)) return;
    if (!r) return toast('清空失败');
    toast('日志已清空'); renderRoute();
  };
  let scanBusy = false;
  const runManualScan = async (mode, msg) => {
    if (scanBusy) return;
    scanBusy = true;
    toast(msg);
    showScan();
    let r = null;
    try { r = await window.idy.scan(mode).catch((e) => ({ error: e.message })); }
    finally {
      scanBusy = false;
      if (r && r.started === false) toast(r.reason || '扫描已在进行中');
      else if (r && r.error) toast('扫描失败：' + r.error);
      await refreshState();
      // 扫完把当前页的数量/状态重新算一遍，不能还显示扫描前的旧数字
      if (location.hash === '#/settings' && $('#scanProgVal')) renderRoute();
      else showScan();
    }
  };
  const showScan = async () => {
    const st = await window.idy.scanStatus().catch(() => null);
    const v = $('#scanProgVal');
    if (!v) {
      if (window.__idyScanPoll) { clearInterval(window.__idyScanPoll); window.__idyScanPoll = null; }
      return;
    }
    const scanning = !!(st && st.scanning);
    if (scanning && st.progress) {
      v.textContent = `扫描中 ${st.progress.percent || 0}% · ${st.progress.current || ''} · ${st.progress.works || 0} 条`;
      $('#scanCancelBtn').classList.remove('hidden');
    } else {
      v.textContent = scanning ? '扫描准备中…' : '空闲';
      $('#scanCancelBtn').classList.toggle('hidden', !scanning);
    }
    const lock = scanning || scanBusy;
    const inc = $('#scanIncBtn'), rb = $('#rebuildBtn');
    if (inc) inc.disabled = lock;
    if (rb) rb.disabled = lock;
  };
  showScan();
  if (window.__idyScanPoll) clearInterval(window.__idyScanPoll);
  window.__idyScanPoll = setInterval(() => {
    if (!document.getElementById('scanProgVal')) { clearInterval(window.__idyScanPoll); window.__idyScanPoll = null; return; }
    showScan();
  }, 800);
  onLeave(() => { if (window.__idyScanPoll) { clearInterval(window.__idyScanPoll); window.__idyScanPoll = null; } });
  $('#scanCancelBtn').onclick = async () => { await window.idy.scanCancel(); toast('已请求取消，处理完当前UP主即停'); };
  const showCache = async () => {
    const c = await window.idy.cacheStats().catch(() => null);
    if (!c || !$('#cacheVal')) return;
    $('#cacheVal').textContent = `缩略图 ${fmtBytes(c.thumbs.bytes)} · 头像 ${fmtBytes(c.avatars.bytes)} · 转码 ${fmtBytes(c.transcode.bytes)}`;
  };
  showCache();
  $('#cacheRefresh').onclick = showCache;
  $$('[data-cache]').forEach((b) => b.onclick = async () => {
    if (!confirm(`清理${({ thumbs: '缩略图', avatars: '头像', transcode: '转码产物' })[b.dataset.cache]}缓存？（可重新生成，素材文件不受影响）`)) return;
    const r = await window.idy.cacheClear(b.dataset.cache).catch(() => null);
    if (!r) return toast('缓存清理失败');
    toast('缓存已清理');
    showCache();
  });
  const showBackupPolicy = async () => {
    const p = await window.idy.backupPolicy().catch(() => null);
    if (!p || !$('#autoBackupVal')) return;
    setSw('#autoBackupBtn', p.on);
    $('#autoBackupVal').textContent = `${p.on ? '已开启' : '已关闭'} · 每 ${p.hours} 小时${p.last ? ' · 上次 ' + new Date(p.last).toLocaleString() : ''}`;
    $('#backupHours').value = String(p.hours);
    $('#backupKeep').value = String(p.keep);
  };
  showBackupPolicy();
  $('#autoBackupBtn').onclick = async () => {
    const p = await window.idy.backupPolicy().catch(() => null);
    await window.idy.backupPolicy({ on: !(p && p.on) });
    await showBackupPolicy();
    toast(p && p.on ? '已关闭自动备份' : '已开启自动备份');
  };
  $('#backupHours').onchange = async (e) => { await window.idy.backupPolicy({ hours: Number(e.target.value) }); showBackupPolicy(); };
  $('#backupKeep').onchange = async (e) => { await window.idy.backupPolicy({ keep: Number(e.target.value) }); showBackupPolicy(); };
  $('#themeRow').onclick = () => {
    toggleTheme();
    setSw('#themeRow', document.documentElement.dataset.theme === 'dark');
    toast('已切换主题');
  };
  $$('[data-acc-switch]').forEach((b) => b.onclick = async () => {
    const uid = b.dataset.accSwitch;
    const nick = String(b.textContent || '').replace('（当前）', '').trim() || uid;
    if (!confirm(`切换到账号「${nick}」（UID ${uid}）？`)) return;
    const r = await window.idy.dyAccountSwitch(uid).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) return toast('切换失败：' + ((r && r.error) || '未知错误'));
    toast('已切换到账号 ' + ((r.user && r.user.nickname) || nick));
    paintLoginBtn(r.user || { nickname: nick }, true);
    if (routeAlive(epoch)) renderRoute();
  });
  $$('[data-acc-del]').forEach((b) => b.onclick = async () => {
    const prev = b.previousElementSibling;
    const nick = prev ? String(prev.textContent || '').replace('（当前）', '').trim() : '';
    if (!confirm(`删除账号${nick ? '「' + nick + '」' : ''}的本地 Cookie 快照？（不会退出当前登录）`)) return;
    const r = await window.idy.dyAccountRemove(b.dataset.accDel).catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch)) return;
    if (!r || !r.ok) return toast('删除失败：' + ((r && r.error) || '未知错误'));
    toast('快照已删除');
    renderRoute();
  });
  const ckExp = $('#setCookieExport');
  if (ckExp) ckExp.onclick = async () => {
    const r = await window.idy.dyCookieExport().catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) return toast('导出失败：' + ((r && r.error) || '未知错误'));
    try { await navigator.clipboard.writeText(r.json); toast('已复制 ' + r.count + ' 条 Cookie，可在另一台电脑「从剪贴板导入」'); } catch { toast('复制失败，请检查剪贴板权限'); }
  };
  const ckImp = $('#setCookieImport');
  if (ckImp) ckImp.onclick = async () => {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { return toast('读取剪贴板失败'); }
    if (!text || !text.trim()) return toast('剪贴板里没有 Cookie JSON');
    const r = await window.idy.dyCookieImport(text).catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch)) return;
    if (!r || !r.ok) return toast('导入失败：' + ((r && r.error) || '未知错误'));
    toast(r.loggedIn ? '已导入 ' + r.count + ' 条 Cookie，登录态有效' : '已导入 ' + r.count + ' 条 Cookie，但登录态可能已过期');
    renderRoute();
  };
  $('#setLogin').onclick = async () => {
    if (dy.loggedIn) {
      if (!confirm('退出B站账号？本地视频、收藏和观看记录不受影响。')) return;
      await window.idy.dyLogout();
      paintLoginBtn(null, false);
      toast('已退出B站账号');
      if (routeAlive(epoch)) renderRoute();
      return;
    }
    const btn = $('#setLogin');
    btn.disabled = true; btn.textContent = '等待扫码…';
    try {
      const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
      if (!routeAlive(epoch)) return;
      if (r.error) toast('登录失败：' + r.error);
      else toast(r.loggedIn ? `登录成功：${(r.user && r.user.nickname) || ''}` : (r.cancelled ? '已取消登录' : '未完成登录'));
    } finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = '登录'; } }
    if (routeAlive(epoch)) renderRoute();
  };
  const showDyState = async () => {
    const st = await window.idy.dyState().catch(() => null);
    if (!st || !$('#dyStateVal')) return;
    $('#dyStateVal').textContent = `${st.busy ? '繁忙（队列 ' + st.pending + '）' : '空闲'} · 参数版本 ${st.version}${st.badStreak ? ' · 连续失败 ' + st.badStreak : ''}`;
  };
  showDyState();
  $('#dyStateBtn').onclick = showDyState;
  $('#probeBtn').onclick = async () => {
    const epoch = ROUTE_EPOCH;
    const btn = $('#probeBtn');
    btn.disabled = true; btn.textContent = '检测中…';
    $('#probeVal').textContent = '正在逐项请求B站接口';
    try {
      let probeErr = null;
      const rows = await window.idy.dyProbe().catch((e) => { probeErr = e; return null; });
      if (!routeAlive(epoch) || !$('#probeVal')) return;   // 检测期间已切走，别在别的页面报错/改空节点
      if (!rows) {
        toast('检测失败：' + ((probeErr && probeErr.message) || '未知错误'));
        $('#probeVal').textContent = '检测失败，请稍后重试';
        return;
      }
      const okN = rows.filter((r) => r.ok).length;
      $('#probeVal').textContent = `${okN} / ${rows.length} 可用`;
      $('#probeList').innerHTML = rows.map((r) => `<div class="hc-row">
      <span class="probe-dot ${r.ok ? 'ok' : r.needsLogin ? 'lock' : 'bad'}"></span>
      <span class="k" style="flex:0 0 210px">${esc(r.label)}</span>
      <span class="${r.ok ? '' : 'muted'}" style="flex:1">${esc(r.note || (r.ok ? '可用' : r.needsLogin ? '需登录' : '失败'))}</span>
      <span class="pill ${r.ok ? 'ok' : r.needsLogin ? 'warn' : 'bad'}">${r.ok ? '已通' : r.needsLogin ? '待登录' : '异常'}</span></div>`).join('');
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '重新检测'; }
    }
  };
  // 同步进度：只在设置页存在时更新，避免跳走后报错
  onLeave(window.idy.onDyProgress((p) => {
    const v = $('#setDyVal');
    if (!v) return;
    if (p.phase === 'progress') v.textContent = `同步中 ${p.done}/${p.total} · 已回填 ${p.works} 条 · 当前 ${p.current || ''}`;
    if (p.phase === 'done') v.textContent = p.stopped ? '已停止' : `同步完成 · 回填 ${p.works || 0} 条`;
    if (p.phase === 'error') v.textContent = '同步失败：' + p.message;
  }));
  $('#dySyncAll').onclick = async () => {
    const btn = $('#dySyncAll');
    btn.disabled = true; btn.textContent = '同步中…';
    $('#dyStop').classList.remove('hidden');
    if ($('#setDyVal')) $('#setDyVal').textContent = '准备同步…';
    const r = await window.idy.dySync().catch((e) => ({ error: e.message }));
    if (!routeAlive(epoch) || !btn.isConnected) return;
    btn.disabled = false; btn.textContent = '采集/更新';
    $('#dyStop').classList.add('hidden');
    if (r && r.error) toast('同步失败：' + r.error);
    else if (r && r.started === false) toast(r.reason || '同步已在进行中');
    else if ($('#setDyVal') && !(r && r.stopped)) $('#setDyVal').textContent = '同步完成 · 上次 ' + new Date().toLocaleString();
  };
  $('#dyStop').onclick = async () => {
    await window.idy.dySyncStop();
    if (!routeAlive(epoch) || !$('#dyStop')) return;
    $('#dyStop').classList.add('hidden');
    toast('已请求停止，处理完当前UP主即停');
  };
  onLeave(window.idy.onPinsProgress((p) => {
    if ($('#pinsVal')) $('#pinsVal').textContent = `${p.done}/${p.total} · ${p.name || ''}${p.reason ? ' · ' + p.reason : ''} · 已补 ${p.tops} 条置顶${p.failed ? ' · 失败 ' + p.failed : ''}`;
  }));
  $('#pinsBtn').onclick = async () => {
    const btn = $('#pinsBtn');
    btn.disabled = true; btn.textContent = '补齐中…';
    $('#pinsStop').classList.remove('hidden');
    $('#pinsVal').textContent = '准备中…（每位UP主间隔 8 秒，已完成的自动跳过）';
    const r = await window.idy.dySyncPins().catch((e) => ({ error: e.message }));
    if (!routeAlive(epoch) || !btn.isConnected) return;
    btn.disabled = false; btn.textContent = '补齐置顶';
    $('#pinsStop').classList.add('hidden');
    if (!r || r.error) { $('#pinsVal').textContent = '失败：' + ((r && r.error) || ''); return toast('补齐失败：' + ((r && r.error) || '')); }
    const fails = (r.failures || []).slice(0, 4).map((f) => f.name + '：' + f.reason).join('；');
    $('#pinsVal').textContent = `完成 ${r.ok}/${r.total} 位UP主，共 ${r.tops} 条置顶${r.failed ? `；失败 ${r.failed} 位` : ''}${fails ? '。原因：' + fails : ''}`;
    toast(r.failed ? `有 ${r.failed} 位UP主失败，详情见设置页` : 'UP主置顶已补齐');
    await refreshState();
  };
  $('#pinsBulk').onclick = async () => {
    const txt = await askText('批量粘贴UP主主页链接', {
      multiline: true, placeholder: '一行一个链接或昵称＋链接',
      hint: 'B站 App 里UP主主页 → 分享 → 复制链接；Ctrl+Enter 提交'
    });
    if (!txt) return;
    $('#pinsVal').textContent = '正在按昵称对号入座…';
    const r = await window.idy.dySetSecBulk(txt).catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch)) return;
    if (!r || !r.ok) return toast((r && r.error) || '没识别到链接');
    const un = (r.unmatched || []).map((x) => x.nick).join('、');
    if ($('#pinsVal')) $('#pinsVal').textContent = `已认领 ${r.matched.length} 位UP主${un ? '，对不上名字：' + un : ''}。点了「补齐置顶」才会写入。`;
    toast(`认领 ${r.matched.length} 位`);
  };
  $('#pinsStop').onclick = async () => {
    await window.idy.dyPinsStop();
    if (!routeAlive(epoch)) return;
    toast('已请求停止，当前UP主处理完即停');
  };
  // 扫描类动作：主进程会跑完整段扫描，界面不能 await 卡住，进度由全局扫描条显示
  $('#rebuildBtn').onclick = () => {
    if (scanBusy) return;
    if (!confirm('重建索引会重新扫描素材目录，期间可继续浏览。继续？')) return;
    runManualScan('full', '已开始重建索引');
  };
  $('#reconcileBtn').onclick = async () => {
    const btn = $('#reconcileBtn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '校对中…';
    let r = null;
    try {
      r = await window.idy.reconcileFiles();
      if (!routeAlive(epoch)) {
        // 校对期间已切走：文件仍需增量刷新，但不要再弹提示/重绘当前页
        if (r && r.ok !== false && !r.skipped && !scanBusy) window.idy.scan('incremental').catch(() => { });
        return;
      }
      if (r && r.ok === false) {
        toast(r.error || '文件校对未执行');
        return;
      }
      if (r && r.skipped) {
        toast(r.reason || '扫描或校对正在进行中');
        return;
      }
      toast(`文件校对完成：检查 ${fmtCount(r.checked || 0)} 条，隐藏失效 ${fmtCount(r.missing || 0)} 条，恢复 ${fmtCount(r.restored || 0)} 条`);
      await refreshState();
      if (!routeAlive(epoch)) return;
      // 移动/改名后的文件需要重新走增量扫描建立新路径；删除记录已先被隐藏。
      if (!scanBusy) runManualScan('incremental', '正在增量刷新移动或新增的文件…');
      else if (location.hash === '#/settings' && $('#scanProgVal')) renderRoute();
    } catch (e) {
      if (routeAlive(epoch)) toast('文件校对失败：' + e.message);
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    }
  };
  const showAuto = async () => {
    const r = await window.idy.autoScan().catch(() => null);
    autoScan = !!(r && r.on);
    if (!$('#autoVal')) return;
    $('#autoVal').textContent = autoScan ? '开启 · 每 30 分钟自动扫一次新文件' : '已关闭';
    setSw('#autoBtn', autoScan);
  };
  showAuto();
  $('#autoBtn').onclick = async () => {
    const epoch = ROUTE_EPOCH;
    autoScan = await window.idy.setAutoScan(!autoScan);
    await showAuto();
    if (routeAlive(epoch)) toast(autoScan ? '已开启自动重扫' : '已关闭自动重扫');
  };
  $('#thumbBtn').onclick = async () => {
    $('#thumbVal').textContent = '预热中…';
    $('#thumbStopBtn').classList.remove('hidden');
    const r = await window.idy.prewarmThumbs().catch(() => null);
    if (!routeAlive(epoch) || !$('#thumbBtn')) return;
    $('#thumbStopBtn').classList.add('hidden');
    if (r && r.running) { toast('封面预热已在运行，进度见页头'); return; }
    if (r) $('#thumbVal').textContent = r.total ? `本轮完成 ${r.done} / ${r.total}` : '已完成（无缺失封面）';
  };
  $('#thumbStopBtn').onclick = async () => {
    await window.idy.thumbsStop();
    if (routeAlive(epoch)) toast('已请求停止预热');
  };
  const paintCoverFill = (r) => {
    if (!$('#coverFillVal') || !r) return;
    if (r.running) {
      $('#coverFillVal').textContent = `补齐中 ${r.done || 0} / ${r.runTotal || r.total || 0}（成功 ${r.ok || 0}）`;
      $('#coverFillBtn').disabled = true;
      $('#coverFillStopBtn').classList.remove('hidden');
    } else {
      $('#coverFillVal').textContent = r.missing ? `待补齐 ${fmtCount(r.missing)} / ${fmtCount(r.total)} 条` : `已全部补齐（${fmtCount(r.total)} 条）`;
      $('#coverFillBtn').disabled = false;
      $('#coverFillStopBtn').classList.add('hidden');
    }
  };
  window.idy.coverMissing().then((r) => { if (routeAlive(epoch)) paintCoverFill(r); }).catch(() => { });
  $('#coverFillBtn').onclick = async () => {
    const r = await window.idy.coverFill().catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch) || !$('#coverFillBtn')) return;
    if (!r || r.error) return toast('启动失败：' + ((r && r.error) || '未知错误'));
    if (r.running) return toast('封面任务已在运行，进度见任务中心');
    if (r.none) { $('#coverFillVal').textContent = '已全部补齐'; return toast('封面已经齐了，无需补齐'); }
    $('#coverFillBtn').disabled = true;
    $('#coverFillStopBtn').classList.remove('hidden');
    $('#coverFillVal').textContent = `准备补齐 ${fmtCount(r.total || 0)} 条…`;
    toast(`已开始补齐封面（${r.total || 0} 条），进度见任务中心`);
  };
  $('#coverFillStopBtn').onclick = async () => {
    await window.idy.coverFillStop().catch(() => { });
    if (routeAlive(epoch)) toast('已请求停止补齐封面');
  };
  $$('[data-csv]').forEach((b) => b.onclick = async () => {
    const r = await window.idy.exportCsv(b.dataset.csv);
    toast(!r ? '已取消导出' : '已导出 ' + r.n + ' 条：' + r.path);
  });
  const showErrs = async () => {
    const e = await window.idy.errorsRecent().catch(() => ({ last: [], blocked: 0 }));
    if (!$('#errVal')) return;
    const last = (e.last || []).slice(-8).reverse();
    $('#errVal').textContent = `主进程错误 ${e.runtime || '0 条'}（${e.files || 0} 个日志文件 / ${fmtBytes(e.bytes || 0)}） · 深链拦截 ${e.blocked || 0} 次`;
    $('#errList').innerHTML = last.length ? last.map((m) => `<div class="hc-row"><span class="probe-dot bad"></span>
      <span style="flex:1;word-break:break-all" class="muted">${esc(m).slice(0, 260)}</span></div>`).join('') : '<div class="muted" style="padding:6px 0">没有崩溃或异常记录</div>';
  };
  showErrs();
  $('#errBtn').onclick = showErrs;
  const showBackups = async () => {
    const list = await window.idy.backupList().catch(() => []);
    if (!$('#backupVal')) return;
    $('#backupVal').textContent = list.length ? `已有 ${list.length} 份，最新 ${new Date(list[0].at).toLocaleString()}` : '暂无备份';
  };
  showBackups();
  // 备份时间线：列出全部备份的体积/UP主数/视频数 + 单表回滚
  $('#backupTimeline').onclick = async () => {
    const box = $('#backupList');
    box.innerHTML = '<div class="muted" style="padding:6px 0">正在读取备份内容…</div>';
    const list = await window.idy.backupList().catch(() => []);
    if (!routeAlive(epoch) || !$('#backupList')) return;
    if (!list.length) { box.innerHTML = '<div class="muted" style="padding:6px 0">还没有备份</div>'; return; }
    const rows = await Promise.all(list.map(async (b) => {
      const info = await window.idy.backupInspect(b.path).catch(() => null);
      return { b, info };
    }));
    if (!routeAlive(epoch) || !$('#backupList')) return;
    box.innerHTML = `<div class="muted" style="padding:4px 0">共 ${rows.length} 份备份（最新在前）</div>` + rows.map(({ b, info }) => `<div class="bkp-row">
        <div class="bkp-main">
          <b>${esc(b.name)}</b>
          <span class="muted">${fmtBytes(b.size)} · ${new Date(b.at).toLocaleString()} · ${b.kind === 'auto' ? '自动' : b.kind === 'pre-restore' ? '恢复前快照' : '手动'}</span>
          ${info && info.ok !== false ? `<span class="muted">${info.authors} 位 UP主 / ${info.works} 条视频${
            (() => {
              const cur = STATE.stats.works || 0;
              const diff = info.works - cur;
              if (!diff) return ' · 与当前一致';
              return diff > 0 ? ` · 比当前多 ${diff} 条` : ` · 比当前少 ${-diff} 条`;
            })()
          }</span>` : '<span class="muted">内容读取失败</span>'}
        </div>
        <div class="bkp-ops">
          <button class="btn sm ghost" data-bkp-restore="${esc(b.path)}">整库恢复</button>
          <select class="mini-sel" data-bkp-table="${esc(b.path)}">
            <option value="">单表回滚…</option>
            ${[['work', '视频'], ['author', 'UP主'], ['collection', '合集'], ['collection_item', '合集条目'], ['watch', '观看记录'], ['fav', '收藏'], ['comment', '评论']].map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
          </select>
        </div>
      </div>`).join('');
    $$('[data-bkp-restore]').forEach((btn) => btn.onclick = async () => {
      if (!confirm('整库恢复会覆盖当前数据库（会先自动存一份快照）。继续？')) return;
      const r = await window.idy.backupRestore(btn.dataset.bkpRestore).catch(() => null);
      if (!routeAlive(epoch)) { if (r && r.ok) refreshState(); return; }
      toast(r && r.ok ? '已恢复，正在重新加载' : '恢复失败：' + ((r && r.error) || ''));
      if (r && r.ok) { await refreshState(); if (routeAlive(epoch)) renderRoute(); }
    });
    $$('[data-bkp-table]').forEach((sel) => sel.onchange = async () => {
      const table = sel.value;
      if (!table) return;
      sel.value = '';
      if (!confirm(`只把这一个表换回备份里的内容？其余表保持现状。`)) return;
      const r = await window.idy.backupRestoreTable(sel.dataset.bkpTable, table).catch((e) => ({ ok: false, error: e.message }));
      if (!routeAlive(epoch)) { if (r && r.ok) refreshState(); return; }
      toast(r && r.ok ? `已回滚 ${table}（${r.n} 行）` : '回滚失败：' + ((r && r.error) || ''));
      if (r && r.ok) { await refreshState(); if (routeAlive(epoch)) renderRoute(); }
    });
  };
  // 文件监听
  const showWatch = async () => {
    const r = await window.idy.watchFilesGet().catch(() => ({ on: false, supported: false }));
    if (!$('#watchVal')) return;
    $('#watchVal').textContent = !r.supported ? '当前平台不支持递归监听' : (r.on ? '开启 · 素材变化后 2.5 秒自动增量' : '已关闭');
    $('#watchBtn').disabled = !r.supported;
    setSw('#watchBtn', r.on);
  };
  showWatch();
  $('#watchBtn').onclick = async () => {
    if ($('#watchBtn').disabled) return;
    const on = await window.idy.watchFiles(!((await window.idy.watchFilesGet()).on)).catch(() => false);
    if (!routeAlive(epoch)) return;
    toast(on ? '已开启文件监听' : '已关闭文件监听');
    showWatch();
  };
  // 自动追更下载
  const showAutoDl = async () => {
    const r = await window.idy.autoDownload().catch(() => ({ on: false }));
    if (!$('#autoDlVal')) return;
    $('#autoDlVal').textContent = r.on ? '开启 · 追更时自动下载新视频（最多 5 条/UP主）' : '关闭 · 只提示不下载';
    setSw('#autoDlBtn', r.on);
  };
  showAutoDl();
  $('#autoDlBtn').onclick = async () => {
    const cur = await window.idy.autoDownload().catch(() => ({ on: false }));
    const r = await window.idy.autoDownload(!cur.on).catch(() => null);
    if (!r) return toast('保存自动下载设置失败');
    if (!routeAlive(epoch)) return;
    toast(r.on ? '已开启自动下载' : '已关闭自动下载');
    showAutoDl();
  };
  $('#migrateBtn').onclick = async () => {
    if (!confirm('迁移会把数据目录整体复制到新位置，完成后自动重启。继续？')) return;
    const r = await window.idy.migrateDataDir().catch((e) => ({ ok: false, error: e.message }));
    if (!r || r.canceled) return;
    toast(r.ok ? `已迁移 ${r.files} 个文件，正在重启…` : '迁移失败：' + (r.error || ''));
  };
  $('#trashBtn').onclick = () => { location.hash = '#/trash'; };
  const showTrash = async () => {
    const r = await window.idy.trashList({ limit: 1 }).catch(() => ({ total: 0 }));
    if ($('#trashVal')) $('#trashVal').textContent = r.total ? `${r.total} 条待清理（30 天后自动清）` : '空';
  };
  showTrash();
  $('#logViewBtn').onclick = () => { location.hash = '#/logs'; };
  $('#dashBtn').onclick = () => { location.hash = '#/dashboard'; };
  $$('[data-accent]').forEach((el) => el.onclick = () => {
    const c = el.dataset.accent;
    applyAccent(c);
    try { c ? localStorage.setItem('idy-accent', c) : localStorage.removeItem('idy-accent'); } catch { }
    $$('[data-accent]').forEach((x) => x.classList.toggle('on', x === el));
    toast('主题色已更新');
  });
  $('#backupBtn').onclick = async () => {
    const r = await window.idy.backupCreate().catch(() => null);
    toast(r && r.ok ? '已备份：' + r.name : '备份失败：' + ((r && r.error) || ''));
    showBackups();
  };
  $('#restoreBtn').onclick = async () => {
    const list = await window.idy.backupList().catch(() => []);
    if (!list.length) return toast('还没有备份');
    const i = await pickModal('选择要恢复的备份（最新在前）', list.map((b) => ({
      title: b.name,
      sub: `${fmtBytes(b.size)} · ${new Date(b.at).toLocaleString()}`,
    })));
    if (!(i >= 0 && i < list.length) || !routeAlive(epoch)) return;
    if (!confirm('恢复会覆盖当前数据库，确定继续？')) return;
    const r = await window.idy.backupRestore(list[i].path).catch(() => null);
    if (!routeAlive(epoch)) { if (r && r.ok) refreshState(); return; }
    toast(r && r.ok ? '已恢复，正在重新加载' : '恢复失败：' + ((r && r.error) || ''));
    if (r && r.ok) { await refreshState(); if (routeAlive(epoch)) renderRoute(); }
  };
  $('#rootBtn').onclick = async () => {
    const r = await window.idy.chooseSourceRoot().catch(() => null);
    if (!r || r.canceled) return;
    if (!r.ok) return toast('设置失败：' + (r.error || ''));
    await refreshState();
    toast('素材目录已更新，正在重建索引');
    renderRoute();
    window.idy.scan('full').then(async (sr) => {
      if (sr && sr.started === false) toast(sr.reason || '扫描已在进行中');
      else if (sr && sr.error) toast('重建失败：' + sr.error);
      await refreshState();
      if (location.hash === '#/settings' && $('#scanProgVal')) renderRoute();
    }).catch((e) => toast('重建失败：' + e.message));
  };
  $('#scanIncBtn').onclick = () => runManualScan('incremental', '已开始增量更新（按目录指纹跳过未变化的UP主）');
  $('#repairBtn').onclick = () => { location.hash = '#/repair'; };
  $('#storageBtn').onclick = () => { location.hash = '#/storage'; };
  $('#exportDescBtn').onclick = async () => {
    const r = await window.idy.exportDesc({ type: 'all' }).catch(() => null);
    toast(r ? `已导出 ${r.n} 条标题` : '已取消导出');
  };
  const showHist = () => {
    try {
      const h = JSON.parse(localStorage.getItem('idy-search-hist') || '[]');
      if ($('#histVal')) $('#histVal').textContent = h.length ? h.slice(0, 4).join(' / ') + (h.length > 4 ? '…' : '') : '暂无';
    } catch { if ($('#histVal')) $('#histVal').textContent = '暂无'; }
  };
  showHist();
  $('#histClear').onclick = () => { localStorage.removeItem('idy-search-hist'); loadSearchHist(); showHist(); toast('已清空搜索历史'); };
  const showAutoplay = async () => {
    const r = await window.idy.autoplay().catch(() => ({ on: true }));
    AUTOPLAY = !!(r && r.on);
    if (!$('#autoPlayVal')) return;
    $('#autoPlayVal').textContent = AUTOPLAY ? '开启（播完自动下一条）' : '已关闭';
    setSw('#autoPlayBtn', AUTOPLAY);
  };
  showAutoplay();
  const saveTray = async (next) => {
    const r = await window.idy.traySet(next).catch(() => null);
    if (!r) return routeAlive(epoch) && toast('托盘设置保存失败');
    trayState.onClose = r.onClose !== false; trayState.onMin = r.onMin === true;
    if (!routeAlive(epoch) || !$('#trayCloseVal') || !$('#trayMinVal')) return;
    setSw('#trayCloseSw', trayState.onClose); setSw('#trayMinSw', trayState.onMin);
    $('#trayCloseVal').textContent = trayState.onClose ? '隐藏到托盘' : '退出程序';
    $('#trayMinVal').textContent = trayState.onMin ? '隐藏到托盘' : '最小化到任务栏';
    toast('托盘设置已保存');
  };
  $('#trayCloseSw').onclick = () => saveTray({ onClose: !trayState.onClose });
  $('#trayMinSw').onclick = () => saveTray({ onMin: !trayState.onMin });
  $('#autoPlayBtn').onclick = async () => {
    const r = await window.idy.autoplay(!AUTOPLAY).catch(() => null);
    if (!r) return routeAlive(epoch) && toast('保存自动连播设置失败');
    AUTOPLAY = !!(r && r.on);
    if (!routeAlive(epoch) || !$('#autoPlayVal')) return;
    $('#autoPlayVal').textContent = AUTOPLAY ? '开启（播完自动下一条）' : '已关闭';
    setSw('#autoPlayBtn', AUTOPLAY);
    toast(AUTOPLAY ? '已开启自动连播' : '已关闭自动连播');
  };
}
async function renderSource() {
  const s = STATE.stats;
  $('#page').innerHTML = `<div class="me-wrap" style="max-width:900px"><div class="feed-title"><h2>数据源</h2><div class="desc">本地数据源 · 只读</div></div>
    <div class="panel"><div class="panel-row"><span class="k">状态</span><span class="v">${STATE.scanning ? '<span class="spin"></span> 扫描中' : '已就绪'}</span></div>
    <div class="panel-row"><span class="k">根目录</span><span class="v">${esc(STATE.sourceRoot)}</span></div>
    <div class="panel-row"><span class="k">最近扫描</span><span class="v">${esc(s.lastScan || '尚未扫描')}</span></div>
    <div class="panel-row"><span class="k">统计</span><span class="v">${s.authors} UP主 / ${fmtCount(s.works)} 视频 / ${s.mixes} 合集 / ${fmtBytes(s.bytes)}</span></div>
    <div class="panel-row"><span class="k">进度</span><span class="v" id="srcProg">空闲</span><button class="btn sm ghost hidden" id="srcCancel">取消扫描</button></div>
    <div class="panel-row"><span class="k">操作</span><button class="btn sm" id="scanNow">立即扫描</button><button class="btn sm ghost" id="scanInc">增量更新</button></div></div></div>`;
  let srcBusy = false, srcTimer = null;
  onLeave(() => { if (srcTimer) { clearTimeout(srcTimer); srcTimer = null; } });
  const refresh = async () => {
    const st = await window.idy.scanStatus().catch(() => null);
    if (!$('#srcProg')) return;
    const online = !!(st && st.scanning);
    if (online && st.progress) {
      $('#srcProg').textContent = `${st.progress.percent || 0}% · ${st.progress.current || ''} · 已收录 ${st.progress.works || 0} 条`;
      $('#srcCancel').classList.remove('hidden');
    } else {
      $('#srcProg').textContent = online ? '扫描准备中…' : '空闲';
      $('#srcCancel').classList.toggle('hidden', !online);
    }
    const lock = srcBusy || online;
    $('#scanNow').disabled = lock;
    $('#scanInc').disabled = lock;
    if (lock) {
      if (!srcTimer) srcTimer = setTimeout(() => { srcTimer = null; refresh(); }, 800);
    }
  };
  const runScan = async (mode, msg) => {
    if (srcBusy) return;
    srcBusy = true;
    $('#scanNow').disabled = true; $('#scanInc').disabled = true;
    toast(msg);
    refresh();
    let r = null;
    try { r = await window.idy.scan(mode); }
    catch (e) { toast('启动扫描失败：' + e.message); }
    finally {
      srcBusy = false;
      if (r && r.started === false) toast(r.reason || '扫描已在进行中');
      else if (r && r.error) toast('扫描失败：' + r.error);
      await refreshState();
      // 扫描结束后整页重新取状态/最近扫描/统计，否则页面还停在旧数字
      if (location.hash === '#/source' && $('#srcProg')) renderRoute();
      else refresh();
    }
  };
  $('#scanNow').onclick = () => runScan('full', '已开始全量扫描');
  $('#scanInc').onclick = () => runScan('incremental', '已开始增量更新（按目录指纹跳过未变化的UP主）');
  $('#srcCancel').onclick = async () => { await window.idy.scanCancel().catch(() => null); toast('已请求取消'); };
  refresh();
}

