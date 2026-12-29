'use strict';

// 批量采集、UP主列表、UP主页、合集、搜索、我的、B站列表
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- 批量采集：UP主主页 / 单个视频 ---------- */
async function renderCollect() {
  const page = $('#page');
  page.innerHTML = pageShell('采集列表', '增量更新＝只追最新并校验最近覆盖页；全量补漏＝从最新翻到最早补齐历史缺口；本地已有自动跳过', `<span class="muted" id="colState">空闲</span>
    <button class="btn sm" id="colProjectsBtn">UP主管理</button>
    <button class="btn sm ghost" id="colSettingsBtn">采集设置</button>
        <button class="btn sm ghost" id="colExportBtn">导出采集</button>
    <button class="btn sm ghost" id="colImportBtn">导入采集</button>`) +
    `<div class="cl-wrap">
      <div class="cl-bar">
        <label><input id="clAllChk" type="checkbox" checked> 全选</label>
        <span class="muted" id="clPickSum">选中 0 / 0</span>
        <span class="muted">模式</span>
        <select class="ipt" id="colMode" title="边采集边下载：扫描到新视频立即下载；仅采集：只保存封面/标题/列表，不下载文件，之后在单作者采集列表里多选下载">
          <option value="download">边采集边下载</option><option value="collect">仅采集</option>
        </select>
        <button class="btn sm" id="caPick" title="增量更新：有勾选就更新勾选的UP主，没勾选就更新全部；只追最新，连续覆盖页即停；手动跳着下载不算覆盖">增量更新</button>
        <button class="btn sm ghost" id="caFull" title="全量补漏：从最新翻到最早补齐历史缺口（也包含未完成的UP主），可选是否下载之前主动不下载的视频">全量补漏</button>
        <button class="btn sm ghost" id="caPause" disabled>暂停</button>
        <button class="btn sm ghost" id="caStop" disabled>停止</button>
        <button class="btn sm ghost" id="caReset">重置状态</button>
        <span class="muted">画质</span>
        <select class="ipt" id="colQuality" title="本次下载画质，改动立即保存">
          <option value="127">最高（8K/自动降级）</option><option value="126">杜比视界</option><option value="125">HDR 真彩</option><option value="120">4K 超清</option><option value="116">1080P 60帧</option><option value="112">1080P+ 高码率</option><option value="80">1080P 高清</option><option value="64">720P</option><option value="32">480P</option>
        </select>
        <span class="muted">音质</span>
        <select class="ipt" id="colAudio" title="本次下载音质，改动立即保存">
          <option value="aac">AAC（兼容最好）</option><option value="hires">Hi-Res 无损（FLAC）</option><option value="dolby">杜比全景声（EC-3）</option>
        </select>
        <span style="flex:1"></span>
        <button class="btn sm ghost" id="dlImportBtn">导入下载列表</button>
        <button class="btn sm ghost" id="dlExportBtn">导出下载列表</button>
        <span class="muted" id="caSum">加载中…</span>
      </div>
      <div class="cl-grid">
        <div class="panel cl-panel">
          <div class="cl-body" id="caList">
            <div class="cl-head"><span class="idx">#</span><span class="pi">选</span><span class="nm">UP主</span><span class="stt">采集状态</span></div>
            <div id="caRows"><div class="muted cl-empty">加载中…</div></div>
          </div>
        </div>
        <div class="panel cl-panel">
          <div class="cl-tools">
            <button class="btn sm ghost" id="dlSelectFail" type="button">一键选中失败</button>
            <button class="btn sm ghost" id="dlClearSel" type="button">清空选择</button>
            <button class="btn sm ghost" id="dlClearAll" type="button" title="清空右侧下载记录，不删除本地视频">清空列表</button>
            <span class="muted" id="dlPickSum">选中 0</span>
            <span style="flex:1"></span>
            <span class="muted" id="dlCount">共 0 条</span>
            <button class="btn sm ghost" id="dlRetrySel" disabled>重试选中</button>
            <button class="btn sm" id="dlRetryFail">重试全部失败</button>
          </div>
          <div class="cl-body" id="collectList">
            <div class="cl-head"><span class="idx">#</span><span class="pi">选</span><span class="nm2">UP主</span><span class="ds">视频标题</span><span class="du">时长</span><span class="qly">清晰度</span><span class="aq">音质</span><span class="stt2">下载状态</span></div>
            <div id="clRows"><div class="muted cl-empty">还没有下载记录</div></div>
          </div>
        </div>
      </div>
      <details class="panel cl-more">
        <summary>按链接采集（UP主 / 视频 / 收藏夹 / 稍后再看 / 历史 / 热门 / 每周必看 / 番剧 / 课程 / 合集 / 关注 / 追番 / 动态；链接|别名 可指定目录）</summary>
        <div style="padding:4px 16px 14px">
          <textarea id="collectInput" class="collect-input" rows="3" spellcheck="false" placeholder="https://space.bilibili.com/123456789   ← UP主主页&#10;https://www.bilibili.com/video/BV1xx411c7mD   ← 单个稿件&#10;也支持 b23.tv 短链和整段分享文本"></textarea>
          <div style="margin-top:8px;display:flex;align-items:center;gap:10px"><button class="btn sm" id="collectGo">采集链接</button><button class="btn sm ghost" id="probeStreamBtn" type="button">探流选择</button><button class="btn sm ghost" id="taskImportBtn" type="button">导入任务</button><button class="btn sm ghost" id="taskExportBtn" type="button">导出任务</button><span class="muted" id="collectSum"></span></div>
        </div>
      </details>
    </div>`;

  // —— 左：采集列表（UP主）——
  let caItems = [];
  let caRunning = false, caPaused = false, caStopping = false, caRetrying = false;
  let caRetryStat = null;
  const picked = new Set();
  const dispName = (a) => a.alias || a.name;
  const selectable = (a) => !!(a.secUid && a.dirRel && !a.blocked && !a.hidden);
  const missingSec = (a) => !a.group && !a.hidden && !a.blocked && !a.secUid;
  const caDetail = (a) => {
    if (a.hidden) return ['bad', '已移除（不参与采集，可右键恢复）'];
    if (a.blocked) return ['', '已屏蔽（不参与采集）'];
    if (a.group && !a.dirRel) return ['', '虚拟分组，跳过'];
    if (!a.secUid) return ['bad', '缺 MID，无法采集（右键 → 补 MID）'];
    if (a.status === 'running') {
      const pg = `${a.page || 1}${a.pages ? '/' + a.pages : ''}`;
      const wk = `${a.seen || 0}${a.total ? '/' + a.total : ''}`;
      return ['run', `第 ${pg} 页 · 已扫描 ${wk} 个作品${a.fresh ? ` · 新采 ${a.fresh}` : ''}`];
    }
    if (a.status === 'wait') {
      const prog = a.page ? `（第 ${a.page}${a.pages ? '/' + a.pages : ''} 页 · 已扫描 ${a.seen || 0}${a.total ? '/' + a.total : ''} 个）` : '';
      return ['', (String(a.reason || '等待采集') + prog).slice(0, 80)];
    }
    if (a.status === 'partial' || (a.status === 'done' && /^增量/.test(String(a.reason || '')))) {
      const total = Number(a.total) || 0;
      const local = Number(a.workCount) || 0;   // 只算完整可播放的本地文件，不把已扫描当本地
      const remain = total ? Math.max(0, total - local) : 0;
      const scanned = a.scannedPages || a.page || 0;
      const head = `增量扫描到第 ${scanned}${a.pages ? '/' + a.pages : ''} 页（共 ${a.pages || '?'} 页 / ${total || '?'} 个作品）`;
      return ['', `${head}，本地可播放 ${local} 个${remain ? `，还有约 ${remain} 个未采，点「全量补漏」继续` : ''}${a.fresh ? `（本次新采 ${a.fresh}）` : ''}${a.failed ? `（失败 ${a.failed}）` : ''}`];
    }
    if (a.status === 'done') {
      const parts = [];
      if (a.pages) parts.push(`${a.pages} 页`);
      if (a.total) parts.push(`${a.total} 个作品`);
      const head = parts.length ? `采集完毕（共 ${parts.join(' / ')}）` : '采集完毕';
      if (!a.fresh) return ['ok', `${head}，没有新视频${a.failed ? `（失败 ${a.failed}）` : ''}`];
      return ['ok', `${head}，下载成功 ${a.fresh} 条${a.failed ? `（失败 ${a.failed}）` : ''}`];
    }
    if (a.status === 'fail') return ['bad', `✕ ${String(a.reason || '失败').slice(0, 60)}`];
    return ['', '等待采集'];
  };
  const paintAuthors = () => {
    const box = $('#caList'), rows = $('#caRows');
    if (!box || !rows) return;
    const avail = caItems.filter(selectable);
    const live = caItems.filter((a) => !a.hidden);
    const blockedN = live.filter((a) => a.blocked).length;
    const deletedN = caItems.length - live.length;
    const noSecN = live.filter(missingSec).length;
    const sum = $('#caSum');
    if (sum) {
      const visible = caItems.filter((a) => !a.hidden);
      const runN = visible.filter((a) => a.status === 'running').length;
      const runText = runN ? ` · 并行下载 ${runN} 位` : '';
      const sumSeen = avail.reduce((n, a) => n + (Number(a.seen) || 0), 0);
      const sumTotal = avail.reduce((n, a) => n + (Number(a.total) || 0), 0);
      const sumLocal = avail.reduce((n, a) => n + (Number(a.workCount) || 0), 0);   // 只算完整可播放的本地文件
      const workText = ` · 本地可播放 ${sumLocal}${sumTotal ? '/' + sumTotal : ''} 个作品 · 本轮已扫 ${sumSeen} 个`;
      const isPartial = (a) => a.status === 'partial' || (a.status === 'done' && /^增量/.test(String(a.reason || '')));
      sum.textContent = `共 ${live.length} 位 · 可采 ${avail.length} · 屏蔽 ${blockedN}${noSecN ? ` · 缺 MID ${noSecN}` : ''}${deletedN ? ` · 已移除 ${deletedN}` : ''} · 完成 ${avail.filter((a) => a.status === 'done' && !isPartial(a)).length}${avail.filter(isPartial).length ? ` · 增量完成 ${avail.filter(isPartial).length}` : ''} · 失败 ${avail.filter((a) => a.status === 'fail').length}${workText}${runText}`;
    }
    // 全列表都缺 MID 时，在列表顶部给一条可操作的修复提示，而不是只丢一句"缺 MID"
    let hint = $('#caNoSecHint');
    if (noSecN && !hint) {
      hint = document.createElement('div');
      hint.id = 'caNoSecHint';
      hint.className = 'nosec-hint';
      hint.innerHTML = '';
      const panel = box.closest('.cl-panel');
      if (panel) panel.insertBefore(hint, box);
    }
    if (hint) {
      if (noSecN) {
        hint.classList.remove('hidden');
        hint.innerHTML = `有 <b>${noSecN}</b> 位 UP 主缺少 MID（B站账号 ID），无法拉取视频。修复方式：<span class="link" id="noSecPaste">逐位粘贴主页链接补 MID</span> · <span class="link" id="noSecSearch">按昵称搜账号绑定</span> · <span class="link" id="noSecRepair">打开修复中心</span>`;
        const bind = async (a) => {
          const link = await askText(`补「${dispName(a)}」的 MID`, { placeholder: 'https://space.bilibili.com/123456789 或纯数字 MID', hint: '在B站 UP 主主页地址栏复制链接；补好后才能采集置顶与新视频' });
          if (!link) return;
          const m = String(link).match(/space\.bilibili\.com\/(\d{5,12})/) || String(link).match(/\b(\d{5,12})\b/);
          if (!m) return toast('没有识别到 MID（应为主页链接或 5–12 位数字）');
          const r = await window.idy.collectBindSec(a.id, link).catch((e) => ({ ok: false, error: e.message }));
          if (!r || !r.ok) return toast('补 MID 失败：' + ((r && r.error) || '未知错误'));
          toast((r.warning ? r.warning + '；' : '') + `已绑定 MID ${m[1]}`);
          await refreshAuthors();
        };
        const search = async (a) => {
          toast('正在搜索候选账号…');
          const list = await window.idy.authorCandidates(a.name).catch(() => []);
          if (!list || !list.length) return toast('没搜到候选，建议直接粘贴主页链接');
          const i = await pickModal(`为「${a.name}」选择B站账号`, list.map((c) => ({
            title: c.nickname || '(无昵称)', sub: `${fmtCount(c.followerCount)} 粉 · ${fmtCount(c.workCount)} 视频 · ${String(c.secUid || '').slice(0, 22)}…`, avatar: c.avatar,
          })));
          if (!(i >= 0 && i < list.length)) return;
          const r = await window.idy.collectBindSec(a.id, list[i].secUid).catch((e) => ({ ok: false, error: e.message }));
          if (!r || !r.ok) return toast('绑定失败：' + ((r && r.error) || '未知错误'));
          toast(`已绑定：${list[i].nickname || list[i].secUid}`);
          await refreshAuthors();
        };
        const noSecItems = caItems.filter(missingSec);
        const bindEl = $('#noSecPaste'), searchEl = $('#noSecSearch'), repEl = $('#noSecRepair');
        if (bindEl) bindEl.onclick = () => {
          const target = noSecItems[0];
          if (!target) return;
          bind(target);
        };
        if (searchEl) searchEl.onclick = () => {
          const target = noSecItems[0];
          if (!target) return;
          search(target);
        };
        if (repEl) repEl.onclick = () => { location.hash = '#/repair'; };
      } else {
        hint.classList.add('hidden');
        hint.innerHTML = '';
      }
    }
    const ps = $('#clPickSum');
    if (ps) ps.textContent = `选中 ${avail.filter((a) => picked.has(a.id)).length} / ${avail.length}`;
    const chk = $('#clAllChk');
    if (chk) chk.checked = avail.length > 0 && avail.every((a) => picked.has(a.id));
    const view = caItems.filter((a) => !a.hidden);
    const top = box.scrollTop;
    rows.innerHTML = '';
    if (!view.length) { rows.innerHTML = `<div class="muted cl-empty">${caItems.length ? '没有可显示的UP主' : '没有UP主'}</div>`; return; }
    for (const [viewIdx, a] of view.entries()) {
      const [cls, txt] = caDetail(a);
      const usable = selectable(a);
      const row = document.createElement('div');
      row.className = 'cl-row' + (a.status === 'running' ? ' running' : '') + (usable ? '' : ' dim') + (a.hidden ? ' removed' : '') + (a.blocked ? ' blocked' : '');
      row.dataset.id = a.id;
      const idx = document.createElement('span'); idx.className = 'idx'; idx.textContent = String(viewIdx + 1);
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.className = 'pi'; cb.disabled = !usable; cb.checked = usable && picked.has(a.id);
      const nm = document.createElement('div'); nm.className = 'nm';
      const nmT = document.createElement('div'); nmT.className = 'nm-t'; nmT.textContent = dispName(a);
      const nmS = document.createElement('div'); nmS.className = 'nm-s';
      const meta = [];
      if (a.alias && a.alias !== a.name) meta.push(`原名 ${a.name}`);
      meta.push(a.dirRel ? `→ ${a.dirRel}` : (a.group || '—'));
      meta.push(`本地 ${a.workCount || 0} 条`);
      if (a.blocked && !a.hidden) meta.push('已屏蔽');
      if (a.hidden) meta.push('已移除');
      nmS.textContent = meta.join(' · ');
      nmS.title = a.secUid || '';
      if (usable) {
        const openList = document.createElement('span');
        openList.className = 'cl-open-list';
        openList.textContent = '采集列表';
        openList.title = '打开该UP主采集列表：封面/标题预览、在线播放、多选后下载';
        openList.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); location.hash = '#/collect-author/' + encodeURIComponent(a.id); };
        nmS.appendChild(document.createTextNode(' · '));
        nmS.appendChild(openList);
      }
      nm.appendChild(nmT); nm.appendChild(nmS);
      const st = document.createElement('div');
      st.className = 'stt ' + (cls === 'ok' ? 'cl-st-ok' : cls === 'run' ? 'cl-st-run' : cls === 'bad' ? 'cl-st-bad' : 'cl-st-wait');
      st.textContent = txt; st.title = txt;
      row.appendChild(idx); row.appendChild(cb); row.appendChild(nm); row.appendChild(st);
      rows.appendChild(row);
    }
    box.scrollTop = top;
  };
  let caSig = '';
  let authorsReq = 0;
  const refreshAuthors = async () => {
    const seq = ++authorsReq;
    const r = await window.idy.collectList().catch(() => null);
    // 轮询/删除/采集事件会并发触发刷新：只认最后一次发出的请求，旧响应晚到不能把已删除的 UP 主又画回来
    if (seq !== authorsReq || !r || !$('#caList')) return;
    const first = !caItems.length;
    caItems = r.items || [];
    caRunning = !!r.running;
    caRetrying = !!r.retrying;
    caRetryStat = caRetrying ? (r.retry || caRetryStat) : null;
    caPaused = !!r.paused;
    caStopping = caRunning && !!r.stopping;
    if (first) for (const a of caItems) if (selectable(a)) picked.add(a.id);
    const ids = new Set(caItems.filter(selectable).map((a) => a.id));
    for (const id of [...picked]) if (!ids.has(id)) picked.delete(id);
    $('#caFull').disabled = caRunning;
    $('#caPick').disabled = caRunning;
    if ($('#caReset')) $('#caReset').disabled = caRunning;
    if ($('#caStop')) {
      $('#caStop').disabled = !caRunning || caStopping;
      $('#caStop').textContent = caStopping ? '正在停止…' : '停止';
    }
    if ($('#caPause')) {
      $('#caPause').disabled = !caRunning || caStopping;
      $('#caPause').textContent = caPaused ? '继续' : '暂停';
    }
    const cs = $('#colState');
    if (cs) cs.textContent = caRunning ? (caStopping ? '正在停止…' : (caPaused ? '已暂停' : (caRetrying ? (caRetryStat && caRetryStat.total ? `重试下载中 ${caRetryStat.done || 0}/${caRetryStat.total}（进行 ${caRetryStat.active || 0}）` : '重试下载中…') : '采集中…'))) : '空闲';
    for (const id of ['colQuality', 'colAudio', 'colMode']) {
      const el = $('#' + id);
      if (el) el.disabled = caRunning;
    }
    if ($('#collectList')) updateDlTools();
    const sig = JSON.stringify({ run: caRunning, retry: caRetrying, pause: caPaused, stop: caStopping, items: caItems.map((a) => [a.id, a.alias, a.name, a.hidden, a.blocked, a.group, a.dirRel, a.workCount, a.status, a.page, a.pages, a.total, a.seen, a.fresh, a.skipped, a.failed, a.reason]) });
    if (sig !== caSig) { caSig = sig; paintAuthors(); }
  };
  $('#caList').onclick = (e) => {
    const row = e.target.closest('.cl-row');
    if (!row) return;
    const a = caItems.find((x) => x.id === row.dataset.id);
    if (!a || !selectable(a)) return;
    const on = e.target.tagName === 'INPUT' ? e.target.checked : !picked.has(a.id);
    if (on) picked.add(a.id); else picked.delete(a.id);
    paintAuthors();
  };
  $('#clAllChk').onchange = (e) => {
    picked.clear();
    if (e.target.checked) for (const a of caItems) if (selectable(a)) picked.add(a.id);
    paintAuthors();
  };

  // 路径/空间小工具（UP主页脚、右键菜单用）
  const joinRoot = (rel) => {
    const root = String(STATE.sourceRoot || '').replace(/[\\/]+$/, '');
    const r = String(rel || '').replace(/\//g, '\\').replace(/^\\+/, '');
    return root && r ? root + '\\' + r : (root || '');
  };
  const fmtGB = (n) => (n / 1073741824).toFixed(1) + ' GB';

  // UP主行右键菜单：目录 / 主页 / 采集 / 状态 / 复制
  $('#caList').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.cl-row');
    if (!row) return;
    e.preventDefault(); e.stopPropagation();
    const a = caItems.find((x) => x.id === row.dataset.id);
    if (!a) return;
    const usable = selectable(a);
    const selIds = caItems.filter((x) => selectable(x) && picked.has(x.id)).map((x) => x.id);
    const items = [];
    if (a.dirRel) {
      const dir = joinRoot(a.dirRel);
      items.push({ label: '打开保存目录', run: async () => { const ok = await window.idy.reveal(dir); if (!ok) toast('目录不存在：' + dir); } });
      items.push({ label: '查看保存目录剩余空间', run: async () => {
        const r = await window.idy.dirSpace(dir).catch(() => null);
        if (!r) return toast('拿不到目录空间信息');
        toast(`可用 ${fmtGB(r.free)} / 共 ${fmtGB(r.total)} · ${r.dir}`);
      } });
      if (!a.hidden && !a.group) items.push({ label: '修改保存位置（迁移目录）', run: async () => {
        const cur = a.dirRel || a.name;
        const v = await askText(`修改保存位置（「${a.name}」）`, { value: cur, placeholder: '素材根目录下的目录名', hint: '会同时重命名磁盘目录并更新UP主/视频索引，目录名不能含 \\ / : * ? " < > |' });
        if (v === null || String(v).trim() === cur) return;
        const r = await window.idy.projectsRenameDir(a.id, String(v).trim()).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改保存位置失败：' + ((r && r.error) || ''));
        toast(`已迁移目录 → ${r.dirRel}`);
        await refreshAuthors();
      } });
      items.push({ sep: true });
    }
    if (!a.hidden) items.push({ label: '打开UP主主页', run: () => { location.hash = '#/author/' + encodeURIComponent(a.id); } });
    if (a.secUid) items.push({ label: '打开B站主页', run: () => window.idy.openExternal('https://space.bilibili.com/' + a.secUid) });
    items.push({ sep: true });
    if (usable && !caRunning) {
      items.push({ label: '采集该UP主', run: () => startCollect({ onlyPending: false, authorIds: [a.id] }, () => `已开始采集「${dispName(a)}」`) });
      if (picked.has(a.id) && selIds.length > 1) items.push({ label: `采集选中UP主（${selIds.length} 位）`, run: () => startCollect({ onlyPending: false, authorIds: selIds }, (r) => `已开始采集 ${r.started} 位UP主`) });
    }
    items.push({ label: '重置该UP主采集状态', run: async () => { await window.idy.collectStateReset(a.id).catch(() => { }); await refreshAuthors(); toast('已重置「' + dispName(a) + '」的采集状态'); } });
    items.push({ sep: true });
    if (!a.hidden) {
      items.push({ label: '修改自定义名称', run: async () => {
        const v = await askText(`修改自定义名称（原名称：${a.name}）`, { value: a.alias || '', placeholder: '留空则显示原名称', hint: '只影响显示，不改磁盘目录和原名称' });
        if (v === null) return;
        const r = await window.idy.collectAuthorEdit(a.id, { alias: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
        toast('已保存自定义名称');
        await refreshAuthors();
      } });
    if (a.secUid) {
      items.push({ label: '修改 MID', run: async () => {
        const v = await askText(`修改 MID（「${a.name}」）`, { value: a.secUid || '', placeholder: '123456…', hint: '留空表示清空；格式不对或与其他UP主冲突会保存失败' });
        if (v === null) return;
        const r = await window.idy.collectAuthorEdit(a.id, { secUid: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
        toast(r.warning || '已保存 MID');
        await refreshAuthors();
      } });
    } else if (!a.group) {
      // 缺 MID：菜单直接给出可执行的两种补绑方式，并说明原因
      items.push({ label: '补 MID（粘贴主页链接）', run: async () => {
        const link = await askText(`补「${dispName(a)}」的 MID`, { placeholder: 'https://space.bilibili.com/123456789 或纯数字 MID', hint: '在B站 UP 主主页地址栏复制链接；补好后才能采集置顶与新视频' });
        if (!link) return;
        const m = String(link).match(/space\.bilibili\.com\/(\d{5,12})/) || String(link).match(/\b(\d{5,12})\b/);
        if (!m) return toast('没有识别到 MID（应为主页链接或 5–12 位数字）');
        const r = await window.idy.collectBindSec(a.id, link).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('补 MID 失败：' + ((r && r.error) || ''));
        toast((r.warning ? r.warning + '；' : '') + `已绑定 MID ${m[1]}`);
        await refreshAuthors();
      } });
      items.push({ label: '按昵称搜账号绑定', run: async () => {
        toast('正在搜索候选账号…');
        const list = await window.idy.authorCandidates(a.name).catch(() => []);
        if (!list || !list.length) return toast('没搜到候选，建议直接粘贴主页链接');
        const i = await pickModal(`为「${a.name}」选择B站账号`, list.map((c) => ({
          title: c.nickname || '(无昵称)', sub: `${fmtCount(c.followerCount)} 粉 · ${fmtCount(c.workCount)} 视频 · ${String(c.secUid || '').slice(0, 22)}…`, avatar: c.avatar,
        })));
        if (!(i >= 0 && i < list.length)) return;
        const r = await window.idy.collectBindSec(a.id, list[i].secUid).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('绑定失败：' + ((r && r.error) || ''));
        toast(`已绑定：${list[i].nickname || list[i].secUid}`);
        await refreshAuthors();
      } });
    }
      items.push({ label: a.blocked ? '取消屏蔽（恢复参与采集）' : '暂时屏蔽（暂停采集，保留视频）', run: async () => {
        const r = await window.idy.collectAuthorBlock(a.id, !a.blocked).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('操作失败：' + ((r && r.error) || ''));
        toast(a.blocked ? `已取消屏蔽：${dispName(a)}` : `已屏蔽（暂停采集）：${dispName(a)}`);
        await refreshAuthors();
      } });
      items.push({ label: '从采集列表删除（保留本地视频）', run: async () => {
        if (!confirm(`从采集列表删除「${dispName(a)}」？\n\n· 今后不再自动采集该UP主的新视频\n· 已有视频不会删除或移入回收站，仍可正常浏览\n· 可在「UP主项目管理 → 显示已删除」里恢复采集`)) return;
        const r = await window.idy.collectAuthorDelete(a.id).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('删除失败：' + ((r && r.error) || ''));
        toast(`已移出采集列表：${dispName(a)}，本地视频不受影响`);
        await refreshAuthors();
      } });
    } else {
      items.push({ label: '恢复UP主（清除删除标记）', run: async () => {
        const r = await window.idy.collectAuthorRestore(a.id).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('恢复失败：' + ((r && r.error) || ''));
        toast(`已恢复UP主：${dispName(a)}`);
        await refreshAuthors();
      } });
    }
    items.push({ label: '打开UP主管理', run: () => { location.hash = '#/projects'; } });
    items.push({ sep: true });
    items.push({ label: '复制UP主名称', run: () => copyText(a.name || '', '已复制') });
    if (a.secUid) {
      items.push({ label: '复制 MID', run: () => copyText(a.secUid, '已复制') });
      items.push({ label: '复制UP主主页链接', run: () => copyText('https://space.bilibili.com/' + a.secUid, '已复制') });
    }
    showCtx(e.clientX, e.clientY, items);
  });

  // —— 右：下载列表（逐条实时更新）——
  let recentRows = [];
  const RECENT_MAX = 4000;
  const recentEls = new Map();
  // 下载中的行固定排在最上面（其余保持原有先后，不来回跳）
  const sortRecentDesc = (rows) => {
    const dl = [], rest = [];
    for (const r of rows || []) ((r && r.status === 'downloading') ? dl : rest).push(r);
    return dl.concat(rest);
  };
  const recentInsertPos = (status) => {
    if (status === 'downloading') return 0;
    let k = 0;
    while (k < recentRows.length && recentRows[k] && recentRows[k].status === 'downloading') k++;
    return k;
  };
  const placeRecentEl = (el, idx) => {
    const rowsEl = $('#clRows');
    if (!el || !rowsEl) return;
    const next = recentRows[idx + 1];
    const ref = next && next.rid ? recentEls.get(next.rid) : null;
    if (ref && ref !== el) rowsEl.insertBefore(el, ref);
    else if (!ref) rowsEl.appendChild(el);
  };
  const dlPicked = new Set();
  let dlRunning = false;
  const dlFailed = (r) => r && r.status === 'fail' && !!r.awemeId;
  const rowStatus = (r) => {
    if (r.status === 'done') return ['cl-st-ok', '下载成功', 0];
    if (r.status === 'fail') return ['cl-st-bad', r.reason ? `失败：${r.reason}` : '下载失败', 0];
    if (r.status === 'wait') return ['cl-st-wait', r.reason || '已暂停', 0];
    if (r.status === 'pending') return ['cl-st-wait', r.reason || '待下载', 0];
    if (r.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Math.round(Number(r.progress) || 0)));
      const ph = r.phase === 'audio' ? '音频 ' : r.phase === 'merge' ? '合并 ' : r.phase === 'video' ? '视频 ' : '';
      const sp = Number(r.speed) || 0, eta = Number(r.eta) || 0;
      const spTxt = sp > 0 ? ` · ${(sp / 1048576).toFixed(1)}MB/s` : '';
      const etaTxt = eta > 0 ? ` · 剩${eta >= 60 ? Math.ceil(eta / 60) + '分' : Math.ceil(eta) + '秒'}` : '';
      return ['cl-st-run', r.progress ? `下载中 ${ph}${pct}%${spTxt}${etaTxt}` : '准备下载…', pct];
    }
    return ['cl-st-run', '准备下载…', 0];
  };
  const syncRecentRow = (row, r) => {
    const u = row._ui; if (!u) return;
    row.dataset.rid = r.rid || '';
    u.cb.disabled = !dlFailed(r) || dlRunning;
    u.cb.checked = dlFailed(r) && dlPicked.has(r.rid);
    u.nm.textContent = r.author || '';
    u.ds.textContent = r.desc || (r.awemeId ? `（视频 ${r.awemeId}）` : '（无标题）');
    u.ds.title = r.desc || r.awemeId || '';
    u.du.textContent = fmtDur(r.durationMs);
    u.qly.textContent = r.qualityLabel || '—';
    u.qly.title = r.qualityLabel ? `清晰度：${r.qualityLabel}${r.width && r.height ? `（${r.width}×${r.height}）` : ''}` : '清晰度：未记录（重新下载后显示）';
    u.aq.textContent = r.audioLabel || '—';
    u.aq.title = r.audioLabel ? `音质：${r.audioLabel}${r.audioCodec ? `（${r.audioCodec}）` : ''}` : '音质：未记录（重新下载后显示）';
    const [cls, txt, pct] = rowStatus(r);
    u.st.className = 'stt2 ' + cls; u.st.textContent = txt; u.st.title = txt;
    if (pct > 0) { row.classList.add('dling'); row.style.setProperty('--p', pct + '%'); }
    else { row.classList.remove('dling'); row.style.removeProperty('--p'); }
  };
  const makeRecentRow = (r) => {
    const row = document.createElement('div'); row.className = 'cl-row';
    const idx = document.createElement('span'); idx.className = 'idx';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.className = 'pi dl-chk';
    const nm = document.createElement('div'); nm.className = 'nm2';
    const ds = document.createElement('div'); ds.className = 'ds';
    const du = document.createElement('div'); du.className = 'du';
    const qly = document.createElement('div'); qly.className = 'qly';
    const aq = document.createElement('div'); aq.className = 'aq';
    const st = document.createElement('div'); st.className = 'stt2';
    row.appendChild(idx); row.appendChild(cb); row.appendChild(nm); row.appendChild(ds); row.appendChild(du); row.appendChild(qly); row.appendChild(aq); row.appendChild(st);
    row._ui = { cb, nm, ds, du, qly, aq, st };
    syncRecentRow(row, r);
    return row;
  };
  const updateDlTools = () => {
    const failRows = recentRows.filter(dlFailed);
    for (const rid of [...dlPicked]) if (!failRows.some((r) => r.rid === rid)) dlPicked.delete(rid);
    const busyRetry = dlRunning || caRunning;
    const retryLabel = (dlRunning || caRetrying)
      ? (caRetryStat && caRetryStat.total ? `重试中 ${caRetryStat.done || 0}/${caRetryStat.total}…` : '重试中…')
      : caRunning ? '采集中…' : '';
    const pendN = recentRows.filter((r) => r && r.status === 'pending').length;
    const downN = recentRows.filter((r) => r && r.status === 'downloading').length;
    const count = $('#dlCount');
    if (count) count.textContent = `共 ${recentRows.length} 条 · 待下载 ${pendN} · 下载中 ${downN} · 失败 ${failRows.length}`;
    const sum = $('#dlPickSum');
    if (sum) sum.textContent = `选中失败 ${dlPicked.size}`;
    const selectBtn = $('#dlSelectFail');
    if (selectBtn) {
      selectBtn.disabled = busyRetry || !failRows.length;
      selectBtn.textContent = dlPicked.size === failRows.length && failRows.length ? '已全选失败' : '一键选中失败';
    }
    const clearBtn = $('#dlClearSel');
    if (clearBtn) clearBtn.disabled = dlRunning || !dlPicked.size;
    const clearAllBtn = $('#dlClearAll');
    if (clearAllBtn) clearAllBtn.disabled = busyRetry || !recentRows.length;
    const selBtn = $('#dlRetrySel');
    if (selBtn) { selBtn.disabled = busyRetry || !dlPicked.size; selBtn.textContent = retryLabel || `重试选中${dlPicked.size ? `（${dlPicked.size}）` : ''}`; }
    const allBtn = $('#dlRetryFail');
    if (allBtn) { allBtn.disabled = busyRetry || !failRows.length; allBtn.textContent = retryLabel || `重试全部失败${failRows.length ? `（${failRows.length}）` : ''}`; }
  };
  const paintRecent = () => {
    const box = $('#collectList'), rows = $('#clRows');
    if (!box || !rows) return;
    recentRows = sortRecentDesc(recentRows);
    recentEls.clear();
    if (!recentRows.length) { rows.innerHTML = '<div class="muted cl-empty">还没有下载记录</div>'; updateDlTools(); return; }
    const top = box.scrollTop;
    rows.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const r of recentRows) {
      const row = makeRecentRow(r);
      if (r.rid) recentEls.set(r.rid, row);
      frag.appendChild(row);
    }
    rows.appendChild(frag);
    box.scrollTop = top;
    updateDlTools();
  };
  let recentRaf = 0;
  const scheduleRecentPaint = () => {
    if (recentRaf) return;
    recentRaf = requestAnimationFrame(() => { recentRaf = 0; paintRecent(); });
  };
  onLeave(() => { if (recentRaf) { cancelAnimationFrame(recentRaf); recentRaf = 0; } });
  const refreshRecent = async () => {
    recentRows = sortRecentDesc(((await window.idy.collectRecent().catch(() => [])) || []).slice(0, RECENT_MAX));
    if ($('#collectList')) paintRecent();
  };
  const retryDownloads = async (rids) => {
    if (dlRunning) return;
    if (caRunning) return toast('采集中，请先停止采集再重试失败项');
    const hasRids = Array.isArray(rids) && rids.length;
    if (hasRids) {
      for (const rid of rids) {
        const r = recentRows.find((x) => x.rid === rid);
        if (r && dlFailed(r)) dlPicked.add(rid);
      }
    }
    if (!hasRids && !recentRows.some(dlFailed)) return toast('没有失败的下载记录');
    if (hasRids && !rids.some((rid) => dlPicked.has(rid))) return toast('请选择失败记录');
    dlRunning = true; updateDlTools();
    try {
      const opt = hasRids ? { rids: rids.filter((rid) => dlPicked.has(rid)) } : {};
      const res = await window.idy.collectRetryRecent(opt).catch((err) => ({ ok: false, error: err.message }));
      if (!res || !res.ok) { toast((res && res.error) || '重试失败'); return; }
      dlPicked.clear();
      toast(res.stopped
        ? `重试已停止：成功 ${res.success} 条${res.failed ? `，失败 ${res.failed} 条` : ''}`
        : `重试完成：成功 ${res.success} 条${res.failed ? `，仍失败 ${res.failed} 条` : ''}${res.truncated ? '；单次最多 1000 条，可再次点击继续' : ''}`);
      await refreshRecent();
      await refreshAuthors();
    } finally {
      dlRunning = false;
      updateDlTools();
    }
  };
  $('#dlRetryFail').onclick = () => retryDownloads(null);
  $('#dlRetrySel').onclick = () => retryDownloads([...dlPicked]);
  $('#dlSelectFail').onclick = () => {
    dlPicked.clear();
    for (const r of recentRows.filter(dlFailed)) if (r.rid) dlPicked.add(r.rid);
    paintRecent();
  };
  $('#dlClearSel').onclick = () => {
    dlPicked.clear();
    paintRecent();
  };
  $('#dlClearAll').onclick = async () => {
    if (dlRunning || caRunning) return toast('采集中，请先停止再清空');
    if (!recentRows.length) return;
    if (!confirm('清空右侧下载记录？不会删除已下载的本地视频文件')) return;
    const ok = await window.idy.collectRecentClear().catch(() => false);
    if (!ok) return toast('采集中，请先停止再清空');
    dlPicked.clear();
    recentRows = [];
    paintRecent();
    toast('已清空下载记录');
  };
  $('#clRows').addEventListener('click', (e) => {
    const cb = e.target.closest('.dl-chk');
    if (!cb) return;
    const row = cb.closest('.cl-row');
    const r = row && recentRows.find((x) => x.rid === row.dataset.rid);
    if (!r || !dlFailed(r)) return;
    if (cb.checked) dlPicked.add(r.rid); else dlPicked.delete(r.rid);
    updateDlTools();
  });

  // 下载列表右键菜单：播放 / 定位文件与UP主 / 打开网页 / 复制
  const locateAuthor = (authorId) => {
    const row = $('#caList') && $('#caList').querySelector(`.cl-row[data-id="${authorId}"]`);
    if (!row) return toast('左侧列表里没有这位UP主');
    row.scrollIntoView({ block: 'center' });
    row.classList.add('hl');
    setTimeout(() => { try { row.classList.remove('hl'); } catch { } }, 1800);
  };
  $('#collectList').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.cl-row');
    if (!row || !row.dataset.rid) return;
    e.preventDefault(); e.stopPropagation();
    const r = recentRows.find((x) => x.rid === row.dataset.rid);
    if (!r) return;
    const author = caItems.find((x) => x.name === r.author || x.alias === r.author) || null;
    const url = r.awemeId ? ('https://www.bilibili.com/' + 'video/' + r.awemeId) : '';
    const items = [
      ...(dlFailed(r) ? [{ label: '重新下载这条', run: () => retryDownloads([r.rid]) }, { sep: true }] : []),
      { label: '播放视频', run: async () => {
        if (!r.awemeId) return toast('没有视频 ID');
        const id = await window.idy.dyLocalWork(r.awemeId).catch(() => null);
        if (!id) return toast(r.status === 'done' ? '本地库里没有这条（可先扫描素材目录）' : '还没下载成功，无法播放');
        openWork(id);
      } },
      { label: '打开文件所在位置', run: async () => {
        const p = r.file || (r.dir ? joinRoot(r.dir) : '');
        if (!p) return toast('没有保存路径记录');
        const ok = await window.idy.reveal(p);
        if (!ok) toast('文件不存在：' + p);
      } },
      { label: '定位采集项目', run: () => { if (author) locateAuthor(author.id); else toast('左侧列表里没有这位UP主'); } },
      { sep: true },
      { label: '打开视频网页', run: () => { if (url) window.idy.openExternal(url); else toast('没有视频 ID'); } },
      { label: '打开对应UP主B站主页', run: () => { if (author && author.secUid) window.idy.openExternal('https://space.bilibili.com/' + author.secUid); else toast('这位UP主没有 MID'); } },
      { label: '查看UP主主页', run: () => { if (author) location.hash = '#/author/' + encodeURIComponent(author.id); else toast('左侧列表里没有这位UP主'); } },
      { sep: true },
      { label: '复制视频标题', run: () => copyText(r.desc || '', '已复制标题') },
      ...(url ? [{ label: '复制B站链接', run: () => copyText(url, '已复制链接') }] : []),
      ...(r.reason ? [{ label: '复制失败原因', run: () => copyText(r.reason, '已复制') }] : [])
    ];
    showCtx(e.clientX, e.clientY, items);
  });
  onLeave(window.idy.onCollectItem((e) => {
    if (!$('#collectList') || !e) return;
    const rowsEl = $('#clRows');
    if (!rowsEl) return;
    if (e.clear) {
      recentRows = [];
      recentEls.clear();
      dlPicked.clear();
      paintRecent();
      return;
    }
    const rid = e.rid || '';
    const i = rid ? recentRows.findIndex((x) => x.rid && x.rid === rid) : -1;
    const emptyEl = rowsEl.querySelector('.cl-empty');
    if (emptyEl) emptyEl.remove();
    let el = rid ? recentEls.get(rid) : null;
    if (i >= 0) {
      const wasDl = recentRows[i] && recentRows[i].status === 'downloading';
      const isDl = e.status === 'downloading';
      recentRows[i] = e;
      if (!el) {
        el = makeRecentRow(e);
        if (rid) recentEls.set(rid, el);
        placeRecentEl(el, i);
      } else {
        syncRecentRow(el, e);
      }
      if (isDl && i > 0) {
        // 拿到下载槽开始下载：移到最上面，保证正在下的任务始终可见
        recentRows.splice(i, 1); recentRows.unshift(e);
        placeRecentEl(el, 0);
      } else if (wasDl && !isDl) {
        // 下载结束/失败：让出置顶区，排到仍在下载的行后面
        recentRows.splice(i, 1);
        const k = recentInsertPos(e.status);
        recentRows.splice(k, 0, e);
        placeRecentEl(el, k);
      }
    } else {
      const k = recentInsertPos(e.status);
      recentRows.splice(k, 0, e);
      el = makeRecentRow(e);
      if (rid) recentEls.set(rid, el);
      placeRecentEl(el, k);
      if (recentRows.length > RECENT_MAX) {
        const drop = recentRows.pop();
        if (drop && drop.rid) {
          const de = recentEls.get(drop.rid);
          if (de) de.remove();
          recentEls.delete(drop.rid);
        }
      }
    }
    updateDlTools();
  }));
  onLeave(window.idy.onCollectAuthor((a) => {
    if (!$('#caList') || !a || !a.id) return;
    const i = caItems.findIndex((x) => x.id === a.id);
    if (i >= 0) { caItems[i] = { ...caItems[i], ...a }; paintAuthors(); }
  }));
  onLeave(window.idy.onCollect((p) => {
    if (!p) return;
    if (p.type === 'state') {
      if (!p.retrying) caRetryStat = null;
      else if (p.retry) caRetryStat = p.retry;
      if ($('#collectList')) updateDlTools();
    }
    if ($('#caList') && (p.type === 'done' || p.summary || p.type === 'state')) refreshAuthors();
  }));

  let pollTimer = 0;
  onLeave(() => { if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; } });
  const ensurePoll = () => {
    clearInterval(pollTimer);
    let idleTick = 0;
    pollTimer = setInterval(() => {
      if (!$('#caList')) { clearInterval(pollTimer); return; }
      // 采集中 1.2 秒刷新；空闲时每 5 次（约 6 秒）查一次，仍能发现后台定时追更
      if (!caRunning && (++idleTick % 5 !== 0)) return;
      refreshAuthors();
    }, 1200);
  };
  let collectStarting = false;
  const startCollect = async (opts, tip) => {
    if (collectStarting) return;   // 连点按钮时不能重复发起采集
    collectStarting = true;
    try {
      const r = await window.idy.collectAll(opts).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast((r && r.error) || '启动失败');
      toast(tip(r));
      // 只采一个作者时，直接进该作者的采集列表页（封面/标题/悬停预览/多选下载），后台继续跑
      if (Array.isArray(opts.authorIds) && opts.authorIds.length === 1) {
        location.hash = '#/collect-author/' + encodeURIComponent(opts.authorIds[0]);
        return;
      }
      await refreshAuthors();
      await refreshRecent();
      ensurePoll();
    } finally { collectStarting = false; }
  };
  // 两个入口：开始采集（增量追新）/ 全量补漏（深翻历史，含续采未完成）
  // 勾选了UP主就只对勾选的生效；没勾选时默认全部可采UP主
  const resolveScope = () => {
    const allIds = caItems.filter(selectable).map((a) => a.id);
    const selectedIds = allIds.filter((id) => picked.has(id));
    const ids = selectedIds.length ? selectedIds : [];
    return { allIds, selectedIds, ids, scopeText: selectedIds.length ? `选中的 ${selectedIds.length} 位` : `全部 ${allIds.length} 位` };
  };
  $('#caPick').onclick = async () => {
    const { allIds, selectedIds, scopeText } = resolveScope();
    if (!allIds.length) return toast('采集列表里没有可采集的UP主（需有 MID 且未被屏蔽）');
    const ids = selectedIds.length ? selectedIds : allIds;
    const mode = $('#colMode') ? $('#colMode').value : 'download';
    if (!confirm(`增量更新${scopeText}UP主？\n\n· 模式：${mode === 'collect' ? '仅采集（只保存列表元数据，不下载视频；随后可在采集列表多选下载）' : '边采集边下载'}\n· 只追最新：连续 2 页已被采集覆盖（已有/主动跳过/过滤）就停，快\n· 手动跳着下载的零散视频不算覆盖，不会让增量误判已追平\n· 本地已有的自动跳过，不会重复下载\n· 想补齐更早历史请点「全量补漏」`)) return;
    startCollect({ onlyPending: false, authorIds: ids, collectMode: mode }, (r) => `已开始增量更新 ${r.started} 位UP主`);
  };
  $('#caFull').onclick = async () => {
    const { allIds, selectedIds, scopeText } = resolveScope();
    if (!allIds.length) return toast('采集列表里没有可采集的UP主（需有 MID 且未被屏蔽）');
    const mode = $('#colMode') ? $('#colMode').value : 'download';
    const choice = await pickModal(`全量补漏${scopeText}UP主`, [
      { title: '不包含主动不下载的视频（推荐）', sub: `跳过你之前在采集列表里未勾选的视频；${mode === 'collect' ? '仅采集元数据' : '边采集边下载'}，从最新翻到最早补齐其余历史缺口` },
      { title: '包含并下载主动不下载的视频', sub: '把之前主动不下载的视频也重新纳入本次全量补漏；请求量更大' },
    ]);
    if (choice < 0) return;
    const includeSkipped = choice === 1;
    startCollect({ onlyPending: false, authorIds: selectedIds.length ? selectedIds : allIds, fullScan: true, includeSkipped, collectMode: mode }, (r) => `已开始全量补漏 ${r.started} 位UP主${includeSkipped ? '（含主动不下载的视频）' : ''}`);
  };
  $('#caStop').onclick = async () => {
    if (caStopping) return;
    caStopping = true;
    if ($('#caStop')) { $('#caStop').disabled = true; $('#caStop').textContent = '正在停止…'; }
    if ($('#colState')) $('#colState').textContent = '正在停止…';
    if ($('#caSum')) $('#caSum').textContent = caRetrying ? '正在停止重试下载…' : '正在停止…当前这条下完即结束';
    const ok = await window.idy.dyCollectStop().catch((e) => { toast('停止失败：' + (e.message || '未知错误')); return false; });
    if (!ok) {
      caStopping = false;
      await refreshAuthors();
      return;
    }
    toast(caRetrying ? '已请求停止重试下载' : '已请求停止，当前这条下完就收手');
    refreshAuthors();
  };
  $('#caPause').onclick = async () => {
    const epoch = ROUTE_EPOCH;
    const r = await window.idy.dyCollectPause(!caPaused).catch(() => null);
    if (!routeAlive(epoch)) return;
    if (!r || !r.ok) return toast('当前没有运行中的采集或重试任务');
    caPaused = !!r.paused;
    const btn = $('#caPause');
    if (btn) btn.textContent = caPaused ? '继续' : '暂停';
    toast(caPaused ? '已暂停：已中断当前下载（分片保留），点「继续」自动续传' : (r.retrying ? '已继续重试下载，断点续传中' : '已继续采集，断点续传中'));
    refreshAuthors();
  };
  $('#caReset').onclick = async () => {
    if (caRunning) return toast('采集中，请先停止采集再重置状态');
    if (!confirm('重置所有UP主的采集状态？（不会删除已下载视频）')) return;
    await window.idy.collectStateReset().catch(() => { });
    await refreshAuthors();
    toast('已重置采集状态');
  };
  $('#colSettingsBtn').onclick = () => { settingsSec = 'collect'; location.hash = '#/settings'; };
  $('#colProjectsBtn').onclick = () => { location.hash = '#/projects'; };
  const showImportResult = (r, verb) => {
    if (!r || !r.ok) { if (r && r.canceled) return; toast((verb || '导入') + '失败：' + ((r && r.error) || '未知错误')); return; }
    const parts = [];
    if (r.added) parts.push(`新增 ${r.added}`);
    if (r.existing) parts.push(`已存在 ${r.existing}`);
    if (r.restored) parts.push(`恢复 ${r.restored}`);
    if (r.failed) parts.push(`失败 ${r.failed}`);
    toast(`${verb || '导入'}完成：${parts.join(' · ') || '没有变化'}${r.errors && r.errors.length ? '｜首个失败：' + r.errors[0] : ''}`);
    return true;
  };
  $('#dlExportBtn').onclick = async () => {
    const r = await window.idy.collectExportRecent().catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; toast('导出失败：' + ((r && r.error) || '')); return; }
    toast(`已导出 ${r.count} 条下载记录 → ${r.path}`);
  };
  $('#dlImportBtn').onclick = async () => {
    const r = await window.idy.collectImportRecent().catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; toast('导入失败：' + ((r && r.error) || '')); return; }
    toast(`下载列表导入完成：新增 ${r.added} 条${r.skipped ? ` · 跳过重复 ${r.skipped}` : ''}`);
    await refreshRecent();
  };

  // —— 按链接临时采集（折叠）——
  $('#colExportBtn').onclick = async () => {
    const fi = await pickModal('导出采集列表格式', [{ title: 'JSON（完整备份）', sub: '可原样导入' }, { title: 'CSV（Excel 可打开）', sub: '' }, { title: 'TXT（制表符分隔）', sub: '' }]);
    if (fi < 0) return;
    const fmt = ['json', 'csv', 'txt'][fi];
    const r = await window.idy.collectExportList({ format: fmt }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; return toast('导出失败：' + ((r && r.error) || '')); }
    toast(`已导出 ${r.count} 位UP主 → ${r.path}`);
  };
  $('#colImportBtn').onclick = async () => {
    const r = await window.idy.collectImportList({ title: '导入采集列表（JSON / CSV / TXT）' }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; return toast('导入失败：' + ((r && r.error) || '')); }
    toast(`导入完成：新增 ${r.added} · 已存在 ${r.existing} · 恢复 ${r.restored} · 失败 ${r.failed}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`);
    if (typeof renderRoute === 'function') renderRoute(); else location.reload();
  };
  let streamPick = null;
  $('#collectInput').addEventListener('input', () => {
    if (!streamPick) return;
    streamPick = null;
    if ($('#collectSum')) $('#collectSum').textContent = '链接内容已修改，请重新点「探流选择」';
  });
  $('#probeStreamBtn').onclick = async () => {
    const epoch = ROUTE_EPOCH;
    const input = $('#collectInput');
    const text = input ? input.value.trim() : '';
    const first = (text.split(/\r?\n/).map((x) => x.trim()).find(Boolean)) || '';
    if (!first) return toast('输入框里先放一个 B站视频链接 / BV号 / av号');
    const btn = $('#probeStreamBtn'); if (!btn || btn.disabled) return;
    btn.disabled = true; btn.textContent = '探流中…';
    const r = await window.idy.inspectStream(first).catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch) || !btn.isConnected) return;   // 已离开采集页，别再弹窗/改旧按钮
    btn.disabled = false; btn.textContent = '探流选择';
    if (!r || !r.ok) return toast('探流失败：' + ((r && r.error) || '未知错误'));
    const bw = (b) => b ? (b / 1e6).toFixed(1) + ' Mbps' : '';
    const vs = r.videos || [];
    if (!vs.length) return toast('没有可用视频流');
    const vi = await pickModal('选择视频流（清晰度 / 编码）', vs.map((v) => ({ title: `${v.height ? v.height + 'P' : '未知清晰度'} · ${v.codecs || '?'} · 编号 ${v.id}`, sub: bw(v.bandwidth) })));
    if (vi < 0 || !routeAlive(epoch)) return;
    let aKey = '';
    const as = r.audios || [];
    if (as.length) {
      const ai = await pickModal('选择音频流（可关掉弹窗用默认）', as.map((a) => ({ title: `${a.codecs || '音频'} · 编号 ${a.id}`, sub: bw(a.bandwidth) })));
      if (!routeAlive(epoch)) return;
      if (ai >= 0) aKey = as[ai].key;
    }
    let partNo = 0;
    const pgs = r.pages || [];
    if (pgs.length > 1) {
      const pi = await pickModal('选择分 P（关闭弹窗 = 全部下载）', pgs.map((p) => ({ title: 'P' + p.page + ' ' + (p.part || ''), sub: p.duration ? Math.round(p.duration) + ' 秒' : '' })));
      if (!routeAlive(epoch)) return;
      if (pi >= 0) partNo = Number(pgs[pi].page) || 0;
    }
    if (!routeAlive(epoch) || !$('#collectSum')) return;
    streamPick = { bvid: r.bvid, inputId: r.inputId || '', videoKey: vs[vi].key, audioKey: aKey, part: partNo };
    $('#collectSum').textContent = `已选流：${vs[vi].height ? vs[vi].height + 'P' : '清晰度 ' + vs[vi].id} ${vs[vi].codecs}${partNo ? ' · P' + partNo : (pgs.length > 1 ? ' · 全部分P' : '')}，点「采集链接」生效`;
    toast('已选择流');
  };
  $('#taskExportBtn').onclick = async () => {
    const text = $('#collectInput').value.trim();
    if (!text) return toast('先粘贴链接再导出');
    const r = await window.idy.taskFileExport(text).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; return toast('导出失败：' + ((r && r.error) || '')); }
    toast(`已导出 ${r.count} 条任务 → ${r.path}`);
  };
  $('#taskImportBtn').onclick = async () => {
    const r = await window.idy.taskFileImport().catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; return toast('导入失败：' + ((r && r.error) || '')); }
    const ta = $('#collectInput');
    ta.value = ta.value.trim() ? ta.value.trim() + '\n' + r.text : r.text;
    if (streamPick) { streamPick = null; if ($('#collectSum')) $('#collectSum').textContent = '已导入新链接，请重新点「探流选择」'; }
    toast(`已导入 ${r.count} 条任务到输入框`);
  };
  $('#collectGo').onclick = async () => {
    const text = $('#collectInput').value.trim();
    if (!text) return toast('先粘贴链接');
    const btn = $('#collectGo');
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '采集中…';
    $('#collectSum').textContent = '采集中…';
    try {
      const r = await window.idy.dyCollect({ text, streamPick }).catch((err) => ({ ok: false, error: err.message }));
      if (!btn.isConnected) return;   // 已离开采集页，别再操作旧页面
      if (!r || !r.ok) { $('#collectSum').textContent = ''; return toast('采集失败：' + ((r && r.error) || '未知原因')); }
      $('#collectSum').textContent = `下载 ${r.downloaded} · 跳过 ${r.skipped} · 失败 ${r.failed}` + (r.qualityNotice ? ` · ${r.qualityNotice}` : '');
      toast(`采集完成：下载 ${r.downloaded} 条`);
      await refreshRecent();
      await refreshAuthors();
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '采集链接'; }
    }
  };

  let quickSaved = { quality: '127', audioPrefer: 'aac' };
  let quickTouchSeq = 0;
  const applyQuick = (v) => {
    if ($('#colQuality')) $('#colQuality').value = String(v.quality || 127);
    if ($('#colAudio')) $('#colAudio').value = v.audioPrefer || 'aac';
  };
  window.idy.collectSettings().then((cs) => {
    if (!cs || quickTouchSeq) return;   // 用户已经改过设置，别再用旧读取结果覆盖
    quickSaved = { quality: String(cs.quality || 127), audioPrefer: cs.audioPrefer || 'aac' };
    applyQuick(quickSaved);
    if ($('#colMode')) $('#colMode').value = cs.collectMode === 'collect' ? 'collect' : 'download';
  }).catch(() => {});
  const saveQuickMedia = async () => {
    const q = $('#colQuality'), a = $('#colAudio');
    if (!q || !a) return;
    const seq = ++quickTouchSeq;
    const next = { quality: q.value, audioPrefer: a.value };
    const cs = await window.idy.collectSettings({ quality: Number(next.quality) || 127, audioPrefer: next.audioPrefer }).catch(() => null);
    if (seq !== quickTouchSeq || !$('#colQuality')) return;
    if (!cs) {
      applyQuick(quickSaved);   // 保存失败回滚控件，避免界面显示的其实没保存
      return toast('保存失败，已恢复上次设置');
    }
    quickSaved = { quality: String(cs.quality || 127), audioPrefer: cs.audioPrefer || 'aac' };
    applyQuick(quickSaved);
    toast(`下载设置：${$('#colQuality').selectedOptions[0].textContent} · ${$('#colAudio').selectedOptions[0].textContent}`);
  };
  $('#colQuality').onchange = saveQuickMedia;
  $('#colAudio').onchange = saveQuickMedia;
  if ($('#colMode')) $('#colMode').onchange = async () => {
    const mode = $('#colMode').value === 'collect' ? 'collect' : 'download';
    const cs = await window.idy.collectSettings({ collectMode: mode }).catch(() => null);
    if (!cs) { toast('保存采集模式失败'); return; }
    toast(mode === 'collect' ? '仅采集：只保存列表元数据，不下载视频；可在单作者采集列表里多选后下载' : '边采集边下载：扫描到新视频立即下载');
  };

  refreshAuthors();
  refreshRecent();
  ensurePoll();
}

let authorFilter = { q: '', sort: 'recent', subscribedOnly: false, hasNew: false };
// 多选采集：选中集合在当前页面内保留，换筛选不丢
let authorPickOn = false;
let authorPick = new Set();
let authorCollecting = false;
let collectStopped = false;
let pickCollectOff = null;

// 作者卡片通用右键菜单：UP主库、UP主主页头部共用
function authorDirFull(rel) {
  const root = String((typeof STATE !== 'undefined' && STATE.sourceRoot) || '').replace(/[\\/]+$/, '');
  const r = String(rel || '').replace(/\//g, '\\').replace(/^\\+/, '');
  return root && r ? root + '\\' + r : (root || '');
}
function showAuthorContextMenu(a, x, y, opts = {}) {
  if (!a) return;
  const refresh = typeof opts.refresh === 'function' ? opts.refresh : () => { };
  const dir = a.dirRel ? authorDirFull(a.dirRel) : '';
  const biliUrl = a.secUid ? 'https://space.bilibili.com/' + a.secUid : '';
  const items = [];
  if (dir) {
    items.push({ label: '打开本地保存目录', run: async () => {
      const ok = await window.idy.reveal(dir);
      if (!ok) toast('目录不存在：' + dir);
    } });
    items.push({ label: '查看保存目录剩余空间', run: async () => {
      const r = await window.idy.dirSpace(dir).catch(() => null);
      if (!r) return toast('拿不到目录空间信息');
      const gb = (n) => (Number(n || 0) / 1073741824).toFixed(1) + ' GB';
      toast(`可用 ${gb(r.free)} / 共 ${gb(r.total)} · ${r.dir || dir}`);
    } });
    if (!a.group && !a.hidden) {
      items.push({ label: '修改保存位置（迁移目录）', run: async () => {
        const cur = a.dirRel || a.name;
        const v = await askText(`修改保存位置（「${a.name}」）`, { value: cur, placeholder: '素材根目录下的目录名', hint: '会同时重命名磁盘目录并更新UP主/视频索引，目录名不能含 \\ / : * ? " < > |' });
        if (v === null || String(v).trim() === cur) return;
        const r = await window.idy.projectsRenameDir(a.id, String(v).trim()).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改保存位置失败：' + ((r && r.error) || ''));
        toast(`已迁移目录 → ${r.dirRel}`);
        await refresh();
      } });
    }
    items.push({ sep: true });
  }
  items.push({ label: '打开UP主主页', run: () => { location.hash = '#/author/' + encodeURIComponent(a.id); } });
  if (biliUrl) items.push({ label: '打开B站主页', run: () => window.idy.openExternal(biliUrl) });
  if (!a.group) {
    items.push({ label: a.subscribed ? '取消关注' : '关注', run: async () => {
      const r = await window.idy.subAuthor(a.id).catch((err) => ({ error: err.message }));
      if (r && r.error) return toast('操作失败：' + r.error);
      toast(r ? '已关注，新视频会在首页提示' : '已取消关注');
      await refresh();
    } });
    if (a.secUid) {
      items.push({ label: '刷新B站数据', run: async () => {
        toast('正在同步B站数据…');
        const r = await window.idy.dySyncAuthor(a.id).catch((err) => ({ error: err.message }));
        if (r && r.error) return toast('同步失败：' + r.error);
        toast('B站数据已同步（含置顶）');
        await refresh();
      } });
    }
    items.push({ sep: true });
    items.push({ label: '修改自定义名称', run: async () => {
      const v = await askText(`修改自定义名称（原名称：${a.name}）`, { value: a.alias || '', placeholder: '留空则显示原名称', hint: '只影响显示，不改磁盘目录和原名称' });
      if (v === null) return;
      const r = await window.idy.collectAuthorEdit(a.id, { alias: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
      if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
      toast('已保存自定义名称');
      await refresh();
    } });
    if (a.secUid) {
      items.push({ label: '修改 MID', run: async () => {
        const v = await askText(`修改 MID（「${a.name}」）`, { value: a.secUid || '', placeholder: '123456…', hint: '留空表示清空；格式不对或与其他UP主冲突会保存失败' });
        if (v === null) return;
        const r = await window.idy.collectAuthorEdit(a.id, { secUid: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
        toast(r.warning || '已保存 MID');
        await refresh();
      } });
    } else {
      items.push({ label: '补 MID（粘贴主页链接）', run: async () => {
        const link = await askText(`补「${a.name}」的 MID`, { placeholder: 'https://space.bilibili.com/123456789 或纯数字 MID', hint: '在B站 UP 主主页地址栏复制链接；补好后才能采集新视频和打开B站主页' });
        if (!link) return;
        const r = await window.idy.collectBindSec(a.id, link).catch((err) => ({ ok: false, error: err.message }));
        if (!r || r.error) return toast((r && r.error) || '补 MID 失败');
        toast((r.warning ? r.warning + '；' : '') + '已绑定 MID');
        await refresh();
      } });
    }
    if (a.hidden) {
      items.push({ label: '恢复关注列表显示', run: async () => {
        const r = await window.idy.authorHide(a.id, false).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('恢复失败：' + ((r && r.error) || ''));
        toast('已恢复：' + a.name);
        await refresh();
      } });
    } else {
      items.push({ label: '从关注列表移除（保留视频）', run: async () => {
        if (!confirm(`从关注UP主列表移除「${a.name}」？\n\n· 已有视频不会删除或移入回收站，仍可搜索和打开\n· 本地扫描暂时跳过该UP主目录\n· 之后可在「UP主项目管理 → 显示已删除」里恢复`)) return;
        const r = await window.idy.authorHide(a.id, true).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('移除失败：' + ((r && r.error) || ''));
        toast('已从关注列表移除，视频保留');
        await refresh();
      } });
    }
  }
  items.push({ sep: true });
  items.push({ label: '复制UP主名称', run: () => copyText(a.name || '', '已复制') });
  if (a.secUid) {
    items.push({ label: '复制 MID', run: () => copyText(a.secUid, '已复制') });
    items.push({ label: '复制UP主主页链接', run: () => copyText(biliUrl, '已复制') });
  }
  showCtx(x, y, items);
}

async function renderAuthors() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  const head = await window.idy.authors({ ...authorFilter, limit: 1 }).catch(() => ({ total: 0, items: [] }));
  if (!routeAlive(epoch)) return;
  page.innerHTML = pageShell('UP主库', '本地已收录UP主 · 可多选批量采集；B站完整关注列表在「我的 → 关注」', `<span class="muted" id="authorTotal">${fmtCount(head.total || 0)} 位UP主</span>
    <button class="btn sm ghost" id="authorBiliFollowing">B站完整关注 →</button>
    <button class="btn sm ghost" id="authorRefreshProfiles">刷新B站数据</button>
    <button class="btn sm ghost" id="authorCatchUp">检查更新</button>
    <button class="btn sm ghost" id="authorPickMode">多选采集</button>`) +
    `<div class="pg">
    <div class="search-toolbar">
      <input id="authorQ" placeholder="搜索UP主名 / B站号 / MID" value="${esc(authorFilter.q)}" style="flex:1;min-width:200px">
      <select class="mini-sel" id="authorSort">
        ${[['recent', '最近更新'], ['works', '视频最多'], ['fans', '粉丝最多'], ['name', '按名字']].map(([k, v]) => `<option value="${k}" ${authorFilter.sort === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
      <div class="chip ${authorFilter.subscribedOnly ? 'active' : ''}" id="authorSubOnly">只看已关注</div>
      <div class="chip ${authorFilter.hasNew ? 'active' : ''}" id="authorNewOnly">有新视频</div>
    </div>
    <div class="pick-bar hidden" id="pickBar">
      <span class="pb-info">已选 <b id="pickCount">0</b> 位UP主</span>
      <button class="btn sm ghost" id="pickAll">全选当前筛选</button>
      <button class="btn sm ghost" id="pickNone">清空</button>
      <span style="flex:1"></span>
      <label class="pb-limit">每位最多 <input id="pickLimit" type="number" min="0" step="1" value="0"> 条（0 = 全部）</label>
      <button class="btn sm" id="pickCollect">增量更新</button>
      <button class="btn sm ghost hidden" id="pickStop">停止</button>
      <button class="btn sm ghost" id="pickExit">退出多选</button>
    </div>
    <div class="collect-log hidden" id="pickLog"></div>
    <div class="vwrap"><div class="author-list" id="authorList"></div></div></div>`;
  let timer = 0;
  let profileOffs = [];
  const mountList = () => {
    const box = $('#authorList');
    if (!box) return;   // 已离开UP主页：不能把下一页的 paged 销毁掉
    if (paged) { paged.destroy(); paged = null; }
    box.innerHTML = '';
    paged = new PagedList(page, box, (o, l) => window.idy.authors({ ...authorFilter, offset: o, limit: l }), renderAuthorRows);
  };
  onLeave(() => {
    clearTimeout(timer);
    profileOffs.forEach((off) => { try { off(); } catch { } });
    profileOffs = [];
    if (pickCollectOff) { pickCollectOff(); pickCollectOff = null; }
    // 多选只在当前页保留；离开页面就清掉，避免下次进来还带着旧勾选
    if (!authorCollecting) { authorPickOn = false; authorPick.clear(); }
  });
  $('#authorQ').oninput = (e) => {
    clearTimeout(timer);
    const v = e.target.value.trim();
    timer = setTimeout(async () => {
      authorFilter.q = v;
      const h = await window.idy.authors({ ...authorFilter, limit: 1 }).catch(() => ({ total: 0 }));
      if (!$('#authorList') || authorFilter.q !== v) return;
      const n = $('#authorTotal');
      if (n) n.textContent = `${fmtCount(h.total || 0)} 位UP主`;
      mountList();
    }, 280);
  };
  $('#authorBiliFollowing').onclick = () => { location.hash = '#/dy/following'; };
  $('#authorSort').onchange = (e) => { authorFilter.sort = e.target.value; mountList(); };
  $('#authorSubOnly').onclick = (e) => {
    authorFilter.subscribedOnly = !authorFilter.subscribedOnly;
    e.currentTarget.classList.toggle('active', authorFilter.subscribedOnly);
    mountList();
  };
  $('#authorNewOnly').onclick = (e) => {
    authorFilter.hasNew = !authorFilter.hasNew;
    e.currentTarget.classList.toggle('active', authorFilter.hasNew);
    mountList();
  };
  $('#authorCatchUp').onclick = async (e) => {
    const b = e.currentTarget;
    if (b.disabled) return;
    b.disabled = true; b.textContent = '检查中…';
    try {
      const ids = await window.idy.authorIds(authorFilter).catch(() => []);
      if (!ids.length) { toast('当前列表没有可检查的UP主'); return; }
      const r = await window.idy.dyCatchUp({ ids }).catch((err) => ({ ok: false, error: err.message }));
      if (!r || r.ok === false) { toast('检查失败：' + ((r && r.error) || '未知原因')); return; }
      if (r.noEligible) toast('当前UP主都缺少 MID，无法检查更新');
      else if (r.cancelled) toast(`已停止：检查 ${r.authors} 位，新视频 ${r.found} 条，失败 ${r.failed}`);
      else toast(`检查 ${r.authors} 位：新视频 ${r.found} 条${r.downloaded ? `，下载 ${r.downloaded} 条` : ''}${r.failed ? `，失败 ${r.failed}` : ''}`);
      mountList();
    } finally {
      if (b.isConnected) { b.disabled = false; b.textContent = '检查更新'; }
    }
  };
  const profileBtn = () => $('#authorRefreshProfiles');
  const paintProfileState = (s) => {
    const b = profileBtn();
    if (!b) return;
    if (s && s.running) {
      b.disabled = true;
      b.textContent = `资料 ${Number(s.done) || 0}/${Number(s.total) || 0}`;
    } else {
      b.disabled = false;
      b.textContent = '刷新B站数据';
    }
  };
  window.idy.dyProfileStatus().then(paintProfileState).catch(() => { });
  profileOffs.push(window.idy.onProfilesProgress((p) => {
    if (!p) return;
    if (p.phase === 'done') paintProfileState({ running: false });
    else paintProfileState({ running: true, done: p.done, total: p.total });
  }));
  profileOffs.push(window.idy.onProfilesDone(() => {
    paintProfileState({ running: false });
    if ($('#authorList')) mountList();
  }));

  $('#authorRefreshProfiles').onclick = async () => {
    const b = profileBtn();
    if (!b || b.disabled) return;
    b.disabled = true; b.textContent = '准备中…';
    try {
      const ids = await window.idy.authorIds(authorFilter).catch(() => []);
      if (!ids.length) { toast('当前列表没有可刷新的UP主'); return; }
      const r = await window.idy.dyRefreshProfiles({ ids }).catch((err) => ({ ok: false, error: err.message }));
      if (r && r.running) {
        paintProfileState(await window.idy.dyProfileStatus().catch(() => ({ running: true })));
        return;
      }
      if (!r || r.ok === false) { toast('刷新失败：' + ((r && r.error) || '未知原因')); return; }
      if (r.noEligible) toast('当前UP主都缺少 MID，无法刷新B站资料');
      else if (r.riskAbort) toast(`连续失败已熔断：成功 ${r.updated}，失败 ${r.failed}。请冷却后再试`);
      else if (r.cancelled) toast(`已停止：资料成功 ${r.updated}，失败 ${r.failed}`);
      else toast(`B站资料刷新完成：成功 ${r.updated} 位${r.failed ? `，失败 ${r.failed} 位` : ''}`);
      mountList();
    } finally {
      paintProfileState(await window.idy.dyProfileStatus().catch(() => ({ running: false })));
    }
  };

  const profileStat = (a, dyKey, oldKey) => {
    const n = Number(a[dyKey] || 0);
    if (n > 0) return fmtCount(n);
    const old = Number(a[oldKey] || 0);
    if (old > 0) return fmtCount(old);
    return a.syncedAt ? '0' : '--';
  };
  const dyWorkStat = (a) => Number(a.dyWorkCount || 0) > 0 ? fmtCount(a.dyWorkCount) : (a.syncedAt ? '0' : '--');

  const renderAuthorRows = (arr) => (arr.length ? arr.map((a) => {
    const picked = authorPick.has(a.id);
    return `<div class="author-row-card${authorPickOn ? ' selectable' : ''}${picked ? ' picked' : ''}" data-author="${a.id}">
        ${authorPickOn ? `<span class="pick-box" data-pickbox="${a.id}">${picked ? '✓' : ''}</span>` : ''}
        ${avatarHTML(a.name, '', a.id)}
        <div style="min-width:0;flex:1">
          <div style="font-weight:600">${esc(a.name)}${a.group ? ` <span class="badge gray">${esc(a.group)}</span>` : ''}${a.dyNewCount ? ` <span class="badge">+${a.dyNewCount}</span>` : ''}</div>
          ${a.group ? `<div class="muted author-meta-line" style="font-size:11px">${fmtCount(a.workCount)} 本地视频 · 本地分组${a.lastAt ? ' · ' + fmtDate(a.lastAt) : ''}</div>` : `<div class="muted author-meta-line" style="font-size:11px">本地视频 <b>${fmtCount(a.workCount)}</b> · B站视频 <b>${dyWorkStat(a)}</b>${a.lastAt ? ' · ' + fmtDate(a.lastAt) : ''}</div>
          <div class="muted author-meta-line" style="font-size:11px">粉丝 ${profileStat(a, 'dyFollowerCount', 'followerCount')} · 关注 ${profileStat(a, 'dyFollowingCount', 'followingCount')} · 获赞 ${profileStat(a, 'dyLikeCount', 'likeCount')}</div>`}
        </div>
        ${a.group ? '' : `<button class="btn sm ${a.subscribed ? '' : 'ghost'}" data-sub="${a.id}">${a.subscribed ? '已关注' : '关注'}</button>
        <button class="btn sm ghost" data-ahide="${a.id}" title="${a.group ? '本地分组不能从关注列表移除' : '从关注列表移除（不删视频）'}" ${a.group ? 'disabled' : ''}>移除</button>`}
      </div>`;
  }).join('') : '<div class="empty"><div class="big">◎</div>没有匹配的UP主</div>');

  const paintPick = () => {
    const bar = $('#pickBar');
    if (!bar || !$('#pickCollect')) return;
    bar.classList.toggle('hidden', !authorPickOn);
    const modeBtn = $('#authorPickMode');
    if (modeBtn) { modeBtn.textContent = authorPickOn ? '退出多选' : '多选采集'; modeBtn.disabled = authorCollecting; }
    $('#pickCount').textContent = String(authorPick.size);
    $('#pickCollect').disabled = authorCollecting || !authorPick.size;
    $('#pickAll').disabled = authorCollecting;
    $('#pickNone').disabled = authorCollecting;
    const stopBtn = $('#pickStop');
    if (stopBtn) stopBtn.classList.toggle('hidden', !authorCollecting);
    if ($('#pickExit')) $('#pickExit').disabled = authorCollecting;
    if ($('#pickLimit')) $('#pickLimit').disabled = authorCollecting;
    $$('#authorList .author-row-card').forEach((card) => {
      const id = card.dataset.author;
      const on = authorPick.has(id);
      card.classList.toggle('picked', on);
      card.classList.toggle('selectable', authorPickOn);
      let box = card.querySelector('.pick-box');
      if (authorPickOn && !box) {
        box = document.createElement('span');
        box.className = 'pick-box';
        card.prepend(box);
      }
      if (!authorPickOn && box) box.remove();
      if (box) box.textContent = on ? '✓' : '';
    });
  };
  const setPickMode = (on) => {
    if (authorCollecting && !on) return toast('正在采集，先点「停止」结束再退出多选');
    authorPickOn = on;
    paintPick();
    mountList();
    if (on) toast('勾选UP主后点「增量更新」追最新；补历史请到采集页点「全量补漏」');
  };
  const pickLog = (txt, cls) => {
    const box = $('#pickLog');
    if (!box) return;
    box.classList.remove('hidden');
    const d = document.createElement('div');
    d.className = 'collect-line ' + (cls || '');
    d.textContent = txt;
    box.appendChild(d);
    while (box.children.length > 200) box.firstElementChild.remove();
    box.scrollTop = box.scrollHeight;
  };

  $('#authorPickMode').onclick = () => setPickMode(!authorPickOn);
  $('#pickExit').onclick = () => setPickMode(false);
  $('#pickNone').onclick = () => { authorPick.clear(); paintPick(); };
  $('#pickAll').onclick = async () => {
    $('#pickAll').disabled = true;
    const ids = await window.idy.authorIds({ ...authorFilter }).catch(() => []);
    ids.forEach((id) => authorPick.add(id));
    paintPick();
    toast(`已选中 ${authorPick.size} 位UP主`);
  };
  $('#pickCollect').onclick = async () => {
    if (authorCollecting || !authorPick.size) return;
    const ids = [...authorPick];
    const limit = Math.max(0, Number($('#pickLimit').value) || 0);
    if (!confirm(`增量更新选中的 ${ids.length} 位UP主？\n\n· 追到连续覆盖页即停，已下载视频自动跳过\n· 手动跳着下载的零散视频不算覆盖，不会误判已追平\n· 采集会放慢请求节奏，连续风控会自动熔断\n· 可随时点「停止」；历史漏采请用采集页「全量补漏」`)) return;
    authorCollecting = true;
    collectStopped = false;
    paintPick();
    $('#pickStop').classList.remove('hidden');
    $('#pickLog').innerHTML = '';
    if (pickCollectOff) pickCollectOff();
    pickCollectOff = window.idy.onCollect((p) => {
      if (!$('#pickLog')) return;
      if (p.ok === false) pickLog(`✕ ${p.author || p.target || ''} ${p.reason || '失败'}`, 'bad');
      else if (p.skipped) pickLog(`· 已存在 ${p.author || ''} ${String(p.title || '').slice(0, 36)}`);
      else if (p.summary) pickLog(`✓ ${p.author || p.target} ${p.summary}`, 'ok');
      else pickLog(`✓ ${p.author || ''} ${String(p.title || p.target || '').slice(0, 42)}`, 'ok');
    });
    // 分批发给主进程：一次太多UP主会做很久，分批才能让「停止」及时生效
    const CHUNK = 150;
    const sum = { downloaded: 0, skipped: 0, failed: 0 };
    const noSec = [];
    let err = '';
    for (let i = 0; i < ids.length && !collectStopped; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      if (ids.length > CHUNK) pickLog(`— 第 ${Math.floor(i / CHUNK) + 1}/${Math.ceil(ids.length / CHUNK)} 批（${part.length} 位UP主）`);
      const r = await window.idy.dyCollectAuthors({ authorIds: part, limit, skipExisting: true }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) {
        err = (r && r.error) || '未知原因';
        if (/风控|已有采集任务/.test(err)) break;      // 风控/重入就别继续下一批了
        continue;
      }
      if (r.summary && r.summary.riskAbort) {
        err = r.summary.riskReason || '连续触发风控，已停止后续批次';
        break;
      }
      sum.downloaded += r.downloaded || 0;
      sum.skipped += r.skipped || 0;
      sum.failed += r.failed || 0;
      if (r.missingSecUid && r.missingSecUid.length) noSec.push(...r.missingSecUid);
    }
    authorCollecting = false;
    if (pickCollectOff) { pickCollectOff(); pickCollectOff = null; }
    if (!$('#pickBar')) {                                   // 采集期间已经离开UP主页，只给一句结论
      authorPickOn = false;
      authorPick.clear();
      toast(`采集结束：下载 ${sum.downloaded} 条`);
      return;
    }
    $('#pickStop').classList.add('hidden');
    paintPick();
    if (err && !sum.downloaded) {
      toast('采集失败：' + err);
      pickLog('✕ ' + err, 'bad');
      return;
    }
    if (err) pickLog('✕ ' + err, 'bad');
    toast(`采集结束：下载 ${sum.downloaded} 条 · 跳过 ${sum.skipped} 条 · 失败 ${sum.failed} 条`);
    pickLog(`— 完成：下载 ${sum.downloaded} · 跳过 ${sum.skipped} · 失败 ${sum.failed}`, 'ok');
    if (noSec.length) pickLog(`· 跳过缺 MID 的UP主：${noSec.join('、')}`);
    await refreshState();
    mountList();
  };
  $('#pickStop').onclick = async () => {
    collectStopped = true;
    await window.idy.dyCollectStop();
    toast('已请求停止，当前这条下完就收手');
  };

  mountList();
  paintPick();
  // UP主库卡片右键：目录、B站主页、关注、同步、改名、MID、复制
  $('#authorList').addEventListener('contextmenu', async (e) => {
    const card = e.target.closest('.author-row-card');
    if (!card) return;
    e.preventDefault(); e.stopPropagation();
    const x = e.clientX, y = e.clientY;
    const a = await window.idy.author(card.dataset.author).catch(() => null);
    if (!a || !card.isConnected) return;
    showAuthorContextMenu(a, x, y, {
      refresh: async () => {
        if (routeAlive(epoch) && $('#authorList')) mountList();
      },
    });
  });
  // 关注 = 本地订阅：会统计新视频数并在首页顶部提示
  $('#authorList').onclick = async (e) => {
    // 多选模式下整行就是勾选框，不触发关注/移除/进主页
    if (authorPickOn) {
      const card = e.target.closest('.author-row-card');
      if (!card) return;
      e.preventDefault(); e.stopPropagation();
      if (authorCollecting) return;
      const id = card.dataset.author;
      if (authorPick.has(id)) authorPick.delete(id); else authorPick.add(id);
      paintPick();
      return;
    }
    const s = e.target.closest('[data-sub]');
    if (s) {
      e.preventDefault(); e.stopPropagation();
      const r = await window.idy.subAuthor(s.dataset.sub).catch((err) => ({ error: err.message }));
      if (r && r.error) return toast('操作失败：' + r.error);
      const on = r;
      s.textContent = on ? '已关注' : '关注';
      s.classList.toggle('ghost', !on);
      toast(on ? '已关注，新视频会在首页提示' : '已取消关注');
      return;
    }
    const h = e.target.closest('[data-ahide]');
    if (h) {
      e.preventDefault(); e.stopPropagation();
      if (h.disabled) return;
      if (!confirm('从关注UP主列表移除这位UP主？\n\n· 已有视频不会删除或移入回收站，仍可搜索和打开\n· 本地扫描暂时跳过该UP主目录\n· 之后可在「UP主项目管理 → 显示已删除」里恢复')) return;
      const r = await window.idy.authorHide(h.dataset.ahide, true).catch((err) => ({ ok: false, error: err.message }));
      if (!r || !r.ok) return toast('移除失败：' + ((r && r.error) || ''));
      if (!routeAlive(epoch)) return;
      toast('已从关注列表移除，视频保留；可在UP主项目管理恢复');
      renderRoute();
    }
  };
}

async function renderAuthor(id) {
  const epoch = ROUTE_EPOCH;
  const a = await window.idy.author(id).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (!a) { toast('UP主不存在'); return location.hash = '#/authors'; }
  const si = $('#searchInput');
  if (si) si.placeholder = '搜索 ' + a.name + ' 的视频';
  const tl = await window.idy.authorTimeline(id).catch(() => []);
  if (!routeAlive(epoch)) return;   // 读时间线期间已切走
  const page = $('#page');
  // 我的点赞/收藏是本地分组，不是B站UP主，不能拿本地条数冒充「B站视频」
  const group = a.group || '';
  const localCols = Array.isArray(a.collections) ? a.collections : [];
  const biliMixList = (a.mixes || []).filter((m) => m.source === 'bili');
  const dirMixList = (a.mixes || []).filter((m) => m.source !== 'bili');
  const allMixCount = localCols.length + biliMixList.length + dirMixList.length;
  const subHTML = group
    ? `<div class="author-sub">本地分组 · 视频只保存在本机</div>`
    : `<div class="author-sub">${a.dyName && a.dyName !== a.name ? `当前昵称：${esc(a.dyName)} · ` : ''}${a.secUid ? `MID：${esc(a.secUid || a.uid || '--')}${a.signature ? ` · ${esc(a.signature)}` : ''}` : '未绑定 B 站账号（缺 MID），无法采集'}</div>`;
  const statsHTML = group
    ? `<div class="author-stats">
        <span><b>${fmtCount(a.workCount)}</b><small>本地视频</small></span>
        <span><b>${allMixCount}</b><small>合集</small></span>
      </div>`
    : `<div class="author-stats">
        <span><b>${fmtCount(a.dyFollowingCount || a.followingCount)}</b><small>关注数</small></span>
        <span><b>${fmtCount(a.dyFollowerCount || a.followerCount)}</b><small>粉丝数</small></span>
        <span><b>${fmtCount(a.dyLikeCount || a.likeCount)}</b><small>获赞数</small></span>
        <span><b>${fmtCount(a.workCount)}</b><small>本地视频</small></span>
        <span><b>${allMixCount}</b><small>合集（本地 ${localCols.length + dirMixList.length} / B站 ${biliMixList.length}）</small></span>
      </div>`;
  const actionsHTML = group ? '' : `<div class="author-actions">${a.secUid ? '<button class="btn sm ghost" id="dyHomeBtn">B站主页</button>' : ''}
    ${a.secUid ? '<button class="btn sm ghost" id="dySyncMix" title="拉取B站合集/系列，并按BV号把本地视频匹配进合集">同步合集</button>' : ''}
    <button class="btn sm ghost" id="dySyncOne">${a.syncedAt ? '刷新B站数据' : '同步B站数据'}</button>
    <button class="btn sm ${a.subscribed ? '' : 'ghost'}" id="authorSubBtn">${a.subscribed ? '已关注' : '关注'}</button>
    ${a.secUid ? '' : '<button class="btn sm ghost" id="secBtn">粘贴主页链接补 MID</button>'}</div>`;
  const monLabel = (t) => `${t.year}-${String(t.month).padStart(2, '0')}`;
  page.innerHTML = `
    <div class="banner">${a.avatar ? `<img src="idy://avatar/${a.id}" onerror="this.remove()">` : ''}</div>
    <div class="author-head">
      <div class="author-row">${avatarHTML(a.name, 'big-avatar', a.id)}
        <div style="flex:1"><div class="author-name">${esc(a.name)}</div>
          ${subHTML}
          ${statsHTML}
        </div>${actionsHTML}</div>
      ${!group && a.syncedAt ? `<div class="muted" style="margin-top:6px;font-size:11px">B站数据同步于 ${new Date(a.syncedAt).toLocaleString()}</div>` : ''}
    </div>
    <div class="author-tabs"><div class="t on" data-atab="works">本地视频 ${fmtCount(a.workCount)}</div><div class="t" data-atab="mixes">合集 ${allMixCount}</div><div class="at-right"><button class="btn sm ghost hidden" id="authorMultiBtn" title="多选本页视频后批量操作">多选</button></div></div>
    <div class="author-selbar hidden" id="authorSelBar">
      <b>已选 <span id="aSelCount">0</span> 条</b>
      <button data-asa="all">全选</button>
      <button data-asa="none">取消全选</button>
      <button data-asa="newcol">创建本地合集</button>
      <button data-asa="addcol">加入本地合集</button>
      <button data-asa="fav">加入收藏</button>
      <button data-asa="seen">标记看过</button>
      <button data-asa="trans">批量转码</button>
      <button data-asa="archive">按UP主归档</button>
      <button data-asa="trash">移入回收站</button>
      <button data-asa="diskdel" class="danger">从磁盘彻底删除</button>
      <button data-asa="csv">导出 CSV</button>
      <span class="asb-sp"></span>
      <button data-asa="exit">退出多选</button>
    </div>
    <div class="a-timeline" id="aTimeline">${tl.length ? `<div class="atl-items">${tl.map((t, i) => `${i === 0 || tl[i - 1].year !== t.year ? `<div class="atl-year">${t.year}</div>` : ''}<div class="atl-item" data-tl="${i}"><span class="atl-date">${monLabel(t)}</span><i class="atl-dot" style="width:${5 + Math.min(5, Math.ceil(t.n / 8))}px;height:${5 + Math.min(5, Math.ceil(t.n / 8))}px"></i></div>`).join('')}</div>` : ''}</div>
    <div id="authorBody"></div>`;

  const headBox = page.querySelector('.author-head');
  if (headBox) {
    headBox.addEventListener('contextmenu', (e) => {
      if (e.target.closest('#authorBody')) return;
      e.preventDefault(); e.stopPropagation();
      showAuthorContextMenu(a, e.clientX, e.clientY, {
        refresh: async () => { if (routeAlive(epoch) && $('#page')) renderAuthor(id); },
      });
    });
  }

  if (!group) {
    if ($('#dyHomeBtn')) $('#dyHomeBtn').onclick = () => {
      if (!a.secUid) return toast('这位UP主没有 MID');
      window.idy.openExternal('https://space.bilibili.com/' + a.secUid);
    };
    const subAuthorBtn = $('#authorSubBtn');
    if (subAuthorBtn) subAuthorBtn.onclick = async () => {
      const v = await window.idy.subAuthor(a.id).catch((e) => { toast('操作失败：' + e.message); return null; });
      if (v === null || !routeAlive(epoch)) return;
      toast(v ? '已订阅，首页会提示该UP主新视频' : '已取消订阅');
      renderAuthor(id);
    };
    if (!a.secUid) {
      if (!a.group) {
        $('#secBtn').textContent = '粘贴主页链接补 MID';
        $('#secBtn').onclick = async () => {
          const link = await askText(`补「${a.name}」的 MID`, { placeholder: 'https://space.bilibili.com/123456789', hint: '在B站 UP 主主页地址栏复制链接；补好后才能拉取置顶与新视频' });
          if (!link) return;
          const m = String(link).match(/space\.bilibili\.com\/(\d{5,12})/) || String(link).match(/\b(\d{5,12})\b/);
          if (!m) return toast('没有识别到 MID（应为主页链接或 5–12 位数字）');
          const r = await window.idy.collectBindSec(a.id, link).catch((e) => ({ ok: false, error: e.message }));
          if (!r || r.error) return toast(r && r.error ? r.error : '补 MID 失败');
          toast((r.warning ? r.warning + '；' : '') + `已绑定 MID ${m[1]}`);
          if (routeAlive(epoch)) renderAuthor(id);
        };
      }
    }
    if ($('#dySyncMix')) $('#dySyncMix').onclick = async () => {
      const btn = $('#dySyncMix');
      const idleText = btn.textContent;
      btn.textContent = '同步中…'; btn.disabled = true;
      try {
        const r = await window.idy.colSyncAuthor(a.id).catch((e) => ({ ok: false, error: e.message }));
        if (!r || r.ok === false || r.error) return toast('同步合集失败：' + ((r && r.error) || '未知错误'));
        if (r.skipped) return toast(r.skipped === 'missing-sec' ? '没有 MID，无法同步B站合集' : '没有可同步的合集');
        toast(`已同步 ${r.collections || 0} 个合集，匹配本地视频 ${r.matched || 0} 条`);
        if (routeAlive(epoch)) renderAuthor(id);
      } finally {
        if (btn.isConnected) { btn.disabled = false; btn.textContent = idleText; }
      }
    };
    $('#dySyncOne').onclick = async () => {
      const btn = $('#dySyncOne');
      const idleText = btn.textContent;
      btn.textContent = '同步中…'; btn.disabled = true;
      try {
        const r = await window.idy.dySyncAuthor(a.id).catch((e) => ({ error: e.message }));
        if (r && r.error) return toast('同步失败：' + r.error);
        const mixNote = r && r.collections ? `，合集 ${r.collections} 个（匹配 ${r.collectionMatched || 0} 条）` : (r && r.collectionsError ? '，合集同步失败' : '');
        toast('B站数据已同步（含置顶）' + mixNote);
        if (routeAlive(epoch)) renderAuthor(id);
      } finally {
        if (btn.isConnected) { btn.disabled = false; btn.textContent = idleText; }
      }
    };
  }

  const body = $('#authorBody');
  const authorSel = { on: false, ids: new Set(), last: null };
  let curFeed = null;
  const finishAuthorSel = () => {
    authorSel.ids.clear(); authorSel.on = false; authorSel.last = null;
    syncAuthorSelUI();
  };
  const syncAuthorSelUI = () => {
    const btn = $('#authorMultiBtn');
    if (btn) { btn.textContent = authorSel.on ? '退出多选' : '多选'; btn.classList.toggle('active', authorSel.on); }
    const bar = $('#authorSelBar');
    if (bar) {
      bar.classList.toggle('hidden', !authorSel.on);
      const c = $('#aSelCount');
      if (c) c.textContent = String(authorSel.ids.size);
      bar.querySelectorAll('[data-asa]').forEach((b) => {
        if (!['exit', 'all'].includes(b.dataset.asa)) b.disabled = authorSel.ids.size === 0;
      });
    }
    body.classList.toggle('multi-mode', authorSel.on);
    $$('.card[data-work]', body).forEach((c) => c.classList.toggle('sel', authorSel.ids.has(c.dataset.work)));
  };
  const loadAllAuthorFeed = async () => {
    let guard = 300;
    while (curFeed && !curFeed.done && guard-- > 0) {
      if (curFeed.loading) { await new Promise((r) => setTimeout(r, 60)); continue; }
      await curFeed.loadMore();
    }
  };
  const exportAuthorCsv = async (ids) => {
    const rows = [['id', 'UP主', '日期', '标题', '路径']];
    for (const id of ids) {
      const w = await window.idy.work(id).catch(() => null);
      if (w) rows.push([w.id, w.author, fmtDate(w.createdAt), (w.desc || w.title || '').replace(/\n/g, ' '), w.absPath]);
    }
    const csv = rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
    const el = document.createElement('a');
    el.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
    el.download = `BILIDOWN_${a.name || '作者'}_选中_${ids.length}条.csv`;
    el.click();
    setTimeout(() => URL.revokeObjectURL(el.href), 2000);
    toast(`已导出 ${ids.length} 条 CSV`);
  };
  const authorSelAction = async (act) => {
    if (act === 'exit') { finishAuthorSel(); return; }
    if (act === 'none') { authorSel.ids.clear(); authorSel.last = null; syncAuthorSelUI(); return; }
    if (act === 'all') {
      await loadAllAuthorFeed();
      if (!routeAlive(epoch)) return;
      for (const w of (curFeed && curFeed.items) || []) authorSel.ids.add(w.id);
      authorSel.on = true;
      syncAuthorSelUI();
      toast(`已全选 ${authorSel.ids.size} 条`);
      return;
    }
    const ids = expandPartIds([...authorSel.ids]);
    if (!ids.length) return toast('先勾选视频');
    if (act === 'newcol') {
      const name = await askText(`创建本地合集（将加入 ${ids.length} 条视频）`, { placeholder: '合集名称', hint: '只保存在本机，不会同步到B站；与B站同步合集分开显示' });
      if (!name) return;
      try {
        const c = await window.idy.colSave(name, null, 'collection');
        if (!c) return toast('创建失败：名称为空');
        for (const id of ids) await window.idy.colAdd(c.id, id).catch(() => { });
        if (routeAlive(epoch)) { toast(`已创建本地合集「${name}」并加入 ${ids.length} 条`); finishAuthorSel(); }
      } catch (e) { if (routeAlive(epoch)) toast('创建失败：' + ((e && e.message) || '未知错误')); }
    } else if (act === 'addcol') {
      const list = (await window.idy.colList().catch(() => [])) || [];
      if (!list.length) return toast('还没有合集，先点「创建合集」');
      const r = $('#authorSelBar [data-asa="addcol"]')?.getBoundingClientRect();
      showCtx(r ? Math.round(r.left) : Math.round(window.innerWidth / 2 - 100), r ? Math.round(r.bottom + 4) : 180, [
        ...list.map((c) => ({
          label: c.name, hint: c.kind === 'tag' ? '本地标签' : `本地合集 · ${c.count || 0} 条`,
          run: async () => {
            let ok = 0;
            for (const id of ids) { const n = await window.idy.colAdd(c.id, id).catch(() => 0); if (n !== 0) ok++; }
            if (routeAlive(epoch)) { toast(`已把 ${ok} 条视频加入本地合集「${c.name}」`); finishAuthorSel(); }
          },
        })),
        { sep: true },
        { label: '＋ 新建本地合集并加入', run: async () => {
          const name = await askText(`新建本地合集（将加入 ${ids.length} 条视频）`, { placeholder: '合集名称' });
          if (!name) return;
          const c = await window.idy.colSave(name, null, 'collection').catch(() => null);
          if (!c) return toast('创建失败');
          for (const id of ids) await window.idy.colAdd(c.id, id).catch(() => { });
          if (routeAlive(epoch)) { toast(`已创建本地合集并加入「${name}」`); finishAuthorSel(); }
        } },
      ]);
    } else if (act === 'fav') {
      let added = 0, skipped = 0;
      for (const id of ids) {
        const had = await window.idy.isFav(id).catch(() => false);
        if (had) { skipped++; continue; }
        const v = await window.idy.toggleFav(id).catch(() => false);
        if (v) added++;
      }
      if (routeAlive(epoch)) { toast(`已加入收藏 ${added} 条${skipped ? `（${skipped} 条原本已收藏）` : ''}`); finishAuthorSel(); }
    } else if (act === 'seen') {
      for (const id of ids) {
        const w = await window.idy.work(id).catch(() => null);
        const dur = Math.max(1000, Number(w && w.durationMs) || 0);
        await window.idy.saveWatch(id, dur, dur, true).catch(() => { });
      }
      if (routeAlive(epoch)) { toast(`已标记 ${ids.length} 条看过`); finishAuthorSel(); }
    } else if (act === 'trans') {
      let ok = 0;
      for (let i = 0; i < ids.length; i++) {
        if (routeAlive(epoch)) toast(`批量转码 ${i + 1}/${ids.length}…`);
        const r = await window.idy.transcode(ids[i]).catch(() => null);
        if (r && r.url) ok++;
      }
      if (routeAlive(epoch)) toast(`转码完成 ${ok}/${ids.length}（已存在的直接跳过）`);
    } else if (act === 'archive') {
      if (!confirm(`把选中的 ${ids.length} 条视频移进「UP主/年份」目录并更新索引？`)) return;
      const r = await window.idy.archiveWorks(ids).catch((e) => ({ ok: false, error: e.message }));
      if (routeAlive(epoch)) toast(r && r.ok ? `已归档 ${r.moved} 条，跳过 ${r.skipped.length} 条` : '归档失败：' + ((r && r.error) || ''));
      await refreshState();
      if (routeAlive(epoch)) renderAuthor(id);
    } else if (act === 'trash') {
      if (!confirm(`把选中的 ${ids.length} 条视频移入回收站？\n\n磁盘文件不会删除，30 天内可恢复；「从磁盘彻底删除」才会删文件。`)) return;
      await window.idy.workTrash(ids).catch(() => null);
      if (routeAlive(epoch)) toast(`已移入回收站 ${ids.length} 条（文件仍在磁盘，可恢复）`);
      await refreshState();
      if (routeAlive(epoch)) renderAuthor(id);
    } else if (act === 'diskdel') {
      const ans = await askText(`从磁盘彻底删除 ${ids.length} 条视频（不可恢复）`, {
        placeholder: '请输入或粘贴：确认删除',
        hint: '将永久删除视频文件、同名字幕/弹幕/封面/NFO/章节，并清理合集、收藏、历史记录。未输入或输入错误均不会删除任何文件。',
      });
      if (String(ans || '').trim() !== '确认删除') {
        toast(ans === null ? '已取消，未删除任何文件' : '输入的不是“确认删除”，已中止，未删除任何文件');
        return;
      }
      const r = await window.idy.workDeleteDisk(ids).catch((e) => ({ ok: false, error: e.message }));
      if (!r || (r.error && !r.deleted)) return toast('删除失败：' + ((r && r.error) || '未知错误'));
      const extra = r.skipped && r.skipped.length ? `，跳过 ${r.skipped.length} 条（${r.skipped[0].error || ''}）` : '';
      if (routeAlive(epoch)) toast(`已从磁盘彻底删除 ${r.deleted || 0} 条（${r.files || 0} 个文件）${extra}`);
      await refreshState();
      if (routeAlive(epoch)) renderAuthor(id);
    } else if (act === 'csv') {
      await exportAuthorCsv(ids);
    }
  };
  const authorSelBar = $('#authorSelBar');
  if (authorSelBar) authorSelBar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-asa]');
    if (b && !b.disabled) authorSelAction(b.dataset.asa);
  });
  if ($('#authorMultiBtn')) $('#authorMultiBtn').onclick = () => {
    authorSel.on = !authorSel.on;
    if (!authorSel.on) { authorSel.ids.clear(); authorSel.last = null; }
    syncAuthorSelUI();
    toast(authorSel.on ? '多选模式：点卡片勾选，再点一次取消' : '已退出多选');
  };
  body.addEventListener('click', (e) => {
    const card = e.target.closest('.card[data-work]');
    if (!card) return;
    const viaCheck = !!e.target.closest('.card-check');
    if (!viaCheck && !authorSel.on && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault(); e.stopPropagation();
    authorSel.on = true;
    const wid = card.dataset.work;
    if (viaCheck && !e.shiftKey) {
      if (authorSel.ids.has(wid)) authorSel.ids.delete(wid); else authorSel.ids.add(wid);
    } else if (e.shiftKey && authorSel.last) {
      const list = ((curFeed && curFeed.items) || []).map((x) => x.id);
      const ia = list.indexOf(authorSel.last), ib = list.indexOf(wid);
      if (ia >= 0 && ib >= 0) {
        const [s, t] = ia < ib ? [ia, ib] : [ib, ia];
        for (let i = s; i <= t; i++) authorSel.ids.add(list[i]);
      } else if (authorSel.ids.has(wid)) authorSel.ids.delete(wid); else authorSel.ids.add(wid);
    } else if (authorSel.ids.has(wid)) authorSel.ids.delete(wid);
    else authorSel.ids.add(wid);
    authorSel.last = wid;
    syncAuthorSelUI();
  });
  const showWorks = () => {
    if (curFeed) { curFeed.destroy(); curFeed = null; feed = null; }
    $('#aTimeline').classList.remove('hidden');
    $('#authorMultiBtn')?.classList.remove('hidden');
    body.innerHTML = `<div class="vwrap" style="padding-right:${tl.length ? 34 : 0}px">${listFilterBarHTML('authorFilters')}<div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>`;
    bindListFilterBar($('#authorFilters'), () => showWorks());
    feed = new VirtualFeed(page, { authorId: a.id, sort: 'new', ...readListFilters(), isSelected: (w) => authorSel.ids.has(w.id) });
    curFeed = feed;
    syncAuthorSelUI();
    markTl(0);
  };
  const showMixes = () => {
    if (curFeed) { curFeed.destroy(); curFeed = null; }
    if (feed) { feed.destroy(); feed = null; }
    finishAuthorSel();
    $('#authorMultiBtn')?.classList.add('hidden');
    $('#aTimeline').classList.add('hidden');
    const localCards = localCols.map((c) => `<div class="mix-card" data-col="${c.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">⊞</div>
      <div class="cov-top"><span class="badge local">本地创建</span></div></div>
      <div class="mt" title="${esc(c.name)}">${esc(c.name)}</div>
      <div class="muted" style="font-size:11px;margin-top:3px">本地创建 · 本作者 ${c.authorCount} 条 / 共 ${c.count} 条</div></div>`).join('');
    const biliCards = biliMixList.map((m) => {
      const coverSrc = m.cover ? 'idy://thumb/' + m.id : String(m.coverUrl || '');
      const cnt = `本地 ${m.itemCount} 条${m.remoteTotal ? ` / B站 ${m.remoteTotal} 个稿件` : ''} · B站${m.biliKind === 'series' ? '系列' : '合集'}（只读）`;
      return `<div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
      ${coverSrc ? `<img src="${esc(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
      <div class="cov-top"><span class="badge bili">B站同步</span></div></div>
      <div class="mt" title="${esc(m.title)}">${esc(m.title)}</div><div class="muted" style="font-size:11px;margin-top:3px">${cnt}</div>
      <div style="margin-top:6px"><button class="btn sm" data-mixdl="${esc(m.id)}">下载全部视频</button></div></div>`;
    }).join('');
    const dirCards = dirMixList.map((m) => {
      const coverSrc = m.cover ? 'idy://thumb/' + m.id : String(m.coverUrl || '');
      return `<div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
      ${coverSrc ? `<img src="${esc(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
      <div class="cov-top"><span class="badge dir">本地目录</span></div></div>
      <div class="mt" title="${esc(m.title)}">${esc(m.title)}</div><div class="muted" style="font-size:11px;margin-top:3px">本地目录合集 · ${m.itemCount} 条</div></div>`;
    }).join('');
    const sections = [];
    sections.push(`<div class="set-group-t">本地创建合集 ${localCols.length} <span class="muted" style="font-weight:400;font-size:11px">你在本机手动创建/整理的合集</span></div><div class="mix-row" style="flex-wrap:wrap">${localCards || '<div class="muted">还没有本地创建合集（点「多选」勾选视频后可创建）</div>'}</div>`);
    sections.push(`<div class="set-group-t">B站同步合集 ${biliMixList.length} <span class="muted" style="font-weight:400;font-size:11px">从B站UP主空间同步，只读；按BV号匹配本地视频</span></div><div class="mix-row" style="flex-wrap:wrap">${biliCards || `<div class="muted">还没有同步到B站合集${a.secUid ? '（点右上角「同步合集」拉取）' : '（缺MID，无法同步）'}</div>`}</div>`);
    if (dirMixList.length) sections.push(`<div class="set-group-t">本地目录合集 ${dirMixList.length} <span class="muted" style="font-weight:400;font-size:11px">按本地素材文件夹自动识别</span></div><div class="mix-row" style="flex-wrap:wrap">${dirCards}</div>`);
    body.innerHTML = `<div class="pg">${sections.join('')}</div>`;
    $$('[data-col]', body).forEach((el) => el.onclick = () => { location.hash = '#/col/' + el.dataset.col; });
  };
  $$('[data-atab]', page).forEach((t) => t.onclick = () => {
    $$('[data-atab]', page).forEach((x) => x.classList.toggle('on', x === t));
    t.dataset.atab === 'works' ? showWorks() : showMixes();
  });
  // 时间线：当前所在月份实心点，其余空心点
  let tlActive = -1;
  const markTl = (i) => {
    if (i === tlActive) return;
    tlActive = i;
    $$('.atl-item', page).forEach((x) => x.classList.toggle('on', Number(x.dataset.tl) === i));
  };
  const tlVisibleDate = () => {
    const cards = $$('#vgrid .card').sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    if (!cards.length) return '';
    const edge = page.getBoundingClientRect().top + 120;
    const pick = cards.find((c) => c.getBoundingClientRect().bottom > edge) || cards[cards.length - 1];
    return $('.date', pick)?.textContent || '';
  };
  const tlByScroll = () => {
    const d = tlVisibleDate();
    const m = d.match(/^\D*(\d{4})-(\d{2})/);
    if (!m) return;
    const i = tl.findIndex((t) => t.year === Number(m[1]) && t.month === Number(m[2]));
    if (i >= 0) markTl(i);
  };  if (window._tlScroll) page.removeEventListener('scroll', window._tlScroll);
  window._tlScroll = tlByScroll;
  page.addEventListener('scroll', tlByScroll, { passive: true });
  onLeave(() => { page.removeEventListener('scroll', tlByScroll); if (window._tlScroll === tlByScroll) window._tlScroll = null; });
  const markTop = () => {
    const d = tlVisibleDate();
    const m = d.match(/^\D*(\d{4})-(\d{2})/);
    if (!m) return;
    const i = tl.findIndex((t) => t.year === Number(m[1]) && t.month === Number(m[2]));
    if (i >= 0) markTl(i);
  };
  $$('[data-tl]', page).forEach((el) => el.onclick = async () => {
    const t = tl[Number(el.dataset.tl)];
    if (!curFeed || !t) return;
    markTl(Number(el.dataset.tl));
    toast(`跳到 ${monLabel(t)} 起的视频`);
    await curFeed.jumpToDate(t.year, t.month);
    if (!routeAlive(epoch) || curFeed !== feed || !body.isConnected) return;
    markTop();
  });
  showWorks();
}

// 只采集一个作者时进入的采集列表页：封面/标题、点击在线播放、悬停禁音预览、多选后只下载选中的视频
function openStagedCard(card) {
  if (!card || !feed || !feed.items || !feed.items.length) return;
  const id = card.dataset.work;
  const it = feed.items.find((x) => x.id === id);
  if (!it) return;
  if (it.localId) { openWork(it.localId); return; }
  const q = feed.items.map((x) => ({
    ...x, id: x.id, bvid: x.bvid, cid: Number(x.cid) || 0, title: x.title || x.desc || '',
    desc: x.desc || x.title || '', cover: x.cover || x.coverUrl || '', coverUrl: x.coverUrl || x.cover || '',
    author: x.authorName || x.author || '', authorName: x.authorName || x.author || '',
    kind: 'video', online: true, remote: true, durationMs: x.durationMs || 0, createdAt: x.createdAt || 0,
    plays: x.plays || 0, likes: x.likes || 0,
  }));
  playerQueue = q;
  openPlayer(q.find((x) => x.id === id));
}

async function renderCollectAuthor(id) {
  const epoch = ROUTE_EPOCH;
  const a = await window.idy.author(id).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (!a) { toast('UP主不存在'); return location.hash = '#/collect'; }
  const page = $('#page');
  const st0 = await window.idy.stagedStats(id).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (feed) { feed.destroy(); feed = null; }
  const cLocalCols = Array.isArray(a.collections) ? a.collections : [];
  const cBiliMixes = (a.mixes || []).filter((m) => m.source === 'bili');
  const cDirMixes = (a.mixes || []).filter((m) => m.source !== 'bili');
  const cMixCount = cLocalCols.length + cBiliMixes.length + cDirMixes.length;
  const cLocalCards = cLocalCols.map((c) => `<div class="mix-card" data-col="${c.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">⊞</div>
    <div class="cov-top"><span class="badge local">本地创建</span></div></div>
    <div class="mt" title="${esc(c.name)}">${esc(c.name)}</div>
    <div class="muted" style="font-size:11px;margin-top:3px">本地创建 · 本作者 ${c.authorCount} 条 / 共 ${c.count} 条</div></div>`).join('');
  const cBiliCards = cBiliMixes.map((m) => {
    const coverSrc = m.cover ? 'idy://thumb/' + m.id : String(m.coverUrl || '');
    const cnt = `本地 ${m.itemCount} 条${m.remoteTotal ? ` / B站 ${m.remoteTotal} 个稿件` : ''} · B站${m.biliKind === 'series' ? '系列' : '合集'}（只读）`;
    return `<div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
    ${coverSrc ? `<img src="${esc(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
    <div class="cov-top"><span class="badge bili">B站同步</span></div></div>
    <div class="mt" title="${esc(m.title)}">${esc(m.title)}</div><div class="muted" style="font-size:11px;margin-top:3px">${cnt}</div>
    <div style="margin-top:6px"><button class="btn sm" data-mixdl="${esc(m.id)}">下载全部视频</button></div></div>`;
  }).join('');
  const cDirCards = cDirMixes.map((m) => {
    const coverSrc = m.cover ? 'idy://thumb/' + m.id : String(m.coverUrl || '');
    return `<div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
    ${coverSrc ? `<img src="${esc(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
    <div class="cov-top"><span class="badge dir">本地目录</span></div></div>
    <div class="mt" title="${esc(m.title)}">${esc(m.title)}</div><div class="muted" style="font-size:11px;margin-top:3px">本地目录合集 · ${m.itemCount} 条</div></div>`;
  }).join('');
  const cMixSections = [];
  cMixSections.push(`<div class="set-group-t">本地创建合集 ${cLocalCols.length} <span class="muted" style="font-weight:400;font-size:11px">你在本机手动创建/整理的合集</span></div><div class="mix-row" style="flex-wrap:wrap">${cLocalCards || '<div class="muted">还没有本地创建合集（返回作者主页多选视频后可创建）</div>'}</div>`);
  cMixSections.push(`<div class="set-group-t">B站同步合集 ${cBiliMixes.length} <span class="muted" style="font-weight:400;font-size:11px">从B站UP主空间同步，只读；按BV号匹配本地视频</span></div><div class="mix-row" style="flex-wrap:wrap">${cBiliCards || `<div class="muted">还没有同步到B站合集${a.secUid ? '（点右上角「同步合集」拉取）' : '（缺MID，无法同步）'}</div>`}</div>`);
  if (cDirMixes.length) cMixSections.push(`<div class="set-group-t">本地目录合集 ${cDirMixes.length} <span class="muted" style="font-weight:400;font-size:11px">按本地素材文件夹自动识别</span></div><div class="mix-row" style="flex-wrap:wrap">${cDirCards}</div>`);
  page.innerHTML = `
    <div class="banner">${a.avatar ? `<img src="idy://avatar/${a.id}" onerror="this.remove()">` : ''}</div>
    <div class="author-head">
      <div class="author-row">${avatarHTML(a.name, 'big-avatar', a.id)}
        <div style="flex:1"><div class="author-name">${esc(a.name)} · 采集列表</div>
          <div class="author-sub">仅采集列表：封面/标题可在线预览，点卡片播放；勾选后可只下载选中的视频</div>
          <div class="author-stats">
            <span><b id="csTotal">${fmtCount((st0 && st0.count) || 0)}</b><small>已采集作品</small></span>
            <span><b id="csLocal">${fmtCount((st0 && st0.localCount) || 0)}</b><small>本地视频</small></span>
            <span><b>${cMixCount}</b><small>合集</small></span>
          </div>
        </div>
        <div class="author-actions">
          <button class="btn sm ghost" id="csBack">← 返回采集</button>
          <button class="btn sm ghost" id="csRefresh">刷新</button>
          ${a.secUid ? '<button class="btn sm ghost" id="csSyncMix" title="拉取B站合集/系列，并按BV号把本地视频匹配进合集">同步合集</button>' : ''}
          <button class="btn sm ghost" id="csMultiBtn">多选</button>
        </div>
      </div>
    </div>
    <div class="author-tabs">
      <div class="t on" data-cstab="works">采集作品 <span id="csCnt">${fmtCount((st0 && st0.count) || 0)}</span></div>
      <div class="t" data-cstab="mixes">合集 ${cMixCount}</div>
    </div>
    <div class="author-selbar hidden" id="csSelBar">
      <b>已选 <span id="csSelCount">0</span> 条</b>
      <button data-csa="all">全选</button>
      <button data-csa="none">清空</button>
      <button data-csa="download" class="danger" title="只下载勾选的视频；分P视频会下载全部分集">下载选中</button>
      <span class="asb-sp"></span>
      <button data-csa="exit">退出多选</button>
    </div>
    <div class="empty" id="csEmpty"><div class="big">▶</div>还没有采集到作品<div class="muted" style="margin-top:8px">正在扫描时列表会实时出现；也可以返回采集页重新开始</div></div>
    <div class="vwrap hidden" id="csWrap"><div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>
    <div class="pg hidden" id="csMixWrap">${cMixSections.join('')}</div>`;

  if ($('#csBack')) $('#csBack').onclick = () => { location.hash = '#/collect'; };
  $$('#csMixWrap [data-col]', page).forEach((el) => el.onclick = () => { location.hash = '#/col/' + el.dataset.col; });
  const csSel = { on: false, ids: new Set(), last: null };
  let csFeed = null;
  let stagedRows = [];
  let sig = '';
  let csTab = 'works';
  const syncCsSelUI = () => {
    const btn = $('#csMultiBtn');
    if (btn) { btn.textContent = csSel.on ? '退出多选' : '多选'; btn.classList.toggle('active', csSel.on); }
    const bar = $('#csSelBar');
    if (bar) {
      bar.classList.toggle('hidden', !csSel.on);
      const c = $('#csSelCount');
      if (c) c.textContent = String(csSel.ids.size);
      bar.querySelectorAll('[data-csa]').forEach((b) => {
        if (!['exit', 'all'].includes(b.dataset.csa)) b.disabled = csSel.ids.size === 0;
      });
    }
    const wrap = $('#csWrap');
    if (wrap) wrap.classList.toggle('multi-mode', csSel.on);
    if (wrap) $$('.card[data-work]', wrap).forEach((c) => c.classList.toggle('sel', csSel.ids.has(c.dataset.work)));
  };
  const finishCsSel = () => { csSel.ids.clear(); csSel.on = false; csSel.last = null; syncCsSelUI(); };
  const renderStagedRows = () => {
    const wrap = $('#csWrap'), empty = $('#csEmpty');
    if (csFeed) { if (feed === csFeed) feed = null; csFeed.destroy(); csFeed = null; }
    if (csTab !== 'works') return;
    if (!stagedRows.length) {
      if (empty) empty.classList.remove('hidden');
      if (wrap) wrap.classList.add('hidden');
      syncCsSelUI();
      return;
    }
    if (empty) empty.classList.add('hidden');
    if (wrap) wrap.classList.remove('hidden');
    const rows = stagedRows;
    csFeed = new VirtualFeed(page, {
      fetcher: async (offset, limit) => rows.slice(offset, offset + limit),
      infinite: true,
      isSelected: (w) => csSel.ids.has(w.id),
    });
    feed = csFeed;
    syncCsSelUI();
  };
  const pumpStaged = async (force = false) => {
    const st = await window.idy.stagedStats(id).catch(() => null);
    if (!routeAlive(epoch)) return;
    if (st) {
      if ($('#csTotal')) $('#csTotal').textContent = fmtCount(st.count || 0);
      if ($('#csLocal')) $('#csLocal').textContent = fmtCount(st.localCount || 0);
      if ($('#csCnt')) $('#csCnt').textContent = String(st.count || 0);
    }
    const nextSig = st ? `${st.count}:${st.updatedAt}:${st.localCount}:${st.localUpdatedAt}:${st.decidedAt || 0}` : '';
    if (csTab !== 'works') return;
    if (!force && nextSig === sig) return;
    sig = nextSig;
    const rows = st && st.count ? await window.idy.stagedList({ authorId: id, offset: 0, limit: 2000 }).catch(() => []) : [];
    if (!routeAlive(epoch)) return;
    stagedRows = rows;
    const valid = new Set(rows.map((x) => x.id));
    for (const sid of [...csSel.ids]) if (!valid.has(sid)) csSel.ids.delete(sid);
    renderStagedRows();
  };
  const csAct = async (act) => {
    if (act === 'exit') { finishCsSel(); return; }
    if (act === 'none') { csSel.ids.clear(); csSel.last = null; syncCsSelUI(); return; }
    if (act === 'all') {
      for (const r of stagedRows) csSel.ids.add(r.id);
      csSel.on = true; syncCsSelUI();
      toast(`已全选 ${csSel.ids.size} 条`);
      return;
    }
    if (act === 'download') {
      const ids = [...csSel.ids];
      if (!ids.length) return toast('先勾选要下载的视频');
      if (!confirm(`只下载勾选的 ${ids.length} 条视频？\n\n· 分P视频会下载全部分集\n· 已下载过的会自动跳过\n· 其余未勾选的未下载视频会记为「主动不下载」，以后全量补漏可选择是否包含`)) return;
      const r = await window.idy.stagedDownload({ authorId: id, ids }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('启动下载失败：' + ((r && r.error) || '未知错误'));
      const dec = r.decision || {};
      toast(`开始下载选中的 ${r.started || ids.length} 条视频${dec.skipped ? `；其余 ${dec.skipped} 条已记为主动不下载` : ''}（后台进行，可继续预览/勾选）`);
      finishCsSel();
    }
  };
  if ($('#csSelBar')) $('#csSelBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-csa]');
    if (b && !b.disabled) csAct(b.dataset.csa);
  });
  if ($('#csMultiBtn')) $('#csMultiBtn').onclick = () => {
    csSel.on = !csSel.on;
    if (!csSel.on) { csSel.ids.clear(); csSel.last = null; }
    syncCsSelUI();
    toast(csSel.on ? '多选模式：点卡片勾选，再点「下载选中」只下载勾选的视频' : '已退出多选');
  };
  const showCsTab = (tab) => {
    if (tab !== 'works' && tab !== 'mixes') return;
    csTab = tab;
    $$('[data-cstab]', page).forEach((x) => x.classList.toggle('on', x.dataset.cstab === tab));
    if (tab === 'mixes') {
      finishCsSel();
      if ($('#csMultiBtn')) $('#csMultiBtn').classList.add('hidden');
      if (csFeed) { if (feed === csFeed) feed = null; csFeed.destroy(); csFeed = null; }
      if ($('#csWrap')) $('#csWrap').classList.add('hidden');
      if ($('#csEmpty')) $('#csEmpty').classList.add('hidden');
      if ($('#csSelBar')) $('#csSelBar').classList.add('hidden');
      if ($('#csMixWrap')) $('#csMixWrap').classList.remove('hidden');
    } else {
      if ($('#csMultiBtn')) $('#csMultiBtn').classList.remove('hidden');
      if ($('#csMixWrap')) $('#csMixWrap').classList.add('hidden');
      renderStagedRows();
      pumpStaged(true);
    }
  };
  $$('[data-cstab]', page).forEach((t) => t.onclick = () => showCsTab(t.dataset.cstab));
  if ($('#csSyncMix')) $('#csSyncMix').onclick = async () => {
    const btn = $('#csSyncMix');
    const idleText = btn.textContent;
    btn.textContent = '同步中…'; btn.disabled = true;
    try {
      const r = await window.idy.colSyncAuthor(a.id).catch((e) => ({ ok: false, error: e.message }));
      if (!r || r.ok === false || r.error) return toast('同步合集失败：' + ((r && r.error) || '未知错误'));
      if (r.skipped) return toast(r.skipped === 'missing-sec' ? '没有 MID，无法同步B站合集' : '没有可同步的合集');
      toast(`已同步 ${r.collections || 0} 个合集，匹配本地视频 ${r.matched || 0} 条`);
      if (routeAlive(epoch)) renderRoute();
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = idleText; }
    }
  };
  if ($('#csRefresh')) $('#csRefresh').onclick = () => {
    if (csTab === 'mixes') renderRoute();
    else pumpStaged(true);
  };
  if ($('#csWrap')) $('#csWrap').addEventListener('click', (e) => {
    const card = e.target.closest('.card[data-work]');
    if (!card) return;
    const viaCheck = !!e.target.closest('.card-check');
    if (!viaCheck && !csSel.on && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault(); e.stopPropagation();
    csSel.on = true;
    const sid = card.dataset.work;
    if (viaCheck && !e.shiftKey) {
      if (csSel.ids.has(sid)) csSel.ids.delete(sid); else csSel.ids.add(sid);
    } else if (e.shiftKey && csSel.last) {
      const list = stagedRows.map((x) => x.id);
      const ia = list.indexOf(csSel.last), ib = list.indexOf(sid);
      if (ia >= 0 && ib >= 0) {
        const [s, t] = ia < ib ? [ia, ib] : [ib, ia];
        for (let i = s; i <= t; i++) csSel.ids.add(list[i]);
      } else if (csSel.ids.has(sid)) csSel.ids.delete(sid); else csSel.ids.add(sid);
    } else if (csSel.ids.has(sid)) csSel.ids.delete(sid);
    else csSel.ids.add(sid);
    csSel.last = sid;
    syncCsSelUI();
  });
  await pumpStaged(true);
  const timer = setInterval(() => { if ($('#csWrap')) pumpStaged(false); }, 2000);
  onLeave(() => { clearInterval(timer); if (csFeed) { if (feed === csFeed) feed = null; csFeed.destroy(); csFeed = null; } });
}

async function downloadBiliMix(id) {
  const info = await window.idy.mixGet(id).catch(() => null);
  if (!info) return toast('合集不存在');
  if (info.source !== 'bili') return toast('只有B站同步合集支持一键下载全部视频');
  const n = Number(info.remoteTotal) || 0;
  if (!confirm(`从B站拉取「${info.title || '合集'}」的全部视频并下载？${n ? `\n\nB站显示 ${n} 个稿件；` : '\n\n'}已下载的自动跳过，多 P 稿件下载全部分 P；下载任务会进入采集页下载列表。`)) return;
  const r = await window.idy.mixDownload(id).catch((e) => ({ ok: false, error: (e && e.message) || '启动下载失败' }));
  if (!r || !r.ok) return toast((r && r.error) || '启动下载失败');
  toast(`已开始下载合集全部视频（${r.started || r.total || 0} 个稿件，后台进行，已下载的自动跳过）`);
}

async function renderMix(id) {
  const epoch = ROUTE_EPOCH;
  const info = await window.idy.mixGet(id).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (!info) { toast('合集不存在'); return location.hash = '#/collections'; }
  const total = Number(info.itemCount) || await window.idy.mixCount(id).catch(() => 0);
  if (!routeAlive(epoch)) return;
  if (feed) { feed.destroy(); feed = null; }
  const isBili = info.source === 'bili';
  const kindText = isBili ? `B站同步${info.biliKind === 'series' ? '系列' : '合集'}（只读）` : '本地目录合集（按本地文件夹识别）';
  const sub = `${kindText}${info.authorName ? ` · UP主：${info.authorName}` : ''} · 本地 ${fmtCount(total || 0)} 条${isBili && info.remoteTotal ? ` / B站 ${info.remoteTotal} 个稿件` : ''}${isBili ? ' · 合集信息来自B站，视频文件保存在本地素材库' : ''}`;
  const actions = isBili ? `<button class="btn sm" data-mixdl="${esc(id)}">⬇ 一键下载合集全部视频${info.remoteTotal ? `（${fmtCount(info.remoteTotal)}）` : ''}</button>` : '';
  $('#page').innerHTML = pageShell(info.title || '合集', sub, actions) +
    (total ? `<div class="vwrap"><div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>`
      : `<div class="empty"><div class="big">⊞</div>${isBili ? '该B站合集里还没有已下载到本地的视频' : '合集里还没有视频'}</div>`);
  if (total) feed = new VirtualFeed($('#page'), {
    mode: 'mix',
    fetcher: (offset, limit) => window.idy.works({ mixId: id, limit, offset }),
  });
}

let searchSeq = 0;
async function renderSearch(query, tab = 'all', authorId = null, authorName = '', opt = {}) {
  const seq = ++searchSeq;
  const epoch = ROUTE_EPOCH;
  HY = query;
  const sort = opt.sort || 'new';
  const only = opt.only || null;
  const page = $('#page');
  const kind = tab === 'video' ? 'video' : null;
  if (paged) { paged.destroy(); paged = null; }
  const res = await window.idy.search(query, { limit: 1, authorId: authorId || null, kind, sort, only })
    .catch((e) => ({ total: 0, items: [], authors: [], collections: [], error: e.message }));
  if (seq !== searchSeq || !routeAlive(epoch)) return;
  pageQueue = [];
  const aCount = (res.authors || []).length;
  const foundTxt = tab === 'author' ? `找到 <b>${aCount}</b> 位UP主`
    : `找到 <b>${fmtCount(res.total || 0)}</b> 条视频${tab === 'all' && aCount ? `、${aCount} 位UP主` : ''}`;
  page.innerHTML = `<div class="search-page">
    <div class="search-head">“${esc(query)}” · ${authorId ? `仅在 <b>${esc(authorName || '该UP主')}</b> 的视频中搜索 · ` : ''}${foundTxt}${res.error ? ' · ' + esc(res.error) : ''}${authorId ? ` <span class="tag-pill" data-scope-clear>× 取消限定</span>` : ''}</div>
    <div class="search-tabs">${[['all', '综合'], ['video', '视频'], ...(authorId ? [] : [['author', 'UP主']])].map(([k, v]) => `<div class="t ${tab === k ? 'on' : ''}" data-stab="${k}">${v}</div>`).join('')}
      <span style="flex:1"></span>
      ${tab === 'author' ? '' : `<select class="mini-sel" id="searchSort">
        ${[['new', '最新发布'], ['old', '最早发布'], ['like', '点赞最多'], ['size', '体积最大']].map(([k, v]) => `<option value="${k}" ${sort === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>`}
    </div>
    ${tab === 'all' ? `<div class="chips" style="margin:4px 0 8px">
      ${[['', '全部'], ['fav', '已收藏'], ['watched', '看过'], ['pinned', '置顶']].map(([k, v]) => `<div class="chip ${(!only && !k) || only === k ? 'active' : ''}" data-sonly="${k}">${v}</div>`).join('')}
    </div>` : ''}
    ${tab === 'author' || tab === 'all' ? `<div class="author-list">${(res.authors || []).map((a) => `<div class="author-row-card" data-author="${a.id}">${avatarHTML(a.name, '', a.id)}<div><div style="font-weight:600">${esc(a.name)}</div><div class="muted" style="font-size:11px">${a.workCount} 视频</div></div></div>`).join('')}</div>` : ''}
    ${(res.collections || []).length && tab === 'all' ? `<div class="tag-row" style="margin:8px 0">${res.collections.map((c) => `<span class="tag-pill" data-col="${c.id}" title="本地创建合集">⊞ ${esc(c.name)} ${c.count}</span>`).join('')}</div>` : ''}
    ${tab !== 'author' ? `<div class="grid" id="searchGrid"></div>` : ''}
  </div>`;
  $$('[data-stab]', page).forEach((t) => t.onclick = () => {
    // 只有「综合」页有筛选条；切到视频页时不能把看不见的筛选条件继续带着
    const nextTab = t.dataset.stab;
    renderSearch(query, nextTab, authorId, authorName, { sort, only: nextTab === 'all' ? only : null });
  });
  $$('[data-col]', page).forEach((t) => t.onclick = () => location.hash = '#/col/' + t.dataset.col);
  const ss = $('#searchSort');
  if (ss) ss.onchange = () => renderSearch(query, tab, authorId, authorName, { sort: ss.value, only });
  $$('[data-sonly]', page).forEach((c) => c.onclick = () => renderSearch(query, tab, authorId, authorName, { sort, only: c.dataset.sonly || null }));
  if (authorId) {
    const x = $('[data-scope-clear]', page);
    if (x) x.onclick = () => { location.hash = '#/search?q=' + encodeURIComponent(query); };
  }
  if (tab === 'author') return;
  // 结果分批渲染：一次只取 60 条，滚到底再取，播放器顺序跟着累积
  paged = new PagedList(page, $('#searchGrid'),
    (o, l) => window.idy.search(query, { offset: o, limit: l, authorId: authorId || null, kind, sort, only }),
    (arr) => (arr.length ? arr.map(cardHTML).join('')
      : `<div class="empty" style="grid-column:1/-1"><div class="big">⌕</div>没有匹配的视频${only ? '（当前有筛选条件）' : ''}</div>`),
    { onItems: (arr) => pageQueue.push(...arr) });
}

async function renderMe() {
  const epoch = ROUTE_EPOCH;
  const stats = STATE.stats;
  const hisHead = await window.idy.history(0, 6).catch(() => ({ items: [], total: 0 }));
  const his = hisHead.items || [];
  const hisTotal = Number.isFinite(Number(hisHead.total)) ? Number(hisHead.total) : his.length;
  const favsHead = await window.idy.favs(0, 6).catch(() => ({ items: [], total: 0 }));
  const favs = favsHead.items || [];
  const favsTotal = Number.isFinite(Number(favsHead.total)) ? Number(favsHead.total) : favs.length;
  const dy = await window.idy.dyStatus().catch(() => ({ loggedIn: false, syncedAt: 0 }));
  const mine = await window.idy.dyMine().catch(() => ({ loggedIn: false }));
  if (!routeAlive(epoch)) return;   // 拉取期间已切走，别把「我的」页面盖到别的页面上
  const me = mine.user || null;
  const name = me ? me.nickname : '本地用户';
  const head = me && me.avatar
    ? `<div class="avatar" style="width:78px;height:78px"><img src="${esc(me.avatar)}" onerror="this.remove()"></div>`
    : avatarHTML('我', '');
  $('#page').innerHTML = `<div class="pg">
    <div class="me-head">${head}<div><div style="font-size:22px;font-weight:600">${esc(name)}</div>
      <div class="muted" style="font-size:12px">${me ? `B站号：${esc(me.douyinId || '--')}${me.signature ? ' · ' + esc(me.signature.slice(0, 34)) : ''}` : (dy.loggedIn ? 'B站已登录' : '未登录 · 数据仅保存在本机')}</div></div></div>
    <div class="login-card">${avatarHTML('B', '')}<div><div class="lc-t">${dy.loggedIn ? 'B站账号已登录' : '登录B站，同步关注列表'}</div>
      <div class="lc-d">${dy.loggedIn ? '关注列表实时取自B站' : '扫码登录后可拉取关注列表；不登录也能同步UP主公开数据'}</div></div>
      ${dy.loggedIn ? `<button class="btn ghost" id="meLogout">退出登录</button><button class="btn" id="meLogin">重新登录</button>` : `<button class="btn" id="meLogin">登录</button>`}</div>
    <div class="stat-grid">
      ${me ? `<div class="stat-cell" data-dylist="following"><b>${fmtCount(me.followingCount)}</b><span>关注</span></div>
      <div class="stat-cell"><b>${fmtCount(me.followerCount)}</b><span>粉丝</span></div>` : ''}
      <div class="stat-cell"><b>${fmtCount(hisTotal)}</b><span>观看过</span></div><div class="stat-cell"><b>${fmtCount(favsTotal)}</b><span>本地收藏</span></div>
      <div class="stat-cell"><b>${fmtCount(stats.works)}</b><span>本地视频</span></div><div class="stat-cell"><b>${fmtCount(stats.authors)}</b><span>UP主</span></div></div>
    <div class="panel" style="margin-top:20px"><div class="panel-row"><span class="k">B站数据同步</span><span class="v" id="dySyncVal">${dy.syncedAt ? '上次 ' + new Date(dy.syncedAt).toLocaleString() : '尚未同步'} · ${dy.authors} 位UP主可用</span><button class="btn sm" id="meDySync">同步</button></div>
    <div class="panel-row"><span class="k">继续观看</span><span class="v">${his.length ? esc(his[0].title) : '暂无记录'}</span>${his.length ? `<button class="btn sm" data-work="${his[0].id}">继续</button>` : ''}</div>
    <div class="panel-row"><span class="k">最近收藏</span><span class="v">${favs.length ? esc(favs[0].title) : '暂无收藏'}</span>${favs.length ? `<button class="btn sm ghost" data-work="${favs[0].id}">查看</button>` : ''}</div></div>
  </div>`;
  const wasLoggedIn = !!dy.loggedIn;
  $('#meLogin').onclick = async () => {
    const btn = $('#meLogin');
    btn.disabled = true; btn.textContent = '等待扫码…';
    toast('请在弹出的窗口扫码登录B站');
    try {
      const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
      if (!routeAlive(epoch)) return;
      if (r.error) toast('登录失败：' + r.error);
      else toast(r.loggedIn ? `登录成功：${(r.user && r.user.nickname) || ''}` : (r.cancelled ? '已取消登录' : '未完成登录'));
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = wasLoggedIn ? '重新登录' : '登录'; }
    }
    if (!routeAlive(epoch)) return;   // 登录期间已切走，不要重绘当前页面
    if ($('#page')) renderRoute();
  };
  const lo = $('#meLogout');
  if (lo) lo.onclick = async () => {
    if (!confirm('退出B站账号？本地素材、收藏和观看记录不受影响。')) return;
    lo.disabled = true;
    try {
      await window.idy.dyLogout();
    } catch (e) {
      lo.disabled = false;
      return toast('退出失败：' + ((e && e.message) || '未知错误'));
    }
    paintLoginBtn(null, false);
    if (!routeAlive(epoch)) return;
    toast('已退出B站账号，本地数据不受影响');
    renderRoute();
  };
  $$('[data-dylist]').forEach((c) => {
    c.style.cursor = 'pointer';
    c.onclick = () => { location.hash = '#/dy/' + c.dataset.dylist; };
  });
  onLeave(window.idy.onDyProgress((p) => {
    const v = $('#dySyncVal');
    if (!v) return;
    if (p.phase === 'progress') v.textContent = `同步中 ${p.done}/${p.total} · 已回填 ${p.works} 条 · 当前 ${p.current || ''}`;
    if (p.phase === 'done') v.textContent = p.stopped ? '已停止同步' : `同步完成 · 回填 ${p.works || 0} 条 · ${new Date().toLocaleTimeString()}`;
    if (p.phase === 'error') v.textContent = '同步失败：' + p.message;
  }));
  $('#meDySync').onclick = () => {
    const b = $('#meDySync');
    b.disabled = true; b.textContent = '同步中…';
    toast('已开始同步B站数据，进度显示在上方');
    window.idy.dySync().then((r) => {
      if (!b.isConnected) return;
      b.disabled = false; b.textContent = '同步';
      if (r && r.error) toast('同步失败：' + r.error);
      else if (r && r.started === false) toast(r.reason || 'B站数据正在同步中，请稍候');
      refreshState();
    }).catch((e) => { if (b.isConnected) { b.disabled = false; b.textContent = '同步'; } toast('同步失败：' + e.message); });
  };
}

async function renderDyList(kind) {
  const epoch = ROUTE_EPOCH;
  if (kind !== 'following') return location.hash = '#/me';
  const title = '我的关注';
  const page = $('#page');
  const subHint = '数据实时取自B站（需登录）';
  page.innerHTML = pageShell(title, subHint, '<span class="muted" id="dyListCount">加载中…</span>') +
    `<div class="pg" id="dyListBody"><div class="empty"><div class="big">…</div>正在拉取</div></div>`;
  const st = await window.idy.dyStatus().catch(() => ({ loggedIn: false }));
  if (!routeAlive(epoch)) return;
  if (!st.loggedIn) {
    $('#dyListBody').innerHTML = `<div class="empty"><div class="big">🔒</div>需要先登录B站<div style="margin-top:12px"><button class="btn" id="dyListLogin">登录</button></div></div>`;
    $('#dyListLogin').onclick = async () => {
      const btn = $('#dyListLogin');
      btn.disabled = true; btn.textContent = '等待扫码…';
      try {
        const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
        if (!routeAlive(epoch)) return;
        if (r.error) toast('登录失败：' + r.error);
        else if (r.loggedIn) { toast('登录成功'); renderRoute(); return; }
        else toast(r.cancelled ? '已取消登录' : '未完成登录');
      } finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = '登录'; } }
    };
    $('#dyListCount').textContent = '未登录';
    return;
  }
  if (kind === 'following') {
    let offset = 0, total = 0;
    const bindMore = (box) => {
      if (!box || box.querySelector('#dyFollowMore')) return;
      box.insertAdjacentHTML('beforeend', '<div id="dyMoreWrap" style="padding:10px 0"><button class="btn ghost" id="dyFollowMore" style="width:100%">加载更多</button></div>');
      $('#dyFollowMore').onclick = (ev) => { const w = ev.currentTarget.closest('#dyMoreWrap'); if (w) w.remove(); load(false); };
    };
    const load = async (reset) => {
      const r = await window.idy.dyFollowing(offset, 40).catch(() => null);
      if (!routeAlive(epoch) || !$('#dyListBody')) return;
      if (!r) {
        if (reset) {
          $('#dyListCount').textContent = '加载失败';
          $('#dyListBody').innerHTML = `<div class="empty"><div class="big">!</div>关注列表加载失败<div style="margin-top:12px"><button class="btn" id="dyListRetry">重试</button></div></div>`;
          $('#dyListRetry').onclick = () => renderRoute();
        } else {
          toast('加载更多失败，请重试');
          bindMore($('#dyFollowList'));
        }
        return;
      }
      const items = (r && r.items) || [];
      offset += items.length;
      total = (r && r.total) || total || offset;
      $('#dyListCount').textContent = `${fmtCount(total)} 位 · 已显示 ${offset}`;
      const html = items.map((u) => `
        <div class="author-row-card" data-sec="${esc(u.secUid || '')}">
          <span class="avatar" style="width:44px;height:44px"><img src="${esc(u.avatar)}" onerror="this.remove()">${esc((u.nickname || '?')[0])}</span>
          <div style="min-width:0;flex:1"><div style="font-weight:600">${esc(u.nickname)}</div>
          <div class="muted" style="font-size:11px">${fmtCount(u.followerCount)} 粉丝 · ${esc((u.signature || '').slice(0, 30) || '--')}</div></div>
          <button class="btn sm ghost">B站打开</button></div>`).join('');
      if (reset) $('#dyListBody').innerHTML = `<div class="author-list" id="dyFollowList"></div>`;
      const box = $('#dyFollowList');
      if (!box) return;
      if (!items.length && !box.children.length) {
        box.innerHTML = `<div class="empty"><div class="big">◌</div>没有关注任何账号</div>`;
        return;
      }
      box.insertAdjacentHTML('beforeend', html);
      $$('.author-row-card[data-sec]', box).forEach((el) => {
        el.onclick = () => window.idy.openExternal('https://space.bilibili.com/' + el.dataset.sec);
      });
      const more = $('#dyMoreWrap');
      if (more) more.remove();
      if (!r || !r.hasMore) return;
      bindMore(box);
    };
    await load(true);
    return;
  }


}

/* ---------- UP主项目管理 ---------- */
async function renderProjects() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  page.innerHTML = pageShell('UP主项目管理', '新增 / 修改 / 删除 / 彻底删除项目 / 暂时屏蔽 / 迁移目录 / 更新原始昵称 / 查重', '') + `
  <div class="pg">
    <div class="panel pj-card">
      <div class="pj-add-hd">
        <span>粘贴UP主主页链接 / MID（每行一个，可用「链接|自定义名称」），再点击“新增项目”：</span>
        <span class="pj-cats"><b>新增类型：</b> UP主视频</span>
      </div>
      <textarea id="pjLinks" class="collect-input pj-links" rows="4" spellcheck="false" placeholder="每行一个：UP主主页链接 / b23.tv 短链 / MID，可用 链接|自定义名称"></textarea>
      <div class="pj-actions">
        <button class="btn sm" id="pjAddBtn">新增项目</button>
        <button class="btn sm ghost" id="pjBackBtn">返回采集列表</button>
        <button class="btn sm ghost" id="pjImportDbBtn">导入项目数据库/列表</button>
        <span class="muted" id="pjAddSum"></span>
      </div>
    </div>
    <div class="pj-ops">
      <span class="muted">列表操作：</span>
      <button class="btn sm ghost" data-pjop="del">删除选中项目</button>
      <button class="btn sm ghost" data-pjop="migrate">批量迁移目录</button>
      <button class="btn sm ghost" data-pjop="toggle">切换工作状态</button>
      <button class="btn sm ghost" data-pjop="refresh">更新原始名称</button>
      <button class="btn sm ghost" data-pjop="purge">彻底删除项目</button>
      <button class="btn sm ghost" data-pjop="dup">查找名称/位置重复</button>
      <button class="btn sm ghost" data-pjop="clear">恢复已删除项目</button>
    </div>
    <div class="pj-bar">
      <span id="pjSummary">项目列表（共 0 个，选中 0 个）：</span>
      <label><input id="pjShowDeleted" type="checkbox"> 显示已删除</label>
      <span class="muted">排序</span>
      <select id="pjSort" class="ipt">
        <option value="0">工作状态-名称-类别</option>
        <option value="1">类别-名称-工作状态</option>
        <option value="2">类别-工作状态-名称</option>
        <option value="3">工作状态-类别-名称</option>
      </select>
      <label><input id="pjRev" type="checkbox"> 逆序</label>
      <button class="btn sm ghost" id="pjReload">刷新</button>
      <span class="muted" id="pjState"></span>
    </div>
    <div id="pjDupBox" class="pj-dup hidden"></div>
    <div class="panel pj-wrap">
      <table class="pj-table">
        <thead><tr><th class="pj-c0"><input id="pjAll" type="checkbox"></th><th class="pj-c1">序号</th><th class="pj-c2">类别</th><th>自定义名称</th><th>原始名称（昵称）</th><th>保存位置</th><th class="pj-c3">工作状态</th></tr></thead>
        <tbody id="pjBody"><tr><td colspan="7" class="muted" style="padding:22px;text-align:center">加载中…</td></tr></tbody>
      </table>
    </div>
    <div class="muted pj-hint">双击<b>序号</b>列更新原始名称，双击<b>类别</b>列显示项目信息，双击<b>自定义名称</b>列修改自定义名称，双击<b>原始名称</b>列跳转网页，双击<b>保存位置</b>列修改保存位置，双击<b>工作状态</b>列切换状态</div>
  </div>`;

  const joinRoot = (rel) => {
    const root = String(STATE.sourceRoot || '').replace(/[\\/]+$/, '');
    const r = String(rel || '').replace(/\//g, '\\').replace(/^\\+/, '');
    return root && r ? root + '\\' + r : (root || '');
  };
  const catOf = (a) => (a.group ? (a.group === '我的点赞' ? '喜欢视频' : '收藏视频') : 'UP主视频');
  const origName = (a) => a.dyName || a.name || '';
  const statusOf = (a) => {
    if (a.hidden) return ['deleted', '已删除'];
    if (a.group) return ['group', '虚拟分组'];
    if (a.blocked) return ['blocked', '已屏蔽'];
    if (!a.secUid) return ['nosec', '缺 MID'];
    if (a.status === 'running') return ['running', `采集中 第 ${a.page || 1} 页`];
    if (a.status === 'wait') return ['wait', '等待采集'];
    if (a.status === 'partial') return ['wait', a.fresh ? `增量完成 新采 ${a.fresh}` : '增量完成(未全量)'];
    if (a.status === 'done') return ['done', a.fresh ? `采集完成 新采 ${a.fresh}` : '采集完成'];
    if (a.status === 'fail') return ['fail', '采集失败'];
    return ['need', '需采集'];
  };
  const sRank = { running: 0, wait: 1, need: 2, fail: 3, done: 4, nosec: 5, blocked: 6, group: 7, deleted: 8 };
  const cRank = { UP主视频: 0, 喜欢视频: 1, 收藏视频: 2 };

  let pjItems = [];
  let pjPick = new Set();
  let pjDupIds = new Set();
  let pjSort = 0;
  let pjRev = false;
  let pjRunning = false;
  let busyOp = '';
  const byName = (a, b) => String(a.alias || a.name || '').localeCompare(String(b.alias || b.name || ''), 'zh-CN');
  const cmp = (x, y) => {
    const sx = statusOf(x)[0], sy = statusOf(y)[0];
    const cx = cRank[catOf(x)] || 0, cy = cRank[catOf(y)] || 0;
    let v = 0;
    if (pjSort === 1) v = (cx - cy) || byName(x, y) || (sRank[sx] - sRank[sy]);
    else if (pjSort === 2) v = (cx - cy) || (sRank[sx] - sRank[sy]) || byName(x, y);
    else if (pjSort === 3) v = (sRank[sx] - sRank[sy]) || (cx - cy) || byName(x, y);
    else v = (sRank[sx] - sRank[sy]) || byName(x, y) || (cx - cy);
    return pjRev ? -v : v;
  };
  const visible = () => pjItems.filter((a) => $('#pjShowDeleted').checked || !a.hidden);
  const paint = () => {
    const box = $('#pjBody');
    if (!box) return;
    const rows = visible().sort(cmp);
    const selN = rows.filter((a) => pjPick.has(a.id)).length;
    $('#pjSummary').textContent = `项目列表（共 ${rows.length} 个，选中 ${selN} 个）：`;
    const all = $('#pjAll');
    if (all) {
      all.checked = rows.length > 0 && rows.every((a) => pjPick.has(a.id));
      all.indeterminate = !all.checked && rows.some((a) => pjPick.has(a.id));
    }
    if (!rows.length) { box.innerHTML = '<tr><td colspan="7" class="muted" style="padding:22px;text-align:center">没有项目</td></tr>'; return; }
    const top = box.closest('.pj-wrap') ? box.closest('.pj-wrap').scrollTop : 0;
    box.innerHTML = rows.map((a, i) => {
      const [sk, st] = statusOf(a);
      const dir = joinRoot(a.absDir || a.dirRel || a.name);
      const cls = [a.hidden ? 'pj-deleted' : '', a.blocked ? 'pj-blocked' : '', pjDupIds.has(a.id) ? 'pj-dup-row' : ''].filter(Boolean).join(' ');
      return `<tr data-id="${esc(a.id)}" class="${cls}">
        <td><input type="checkbox" class="pj-chk" data-id="${esc(a.id)}" ${pjPick.has(a.id) ? 'checked' : ''}></td>
        <td data-cell="seq" title="双击更新原始名称">${i + 1}</td>
        <td data-cell="cat" title="双击显示项目信息">${catOf(a)}</td>
        <td data-cell="alias" title="双击修改自定义名称">${esc(a.alias || a.name)}</td>
        <td data-cell="orig" title="双击跳转B站主页">${esc(origName(a))}</td>
        <td data-cell="dir" class="pj-path" title="${esc(dir)}&#10;双击修改保存位置">${esc(dir)}</td>
        <td data-cell="status" class="pj-st pj-st-${sk}" title="双击切换工作状态">${esc(st)}</td>
      </tr>`;
    }).join('');
    if (top) box.closest('.pj-wrap').scrollTop = top;
  };
  const refreshProjects = async () => {
    const r = await window.idy.collectList().catch(() => null);
    if (!routeAlive(epoch) || !r || !$('#pjBody')) return;
    pjRunning = !!r.running;
    pjItems = r.items || [];
    const ids = new Set(pjItems.map((a) => a.id));
    for (const id of [...pjPick]) if (!ids.has(id)) pjPick.delete(id);
    if (!$('#pjShowDeleted').checked) for (const a of pjItems) if (a.hidden) pjPick.delete(a.id);
    paint();
  };
  const runOp = async (btn, fn) => {
    if (busyOp) return;
    const old = btn.textContent;
    busyOp = btn.dataset.pjop || 'op';
    btn.disabled = true; btn.textContent = '处理中…';
    try { return await fn(); } finally { busyOp = ''; btn.disabled = false; btn.textContent = old; }
  };
  const pickedIds = () => visible().filter((a) => pjPick.has(a.id)).map((a) => a.id);
  const pickedItems = () => visible().filter((a) => pjPick.has(a.id));

  // —— 表头/行选择 ——
  $('#pjAll').onchange = (e) => {
    const rows = visible();
    if (e.target.checked) for (const a of rows) pjPick.add(a.id); else for (const a of rows) pjPick.delete(a.id);
    paint();
  };
  $('#pjBody').addEventListener('change', (e) => {
    const cb = e.target.closest('.pj-chk');
    if (!cb) return;
    if (cb.checked) pjPick.add(cb.dataset.id); else pjPick.delete(cb.dataset.id);
    paint();
  });
  $('#pjShowDeleted').onchange = () => {
    if (!$('#pjShowDeleted').checked) for (const a of pjItems) if (a.hidden) pjPick.delete(a.id);
    paint();
  };
  $('#pjSort').onchange = (e) => { pjSort = Number(e.target.value) || 0; paint(); };
  $('#pjRev').onchange = (e) => { pjRev = e.target.checked; paint(); };
  $('#pjReload').onclick = () => refreshProjects();

  // —— 双击单元格操作 ——
  $('#pjBody').addEventListener('dblclick', async (e) => {
    const td = e.target.closest('td[data-cell]');
    if (!td) return;
    const tr = td.closest('tr');
    const a = pjItems.find((x) => x.id === tr.dataset.id);
    if (!a) return;
    const cell = td.dataset.cell;
    if (cell === 'seq') {
      if (a.group) return toast('虚拟分组不能更新原始昵称');
      const st = $('#pjState');
      if (st) st.textContent = `正在更新「${a.name}」原始昵称…`;
      const r = await window.idy.projectsRefreshOriginal([a.id]).catch((err) => ({ ok: false, error: err.message }));
      if (!routeAlive(epoch) || !$('#pjState')) return;
      $('#pjState').textContent = '';
      toast(r && r.ok ? (r.updated ? `已更新原始昵称：${a.name}` : `更新失败：${r.error || (r.errors && r.errors[0]) || '未知原因'}`) : '更新失败');
      await refreshProjects();
    } else if (cell === 'cat') {
      if (a.group) return toast(`${catOf(a)}（${a.name}）· 虚拟分组 · 本地 ${a.workCount || 0} 条`);
      location.hash = '#/author/' + encodeURIComponent(a.id);
    } else if (cell === 'alias') {
      const v = await askText(`修改自定义名称（原名称：${a.name}）`, { value: a.alias || '', placeholder: '留空则显示原名称', hint: '只影响显示，不改磁盘目录和原名称' });
      if (v === null || !routeAlive(epoch)) return;
      const r = await window.idy.collectAuthorEdit(a.id, { alias: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
      if (!routeAlive(epoch)) return;
      if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
      toast('已保存自定义名称');
      await refreshProjects();
    } else if (cell === 'orig') {
      if (!a.secUid) return toast('该项目没有 MID，无法打开B站主页');
      window.idy.openExternal('https://space.bilibili.com/' + a.secUid);
    } else if (cell === 'dir') {
      if (a.group) return toast('虚拟分组项目不能修改保存位置');
      if (a.hidden) return toast('已删除项目不能修改保存位置');
      const cur = a.dirRel || a.name;
      const v = await askText(`修改保存位置（「${a.name}」）`, { value: cur, placeholder: '素材根目录下的目录名', hint: '会同时重命名磁盘目录并更新UP主/视频索引，目录名不能含 \\ / : * ? " < > |' });
      if (v === null || String(v).trim() === cur || !routeAlive(epoch)) return;
      const r = await window.idy.projectsRenameDir(a.id, String(v).trim()).catch((err) => ({ ok: false, error: err.message }));
      if (!routeAlive(epoch)) return;
      if (!r || !r.ok) return toast('修改保存位置失败：' + ((r && r.error) || ''));
      toast(`已迁移目录 → ${r.dirRel}`);
      await refreshProjects();
    } else if (cell === 'status') {
      if (a.hidden) {
        const r = await window.idy.collectAuthorRestore(a.id).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('恢复失败：' + ((r && r.error) || ''));
        toast(`已恢复采集：${a.name}`);
      } else if (a.group) {
        toast('虚拟分组项目无需切换状态');
      } else {
        const r = await window.idy.collectAuthorBlock(a.id, !a.blocked).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('操作失败：' + ((r && r.error) || ''));
        toast(a.blocked ? `已取消屏蔽：${a.name}` : `已屏蔽（暂停采集）：${a.name}`);
      }
      await refreshProjects();
    }
  });

  // —— 顶部：新增项目 / 导入 / 返回 ——
  $('#pjBackBtn').onclick = () => { location.hash = '#/collect'; };
  $('#pjAddBtn').onclick = async () => {
    const cats = ['author'];
    const text = $('#pjLinks').value.trim();
    if (!text) return toast('请粘贴UP主主页链接 / 分享链接 / MID');
    const btn = $('#pjAddBtn');
    const old = btn.textContent; btn.disabled = true; btn.textContent = '新增中…';
    const r = await window.idy.projectsAdd({ text, cats }).catch((e) => ({ ok: false, error: e.message }));
    if (btn.isConnected) { btn.disabled = false; btn.textContent = old; }
    if (!routeAlive(epoch) || !$('#pjAddSum')) return;
    if (!r || !r.ok) { toast('新增失败：' + ((r && r.error) || '未知错误')); return; }
    const parts = [];
    if (r.added) parts.push(`新增 ${r.added}`);
    if (r.existing) parts.push(`已存在 ${r.existing}`);
    if (r.restored) parts.push(`恢复 ${r.restored}`);
    if (r.failed) parts.push(`失败 ${r.failed}`);
    const sumEl = $('#pjAddSum');
    if (sumEl) sumEl.textContent = `上次结果：${parts.join(' · ') || '没有变化'}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`;
    toast(`新增项目完成：${parts.join(' · ') || '没有变化'}`);
    if (r.added && cats.includes('author')) $('#pjLinks').value = '';
    await refreshProjects();
  };
  $('#pjImportDbBtn').onclick = async () => {
    const btn = $('#pjImportDbBtn');
    const old = btn.textContent; btn.disabled = true; btn.textContent = '导入中…';
    const r = await window.idy.projectsImportDatabase().catch((e) => ({ ok: false, error: e.message }));
    if (btn.isConnected) { btn.disabled = false; btn.textContent = old; }
    if (!routeAlive(epoch)) return;
    if (!r || !r.ok) { if (r && r.canceled) return; toast('导入失败：' + ((r && r.error) || '未知错误')); return; }
    toast(`导入数据库完成：新增 ${r.added} · 已存在 ${r.existing} · 恢复 ${r.restored} · 失败 ${r.failed}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`);
    await refreshProjects();
  };
  
  // —— 列表操作 ——
  $$('[data-pjop]').forEach((btn) => btn.onclick = () => runOp(btn, async () => {
    const op = btn.dataset.pjop;
    const items = pickedItems();
    const ids = items.map((a) => a.id);
    if (op === 'dup') {
      const r = await window.idy.projectsFindDuplicates().catch((e) => ({ ok: false, error: e.message }));
      if (!routeAlive(epoch) || !$('#pjDupBox')) return;
      if (!r || !r.ok) return toast('查重失败：' + ((r && r.error) || ''));
      pjDupIds = new Set(); const box = $('#pjDupBox');
      if (!r.groups.length) { box.classList.add('hidden'); box.innerHTML = ''; paint(); return toast('没有发现名称 / 位置 / MID 重复的项目'); }
      for (const g of r.groups) for (const it of g.items) pjDupIds.add(it.id);
      box.innerHTML = `<div class="pj-dup-hd">发现 ${r.groups.length} 组重复</div>` + r.groups.map((g) => `<div class="pj-dup-line"><span class="pill bad">${esc(g.type)}</span><b>${esc(g.key)}</b><span class="muted">${g.items.map((x) => `${esc(x.name)}（${esc(x.dir)}）`).join('　|　')}</span></div>`).join('');
      box.classList.remove('hidden');
      paint();
      toast(`发现 ${r.groups.length} 组重复，已高亮标出`);
      return;
    }
    if (!ids.length) return toast('先勾选项目');
    if (op === 'del') {
      if (!confirm(`删除选中的 ${ids.length} 个采集项目？\n\n· 只是移出采集列表，今后不再自动采集\n· 已有视频不会进回收站，仍可在首页、搜索和UP主页正常查看\n· 勾选“显示已删除”后可双击工作状态恢复采集`)) return;
      let ok = 0;
      for (const id of ids) { const r = await window.idy.collectAuthorDelete(id).catch(() => null); if (r && r.ok) ok++; }
      toast(`已移出采集列表 ${ok} 个项目，本地视频保留`);
      await refreshProjects();
    } else if (op === 'migrate') {
      const good = items.filter((a) => !a.hidden && !a.group);
      if (!good.length) return toast('选中的项目都不能迁移目录（虚拟分组/已删除）');
      const pre = await askText(`批量迁移目录（选中 ${good.length} 个）`, { value: '', placeholder: '例如：2026_ 或 客户A_', hint: '目录会重命名为“前缀+原目录名”，磁盘文件夹与索引同步迁移；单个改名可双击保存位置列' });
      if (pre === null || !String(pre).trim()) return;
      const r = await window.idy.projectsBatchRename(good.map((a) => a.id), String(pre).trim()).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('迁移失败：' + ((r && r.error) || ''));
      toast(`已迁移 ${r.updated} 个目录${r.failed ? `，失败 ${r.failed}：${r.errors[0] || ''}` : ''}`);
      await refreshProjects();
    } else if (op === 'toggle') {
      const good = items.filter((a) => !a.hidden && !a.group);
      if (!good.length) return toast('选中的项目没有可切换状态的对象（虚拟分组/已删除不可切换）');
      const allBlocked = good.every((a) => a.blocked);
      let ok = 0;
      for (const a of good) { const r = await window.idy.collectAuthorBlock(a.id, !allBlocked).catch(() => null); if (r && r.ok) ok++; }
      toast(allBlocked ? `已取消屏蔽 ${ok} 个项目（恢复采集）` : `已屏蔽 ${ok} 个项目（暂停采集，保留视频）`);
      await refreshProjects();
    } else if (op === 'refresh') {
      const good = items.filter((a) => !a.group);
      if (!good.length) return toast('先勾选要更新原始名称的项目');
      if ($('#pjState')) $('#pjState').textContent = `正在更新 ${good.length} 个项目的原始昵称…`;
      const r = await window.idy.projectsRefreshOriginal(good.map((a) => a.id)).catch((e) => ({ ok: false, error: e.message }));
      if (!routeAlive(epoch)) return;
      if ($('#pjState')) $('#pjState').textContent = '';
      if (!r || !r.ok) return toast('更新失败：' + ((r && r.error) || ''));
      toast(`更新原始名称完成：成功 ${r.updated} · 失败 ${r.failed}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`);
      await refreshProjects();
    } else if (op === 'purge') {
      if (!confirm(`彻底删除选中的 ${ids.length} 个采集项目？\n\n· 只从采集列表和项目管理列表移除，不再自动/批量采集\n· 不删除磁盘文件、视频索引和UP主资料\n· 视频仍可在首页、搜索、UP主页、收藏和历史正常查看，关注页也保留该UP主\n· 列表中不再显示；如需恢复采集，请重新添加UP主链接/MID`)) return;
      const r = await window.idy.projectsPurge(ids, false).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('彻底删除项目失败：' + ((r && r.error) || ''));
      toast(`已从采集列表彻底移除 ${r.removed} 个项目，视频和关注页均保留${r.failed ? `，失败 ${r.failed}：${r.errors[0] || ''}` : ''}`);
      pjDupIds = new Set();
      await refreshProjects();
    } else if (op === 'clear') {
      const hiddenIds = items.filter((a) => a.hidden).map((a) => a.id);
      if (!hiddenIds.length) return toast('选中的项目没有“已删除”标记');
      let ok = 0;
      for (const id of hiddenIds) { const r = await window.idy.collectAuthorRestore(id).catch(() => null); if (r && r.ok) ok++; }
      toast(`已恢复 ${ok} 个采集项目`);
      await refreshProjects();
    }
  }));
  const collectRunningGuard = () => {
    // 项目页没有 #colState，旧判断永远为 false；用列表状态 + 全局任务中心判断
    if (pjRunning || (typeof TASKS !== 'undefined' && [...TASKS.values()].some((t) => t.type === 'collect' && t.status === 'running'))) {
      toast('采集任务进行中，请先停止采集再移除项目');
      return true;
    }
    return false;
  };

  await refreshProjects();
}

