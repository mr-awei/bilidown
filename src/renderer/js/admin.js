'use strict';

// 合集与标签、统计、回收站、看板、日志、修复、存储、体检、弹窗、评论抽屉
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- 合集 / 标签 ---------- */
async function renderCollections() {
  const epoch = ROUTE_EPOCH;
  const list = await window.idy.colList();
  const allMixes = await window.idy.mixListAll().catch(() => []);
  if (!routeAlive(epoch)) return;
  const cols = list.filter((c) => c.kind !== 'tag');
  const tags = list.filter((c) => c.kind === 'tag');
  const biliMixes = allMixes.filter((m) => m.source === 'bili');
  const dirMixes = allMixes.filter((m) => m.source !== 'bili');
  const mixCard = (m, isBili) => {
    const coverSrc = m.cover ? 'idy://thumb/' + m.id : String(m.coverUrl || '');
    const meta = isBili
      ? `${esc(m.authorName || '未知UP主')} · 本地 ${m.itemCount} 条${m.remoteTotal ? ` / B站 ${m.remoteTotal} 个稿件` : ''}`
      : `${esc(m.authorName || '未知UP主')} · ${m.itemCount} 条`;
    return `<div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
      ${coverSrc ? `<img src="${esc(coverSrc)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : ''}
      <div class="cov-top"><span class="badge ${isBili ? 'bili' : 'dir'}">${isBili ? 'B站同步' : '本地目录'}</span></div></div>
      <div class="mt" title="${esc(m.title)}">${esc(m.title)}</div>
      <div class="muted" style="font-size:11px;margin-top:3px">${meta}</div>
      ${isBili ? `<div style="margin-top:6px"><button class="btn sm" data-mixdl="${esc(m.id)}">下载全部视频</button></div>` : ''}</div>`;
  };
  $('#page').innerHTML = pageShell('合集', '本地创建合集、本地目录合集、B站同步合集分开显示，不会混在一起', `<button class="btn sm" id="colNew">＋ 新建本地合集</button><button class="btn sm ghost" id="tagNew">＋ 新建标签</button>`) +
    `<div class="pg">
      <div class="set-group-t">本地创建合集 ${cols.length} <span class="muted" style="font-weight:400;font-size:11px">你在本机手动创建/整理的合集</span></div>
      <div class="mix-row" style="flex-wrap:wrap">${cols.map((c) => `
      <div class="mix-card" data-col="${c.id}" style="flex:0 0 200px"><div class="cover"><div class="ph">⊞</div>
      <div class="cov-top"><span class="badge local">本地创建</span></div></div>
      <div class="mt">${esc(c.name)} · ${c.count}</div></div>`).join('') || '<div class="muted">还没有本地创建合集</div>'}</div>
      <div class="set-group-t">B站同步合集 ${biliMixes.length} <span class="muted" style="font-weight:400;font-size:11px">从B站UP主空间同步，只读；本地视频按BV号自动匹配</span></div>
      <div class="mix-row" style="flex-wrap:wrap">${biliMixes.map((m) => mixCard(m, true)).join('') || '<div class="muted">还没有同步到B站合集（到UP主主页点「同步合集」）</div>'}</div>
      <div class="set-group-t">本地目录合集 ${dirMixes.length} <span class="muted" style="font-weight:400;font-size:11px">按本地素材文件夹自动识别</span></div>
      <div class="mix-row" style="flex-wrap:wrap">${dirMixes.map((m) => mixCard(m, false)).join('') || '<div class="muted">没有本地目录合集</div>'}</div>
      <div class="set-group-t">标签 ${tags.length}</div>
      <div class="tag-row">${tags.map((c) => `<span class="tag-pill" data-col="${c.id}">${esc(c.name)} ${c.count}</span>`).join('') || '<div class="muted">还没有标签</div>'}</div>
    </div>`;
  $('#colNew').onclick = async () => {
    const name = await askText('新建合集', { placeholder: '例如：骑行合集', hint: '合集给整本，标签给单条视频' });
    if (!name || !routeAlive(epoch)) return;
    try {
      const r = await window.idy.colSave(name, null, 'collection');
      if (!r) return toast('创建失败：名称为空');
      if (routeAlive(epoch)) renderCollections();
    } catch (e) { toast('创建失败：' + ((e && e.message) || '未知错误')); }
  };
  $('#tagNew').onclick = async () => {
    const name = await askText('新建标签', { placeholder: '例如：雨天', hint: '标签可以打在单条视频上' });
    if (!name || !routeAlive(epoch)) return;
    try {
      const r = await window.idy.colSave(name, null, 'tag');
      if (!r) return toast('创建失败：名称为空');
      if (routeAlive(epoch)) renderCollections();
    } catch (e) { toast('创建失败：' + ((e && e.message) || '未知错误')); }
  };
  $$('[data-col]').forEach((el) => el.onclick = () => location.hash = '#/col/' + el.dataset.col);
}

async function renderCol(id) {
  const epoch = ROUTE_EPOCH;
  const list = await window.idy.colList();
  if (!routeAlive(epoch)) return;
  const c = list.find((x) => x.id === id);
  if (!c) { toast('合集不存在'); return location.hash = '#/collections'; }
  if (feed) { feed.destroy(); feed = null; }
  const isTag = c.kind === 'tag';
  const ctype = isTag ? '标签' : '合集';
  const total = Number(c.count || 0);
  $('#page').innerHTML = pageShell(c.name, `${isTag ? '本地创建标签' : '本地创建合集'} · ${total} 条视频（自己手动创建，不是B站同步合集）`, `<button class="btn sm ghost" id="colRename">重命名</button><button class="btn sm ghost" id="colDel">删除</button><button class="btn sm ghost" id="colExport">导出标题</button>`) +
    (total ? `<div class="vwrap"><div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>` : `<div class="empty"><div class="big">⊞</div>空${ctype}</div>`);
  $('#colRename').onclick = async () => {
    const name = await askText('重命名', { value: c.name });
    if (!name) return;
    try {
      const r = await window.idy.colSave(name, id);
      if (!r) return toast('重命名失败：名称为空');
      if (routeAlive(epoch)) renderRoute();
    } catch (e) { toast('重命名失败：' + ((e && e.message) || '未知错误')); }
  };
  $('#colDel').onclick = async () => {
    if (!confirm(`删除${ctype}「${c.name}」？（视频文件不受影响）`)) return;
    try { await window.idy.colDel(id); location.hash = '#/collections'; }
    catch (e) { toast('删除失败：' + ((e && e.message) || '未知错误')); }
  };
  const ex = $('#colExport');
  if (ex) ex.onclick = async () => {
    const r = await window.idy.exportDesc({ type: 'collection', id }).catch(() => null);
    toast(r ? `已导出 ${r.n} 条标题` : '已取消导出');
  };
    // 大合集不再一次性渲染，复用信息流的窗口化滚动
  if (total) feed = new VirtualFeed($('#page'), { mode: 'collection', fetcher: (offset, limit) => window.idy.colWorks(id, offset, limit) });
}

async function openCollectionPicker(workId) {
  const list = await window.idy.colList();
  const hasRows = await window.idy.colOfWork(workId) || [];
  const has = hasRows.map((x) => x.id);
  showCtx(Math.round(window.innerWidth / 2 - 100), 180, [
    ...list.map((c) => ({
      label: (has.includes(c.id) ? '✓ ' : '') + c.name, hint: c.kind === 'tag' ? '本地标签' : `本地合集 · ${c.count} 条`,
      run: async () => {
        try {
          if (has.includes(c.id)) { await window.idy.colRemove(c.id, workId); toast(`已从${c.kind === 'tag' ? '标签' : '合集'}移出`); }
          else { const n = await window.idy.colAdd(c.id, workId); if (n === 0) return toast('加入失败'); toast(`已加入${c.kind === 'tag' ? '标签' : '合集'}`); }
        } catch (e) { toast('操作失败：' + ((e && e.message) || '未知错误')); }
      }
    })),
    { sep: true },
    { label: '＋ 新建合集', run: async () => { const name = await askText('新建合集', { placeholder: '合集名称' }); if (!name) return; try { const r = await window.idy.colSave(name, null, 'collection'); if (!r) return toast('创建失败：名称为空'); await window.idy.colAdd(r.id, workId); toast('已加入新合集'); } catch (e) { toast('创建失败：' + ((e && e.message) || '未知错误')); } } },
    { label: '＋ 新建标签', run: async () => { const name = await askText('新建标签', { placeholder: '标签名称' }); if (!name) return; try { const r = await window.idy.colSave(name, null, 'tag'); if (!r) return toast('创建失败：名称为空'); await window.idy.colAdd(r.id, workId); toast('已加入新标签'); } catch (e) { toast('创建失败：' + ((e && e.message) || '未知错误')); } } }
  ]);
}

/* ---------- 回收站 ---------- */
async function renderTrash() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  const r = await window.idy.trashList({ limit: 300 }).catch(() => ({ items: [], total: 0 }));
  if (!routeAlive(epoch)) return;
  page.innerHTML = pageShell('回收站', '软删除只改索引，磁盘文件不动 · 30 天后自动清记录',
    `<span class="muted">${fmtCount(r.total || 0)} 条</span>
     <button class="btn sm ghost" id="trashPurge">清空回收站</button>`) +
    `<div class="pg"><div class="panel" id="trashList"></div></div>`;
  const box = $('#trashList');
  const truncNote = r.total > r.items.length ? `<div class="muted" style="padding:8px 14px">仅显示前 ${r.items.length} 条（共 ${fmtCount(r.total)} 条），可逐条恢复或清空</div>` : '';
  box.innerHTML = r.items.length ? truncNote + r.items.map((w) => `<div class="panel-row">
      <img src="idy://thumb/${w.id}" style="width:56px;height:74px;border-radius:5px;object-fit:cover;flex:0 0 56px" onerror="this.style.visibility='hidden'">
      <div style="flex:1;min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(w.title || w.filename)}</div>
        <div class="muted" style="font-size:12px">${esc(w.author)} · ${fmtDate(w.trashedAt || w.createdAt)} 删除</div></div>
      <button class="btn sm" data-restore="${w.id}">恢复</button>
      <button class="btn sm ghost" data-gone="${w.id}">彻底移除索引</button>
    </div>`).join('') : '<div class="empty" style="padding:26px"><div class="big">♻</div>回收站是空的</div>';
  box.onclick = async (e) => {
    const rs = e.target.closest('[data-restore]');
    if (rs) {
      const r = await window.idy.workRestore([rs.dataset.restore]).catch((err) => ({ error: err.message }));
      if (!routeAlive(epoch)) return;
      if (r && r.error) return toast('恢复失败：' + r.error);
      toast('已恢复');
      renderTrash();
      return;
    }
    const gn = e.target.closest('[data-gone]');
    if (gn) {
      if (!confirm('只删除索引记录，磁盘文件保留。确定？')) return;
      const r = await window.idy.purgeWorks([gn.dataset.gone]).catch((err) => ({ error: err.message }));
      if (!routeAlive(epoch)) return;
      if (r && r.error) return toast('移除失败：' + r.error);
      toast('已移除索引');
      renderTrash();
    }
  };
  $('#trashPurge').onclick = async () => {
    if (!confirm('清空回收站？只清索引记录，磁盘文件不受影响。')) return;
    const n = await window.idy.purgeTrash().catch((e) => ({ error: e.message }));
    if (!routeAlive(epoch)) return;
    if (!n || n.error) return toast('清空失败：' + ((n && n.error) || '未知错误'));
    toast(`已清理 ${n.n || 0} 条记录`);
    renderTrash();
  };
}

/* ---------- 采集看板 ---------- */
async function renderDashboard() {
  const epoch = ROUTE_EPOCH;
  const d = await window.idy.dashboard().catch((e) => ({ error: e.message }));
  if (!routeAlive(epoch)) return;
  if (!d || d.error) { $('#page').innerHTML = `<div class="empty"><div class="big">!</div>看板数据读取失败：${esc((d && d.error) || '')}</div>`; return; }
  const t = d.trend || { items: [], ok: 0, total: 0, avgMs: 0 };
  const maxMs = Math.max(1, ...t.items.map((x) => x.ms));
  const rate = t.total ? Math.round((t.ok / t.total) * 100) : 0;
  $('#page').innerHTML = pageShell('采集看板', '扫描成功率 / 耗时 / B站通道状态', `<button class="btn sm ghost" id="dbRefresh">刷新</button>`) +
    `<div class="pg">
      <div class="stat-grid-lg">
        <div class="cell"><b>${rate}%</b><span>扫描成功率（近 ${t.total} 次）</span></div>
        <div class="cell"><b>${t.avgMs ? (t.avgMs / 1000).toFixed(1) + 's' : '--'}</b><span>平均耗时</span></div>
        <div class="cell"><b>${fmtCount(d.stats.works || 0)}</b><span>本地视频</span></div>
        <div class="cell"><b>${fmtCount(d.backup.count || 0)}</b><span>备份份数</span></div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">每次扫描耗时</span><span class="s">绿=成功 灰=中断/失败</span></div>
        <div class="bars" style="padding:12px 18px 16px">
          ${t.items.length ? t.items.map((x) => `<div class="bar-row"><span>${new Date(x.at).toLocaleDateString()}</span>
            <div class="bar-track"><div class="bar-fill" style="width:${Math.round(x.ms / maxMs * 100)}%;background:${x.status === 'ok' ? '' : '#98a2b3'}"></div></div>
            <span>${(x.ms / 1000).toFixed(1)}s · ${x.works} 条</span></div>`).join('') : '<div class="muted">还没有扫描记录</div>'}
        </div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="t">运行状态</span></div>
        <div class="panel-row"><span class="k">B站通道</span><span class="v">${d.dy.busy ? '繁忙（队列 ' + d.dy.pending + '）' : '空闲'} · 参数版本 ${d.dy.version}${d.dy.badStreak ? ' · 连续失败 ' + d.dy.badStreak : ''}</span></div>
        <div class="panel-row"><span class="k">上次备份</span><span class="v">${d.backup.last ? new Date(d.backup.last).toLocaleString() : '尚未备份'}</span></div>
        <div class="panel-row"><span class="k">B站数据同步</span><span class="v">${d.dy.syncedAt ? new Date(d.dy.syncedAt).toLocaleString() : '尚未同步'}</span></div>
      </div>
    </div>`;
  $('#dbRefresh').onclick = () => renderDashboard();
}

/* ---------- 日志查看器 ---------- */
async function renderLogs() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  page.innerHTML = pageShell('运行日志', '主进程异常与深链拦截 · 只显示尾部', `<input id="logQ" class="ipt" placeholder="过滤关键词" style="width:180px">
    <button class="btn sm ghost" id="logRefresh">刷新</button>
    <button class="btn sm ghost" id="logCopy">复制</button>
    <button class="btn sm ghost" id="logClear">清空</button>`) +
    `<div class="pg"><pre class="log-box" id="logBox" style="margin-top:12px"></pre></div>`;
  let raw = [];
  const paint = () => {
    if (!routeAlive(epoch) || !$('#logQ') || !$('#logBox')) return;
    const q = ($('#logQ').value || '').trim().toLowerCase();
    const lines = q ? raw.filter((l) => l.toLowerCase().includes(q)) : raw;
    $('#logBox').textContent = lines.length ? lines.join('\n') : '没有匹配的日志';
  };
  const load = async () => {
    const r = await window.idy.logsTail(400).catch(() => ({ lines: [] }));
    if (!routeAlive(epoch)) return;
    raw = r.lines || [];
    paint();
  };
  await load();
  if (!routeAlive(epoch)) return;
  $('#logRefresh').onclick = load;
  $('#logQ').oninput = paint;
  const filteredLines = () => {
    const q = ($('#logQ') && $('#logQ').value || '').trim().toLowerCase();
    return q ? raw.filter((l) => l.toLowerCase().includes(q)) : raw;
  };
  $('#logCopy').onclick = async () => {
    const lines = filteredLines();
    if (!lines.length) return toast('没有可复制的日志');
    try { await navigator.clipboard.writeText(lines.join('\n')); toast('日志已复制'); } catch { toast('复制失败'); }
  };
  $('#logClear').onclick = async () => {
    if (!confirm('清空全部运行日志？清空后无法恢复。')) return;
    const r = await window.idy.errorsClear().catch(() => null);
    if (!routeAlive(epoch)) return;
    if (!r) return toast('清空失败');
    await load();
    if (!routeAlive(epoch)) return;
    toast('日志已清空');
  };
}

/* ---------- UP主资料修复 ---------- */
async function renderRepair() {
  const epoch = ROUTE_EPOCH;
  const data = await window.idy.repairList().catch(() => ({ authors: [], missingPinned: [] }));
  if (!routeAlive(epoch)) return;
  const authors = data.authors || [];
  const missing = data.missingPinned || [];
  const missingBox = missing.length ? `<div class="panel-bd" style="padding-top:2px;${missing.length > 50 ? 'max-height:420px;overflow:auto' : ''}">${missing.map((m) => `
          <div class="hc-row">
            <span class="k">${esc(m.authorName)}</span>
            <span class="v muted">${esc(m.awemeId)}</span>
            <span class="acts"><button class="btn sm" data-open-video="${esc(m.awemeId)}">打开原片</button>
            <button class="btn sm ghost" data-copy-video="${esc(m.url)}">复制链接</button></span>
          </div>`).join('')}${missing.length > 50 ? `<div class="muted" style="padding:6px 0">共 ${missing.length} 条，可在本列表内滚动查看</div>` : ''}</div>`
      : '<div class="panel-bd muted" style="padding-top:8px">没有缺失的置顶视频</div>';
  $('#page').innerHTML = pageShell('UP主资料修复', '缺 MID / 缺头像 / 置顶未同步，集中处理', '') +
    `<div class="pg">
      <div class="panel"><div class="panel-hd"><span class="t">待修复UP主</span><span class="s">${authors.length} 位</span>
        <div class="acts"><button class="btn sm" id="repairPins">补齐置顶</button></div></div>
        ${authors.length ? `<div class="panel-bd" style="padding-top:2px">${authors.map((a) => `
          <div class="hc-row">
            <span class="k">${esc(a.name)}${a.dyName ? ` <span class="muted">(${esc(a.dyName)})</span>` : ''}</span>
            <span class="v">${a.issues.map((x) => `<span class="tag-pill">${esc(x)}</span>`).join(' ')}</span>
            <span class="acts"><button class="btn sm ghost" data-repair-input="${a.id}" data-name="${esc(a.name)}">填链接</button>
            <button class="btn sm ghost" data-repair-search="${a.id}" data-name="${esc(a.name)}">搜候选</button></span>
          </div>`).join('')}</div>` : '<div class="panel-bd muted" style="padding-top:8px">全部UP主状态正常</div>'}
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">本地缺失的置顶视频</span><span class="s">${missing.length} 条</span>
        <div class="acts"><button class="btn sm ghost" id="repairAvatars">补全部头像</button></div></div>
        ${missingBox}
      </div>
    </div>`;
  // 每个动作都要有明确反馈：之前异常被吞掉，看起来就是「点了没反应」
  const run = async (btn, fn, okText) => {
    if (!btn) return;
    const old = btn.dataset.label || btn.textContent;
    btn.dataset.label = old;
    btn.disabled = true;
    btn.textContent = '处理中…';
    try {
      const r = await fn();
      if (r && r.ok === false) toast(r.error || '操作失败');
      else if (r && r.error) toast(r.error);
      else toast(okText);
      return r;
    } catch (e) {
      toast('操作失败：' + ((e && e.message) || e || '未知错误'));
      return null;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  };

  if ($('#repairPins')) $('#repairPins').onclick = (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = '补齐中…';
    toast('已开始补齐置顶（每位UP主间隔 8 秒，可到设置页看进度）');
    window.idy.dySyncPins().then((r) => {
      if (!btn.isConnected) return;
      if (r && r.ok === false && r.running) { toast('置顶补齐已在进行中，可到设置页看进度'); btn.disabled = false; btn.textContent = '补齐置顶'; return; }
      toast(r && r.ok !== false ? `置顶补齐完成：${r.ok}/${r.total} 位，补了 ${r.tops || 0} 条` : '补齐失败：' + ((r && r.error) || ''));
      renderRepair();
    }).catch((err) => { toast('补齐失败：' + err.message); btn.disabled = false; btn.textContent = '补齐置顶'; });
  };
  if ($('#repairAvatars')) $('#repairAvatars').onclick = (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = '补齐中…';
    toast('正在补齐缺失头像…');
    window.idy.dyFillAvatars().then((r) => {
      if (r && r.ok === false) toast('补齐失败：' + (r.error || ''));
      else toast(r && r.total !== undefined ? `已补 ${r.ok} / ${r.total} 位UP主头像` : '头像补齐完成');
      if (btn.isConnected) renderRepair();
    }).catch((err) => { toast('补齐失败：' + err.message); btn.disabled = false; btn.textContent = '补全部头像'; });
  };

  $$('[data-repair-input]').forEach((b) => b.onclick = async () => {
    let link;
    try { link = await askText('粘贴B站主页链接或 MID', { placeholder: '123456789 或主页链接' }); }
    catch (e) { return toast('打开输入框失败：' + e.message); }
    if (!link) return;
    const sec = (String(link).match(/\d{5,12}/) || [])[0];
    if (!sec) return toast('没有识别到 MID');
    const r = await run(b, () => window.idy.setSecOnly(b.dataset.repairInput, sec),
      '已写入 MID，可继续补头像/置顶');
    if (r && r.ok) renderRepair();
  });
  $$('[data-repair-search]').forEach((b) => b.onclick = async () => {
    toast('正在搜索候选账号…');
    let list = [];
    try { list = await window.idy.authorCandidates(b.dataset.name); }
    catch (e) { return toast('搜索失败：' + e.message); }
    if (!list || !list.length) return toast('没有搜到候选，建议直接粘贴主页链接');
    let i = -1;
    try {
      i = await pickModal(`为「${b.dataset.name}」选择B站账号`, list.map((c) => ({
        title: c.nickname || '(无昵称)',
        sub: `${fmtCount(c.followerCount)} 粉 · ${fmtCount(c.workCount)} 视频 · ${String(c.secUid || '').slice(0, 22)}…`,
        avatar: c.avatar,
      })));
    } catch (e) { return toast('候选弹窗失败：' + e.message); }
    if (!(i >= 0 && i < list.length)) return;
    const r = await run(b, () => window.idy.setSecOnly(b.dataset.repairSearch, list[i].secUid),
      `已绑定：${list[i].nickname || list[i].secUid}`);
    if (r && r.ok) renderRepair();
  });
  $$('[data-open-video]').forEach((b) => b.onclick = (e) => run(e.currentTarget,
    async () => {
      const ok = await window.idy.openVideo(b.dataset.openVideo);
      return ok ? { ok: true } : { ok: false, error: '链接无效' };
    }, '已用浏览器打开原片'));
  // copyText 自己会 toast，别再包一层 run（它没有返回值）
  $$('[data-copy-video]').forEach((b) => b.onclick = () => copyText(b.dataset.copyVideo, '已复制原片链接'));
}

/* ---------- 存储分析 ---------- */
async function renderStorage() {
  const epoch = ROUTE_EPOCH;
  const s = await window.idy.storageStats().catch(() => null);
  if (!routeAlive(epoch)) return;
  if (!s) { $('#page').innerHTML = `<div class="empty"><div class="big">!</div>存储分析失败</div>`; return; }
  $('#page').innerHTML = pageShell('存储分析', '按UP主与类型统计，检测重复文件', '') +
    `<div class="pg">
      <div class="stat-grid-lg">
        <div class="cell"><b>${fmtBytes(s.total.bytes)}</b><span>素材总体积</span></div>
        <div class="cell"><b>${fmtCount(s.total.n)}</b><span>视频数</span></div>
        <div class="cell"><b id="dupGroups">…</b><span>重复组</span></div>
        <div class="cell"><b id="dupBytes">…</b><span>可释放空间</span></div>
      </div>
      <div class="grid-2">
      <div class="panel"><div class="panel-hd"><span class="t">按类型</span></div><div class="bars" style="padding:12px 18px 16px">
        ${(s.byKind || []).filter((k) => k.kind === 'video').map((k) => `<div class="bar-row"><span>视频</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round(k.bytes / Math.max(1, s.total.bytes) * 100)}%"></div></div><span>${fmtBytes(k.bytes)} · ${k.n} 条</span></div>`).join('')}
      </div></div>
      <div class="panel"><div class="panel-hd"><span class="t">占用最多的UP主</span></div><div class="panel-bd" style="padding-top:2px">
        ${(s.byAuthor || []).map((a) => `<div class="hc-row"><span class="k">${esc(a.name)}</span><span class="v">${a.n} 条 · ${fmtBytes(a.bytes)}</span></div>`).join('') || '<div class="muted">暂无</div>'}
      </div></div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">最大文件</span><span class="s">前 10 条</span></div><div class="panel-bd" style="padding-top:2px">
        ${(s.biggest || []).slice(0, 10).map((w) => `<div class="hc-row"><span class="k" style="flex:1;overflow:hidden;text-overflow:ellipsis">${esc(w.title || w.author_name)}</span><span class="v" style="flex:0 0 90px">${fmtBytes(w.size)}</span><span class="acts"><button class="btn sm ghost" data-work="${w.id}">播放</button></span></div>`).join('')}
      </div></div>
      <div class="panel"><div class="panel-hd"><span class="t">精确重复（同文件）</span><span class="s" id="dupState">正在检测…</span><div class="acts"><button class="btn sm ghost hidden" id="dupStopBtn">取消检测</button></div></div>
        <div id="dupBox" class="panel-bd" style="padding-top:2px"><div class="muted">按体积分组 → 头/中/尾抽样 sha1 快筛 → 整文件 sha1 确认，后台进行，可随时取消…</div></div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">深度查重（视频内容指纹）</span><span class="s" id="nearState">…</span><div class="acts"><button class="btn sm" id="nearBtn">开始深度查重</button><button class="btn sm ghost hidden" id="nearStopBtn">取消</button></div></div>
        <div id="nearBox" class="panel-bd" style="padding-top:2px"><div class="muted">每 2 秒抽 1 帧（最多 4 帧）算 dHash 指纹，找出「不同视频 ID、改码率/分辨率/加边角」的同内容视频。指纹缓存在库里，首次要遍历全库（较慢），取消后下次接着算。</div></div>
      </div>
    </div>`;
  $$('[data-reveal]').forEach((b) => b.onclick = () => window.idy.reveal(b.dataset.reveal));

  const box = $('#dupBox');
  const markKeep = (items) => items.map((it, i) => `<div class="panel-row" style="padding:5px 0"><span class="k" style="flex:1;overflow:hidden;text-overflow:ellipsis">${i === 0 ? '<b style="color:var(--gold)">推荐保留</b> · ' : ''}${esc(it.author_name)} · ${esc(it.title || '')}</span><button class="btn sm ghost" data-work="${it.id}">播放</button><button class="btn sm ghost" data-reveal="${esc(it.abs_path)}">定位</button></div>`).join('');
  onLeave(window.idy.onDedup((p) => { if ($('#dupState')) $('#dupState').textContent = `检测中 ${p.percent || 0}% · 已比对 ${p.done}/${p.total}`; }));
  $('#dupStopBtn').classList.remove('hidden');
  $('#dupStopBtn').onclick = () => window.idy.dedupCancel();
  const dups = await window.idy.storageDuplicates().catch(() => []);
  if (!routeAlive(epoch) || !$('#dupBox')) return;   // 用户已经切走页面
  $('#dupStopBtn').classList.add('hidden');
  const dupBytes = dups.reduce((n, g) => n + g.size * (g.items.length - 1), 0);
  $('#dupGroups').textContent = String(dups.length);
  $('#dupBytes').textContent = fmtBytes(dupBytes);
  $('#dupState').textContent = dups.length ? `${dups.length} 组，可释放 ${fmtBytes(dupBytes)}` : '未发现重复';
  box.innerHTML = dups.length
    ? (dups.length > 30 ? `<div class="muted" style="padding:4px 0">仅显示前 30 组（共 ${dups.length} 组）</div>` : '')
      + dups.slice(0, 30).map((g) => `<div style="padding:6px 0"><div class="muted" style="font-size:12px">${fmtBytes(g.size)} · ${g.items.length} 份</div>${markKeep(g.items)}</div>`).join('')
    : '<div class="muted">没有发现整文件完全一致的重复文件</div>';
  $$('[data-reveal]', box).forEach((b) => b.onclick = () => window.idy.reveal(b.dataset.reveal));

  // —— 深度查重（视频指纹）——
  const nearBox = $('#nearBox');
  let nearRun = false;   // 进度事件和 invoke 返回有竞态：任务结束后忽略迟到的进度
  const nearStateTxt = (p) => p.phase === 'fp' ? `算指纹 ${p.percent || 0}% · ${p.done}/${p.total}` : (p.phase === 'near' ? `比对中 ${p.percent || 0}%` : '完成');
  onLeave(window.idy.onNearDup((p) => { if (nearRun && $('#nearState')) $('#nearState').textContent = nearStateTxt(p); }));
  const paintNear = (groups) => {
    if (!$('#nearBox')) return;
    if (!groups.length) { nearBox.innerHTML = '<div class="muted">没有发现内容指纹相近的视频</div>'; return; }
    nearBox.innerHTML = (groups.length > 30 ? `<div class="muted" style="padding:4px 0">仅显示前 30 组（共 ${groups.length} 组）</div>` : '')
      + groups.slice(0, 30).map((g) => `<div style="padding:6px 0"><div class="muted" style="font-size:12px">疑似同内容 · ${g.items.length} 份 · 录像时长≥${Math.max(1, Math.round((g.frames || 1) * 2))}秒</div>${markKeep(g.items)}</div>`).join('');
    $$('[data-reveal]', nearBox).forEach((b) => b.onclick = () => window.idy.reveal(b.dataset.reveal));
  };
  const st = await window.idy.nearDupStats().catch(() => null);
  if (!routeAlive(epoch)) return;
  if (st && $('#nearState')) $('#nearState').textContent = `已有指纹 ${st.cached} / ${st.total} 条视频`;
  $('#nearBtn').onclick = async () => {
    const btn = $('#nearBtn');
    btn.disabled = true; btn.classList.add('hidden');
    $('#nearStopBtn').classList.remove('hidden');
    nearRun = true;
    const r = await window.idy.nearDup().catch((e) => ({ ok: false, error: e.message, groups: [] }));
    nearRun = false;
    if (!routeAlive(epoch) || !$('#nearBox')) return;
    btn.disabled = false; btn.classList.remove('hidden');
    $('#nearStopBtn').classList.add('hidden');
    if (!r || r.ok === false) {
      if (r && r.stopped) { $('#nearState').textContent = '已取消（已算的指纹已保存）'; nearBox.innerHTML = '<div class="muted">已取消。下次点击「开始深度查重」会从已保存的指纹接着算。</div>'; return; }
      $('#nearState').textContent = '失败：' + ((r && r.error) || '未知错误');
      return;
    }
    $('#nearState').textContent = r.groups.length ? `${r.groups.length} 组疑似重复 · 已扫 ${r.scanned} 条` : `未发现疑似重复 · 已扫 ${r.scanned} 条`;
    paintNear(r.groups);
  };
  $('#nearStopBtn').onclick = () => window.idy.nearDupCancel();
}

/* ---------- 数据统计 ---------- */
const SLIM_VIEW_KEY = 'idy-slim-view';
const SLIM_PRESETS = [
  { key: 'phone', label: '手机 6.7″ @ 30cm', screenIn: 6.7, distCm: 30 },
  { key: 'laptop', label: '笔记本 14″ @ 70cm', screenIn: 14, distCm: 70 },
  { key: 'monitor', label: '显示器 27″ @ 110cm（1080P 设计观看距离 3.1H）', screenIn: 27, distCm: 110 },
  { key: 'tv', label: '电视 55″ @ 350cm', screenIn: 55, distCm: 350 }
];
function loadSlimView() {
  try {
    const o = JSON.parse(localStorage.getItem(SLIM_VIEW_KEY) || '{}');
    return { screenIn: Number(o.screenIn) || 27, distCm: Number(o.distCm) || 110 };
  } catch { return { screenIn: 27, distCm: 110 }; }
}
function saveSlimView(v) {
  try { localStorage.setItem(SLIM_VIEW_KEY, JSON.stringify({ screenIn: v.screenIn, distCm: v.distCm })); } catch { }
}
// 降档列表（B站真实码率 + 人眼 60 ppd 判据）
function slimDownHTML(plan, view, prog, busy) {
  const mbps = (kbps) => (Number(kbps || 0) / 1000).toFixed(2) + ' Mbps';
  const vision = plan && plan.vision;
  const pending = plan ? Number(plan.pending) || 0 : 0;
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const preset = SLIM_PRESETS.find((p) => Math.abs(p.screenIn - view.screenIn) < 0.01 && Math.abs(p.distCm - view.distCm) < 0.01);
  const rows = items.slice(0, 15).map((d) => `<div class="hc-row" style="padding:8px 0">
      <span class="k" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(d.title || '')}">${esc(d.title || '无标题')}<span class="muted" style="margin-left:6px;font-size:11px">${esc(d.authorName || '')}</span></span>
      <span class="v" style="flex:0 0 auto;text-align:right;font-size:12px">本地 ${d.width}×${d.height} · ${mbps(d.currentKbps)} · ${fmtBytes(d.size)} → B站「${esc(d.targetLabel)}」真实码率 ${mbps(d.targetKbps)} + 音频 ${mbps(d.audioBandwidth)} ≈ ${fmtBytes(d.targetBytes)} <b style="color:var(--ok,#3ecf8e)">省 ${fmtBytes(d.save)}</b> · ${d.reason === 'bitrate' ? `同分辨率降码率档（目标 ${d.targetPpd} ppd）` : `目标 ${d.targetPpd} ppd ≥ 60 ✓`}</span>
      <button class="btn sm ghost" data-work="${esc(d.id)}">播放</button></div>`).join('');
  const head = plan
    ? `共 ${fmtCount(plan.count)} 条 · 按 B站真实码率可省 ${fmtBytes(plan.totalSave)}`
    : '尚未核算';
  const status = busy
    ? (prog && prog.total ? `正在向 B站查询真实清晰度与码率：${prog.done}/${prog.total}${prog.title ? ' · ' + esc(String(prog.title).slice(0, 30)) : ''}` : '正在向 B站查询真实清晰度与码率…')
    : (plan ? `候选 ${fmtCount(plan.candidateTotal)} 条，已缓存 B站真实流 ${fmtCount(plan.cached)} 条${pending ? `，还有 ${fmtCount(pending)} 条未查询` : ''}${plan.failed ? ` · 失败 ${plan.failed} 条` : ''}${plan.canceled ? ' · 已取消（已查到的已保存，可继续）' : ''}` : '');
  return `<div class="set-group-t">可降档替换（人眼几乎分辨不出）<span class="muted" style="font-weight:400;font-size:11px">${head}</span></div>
    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 0 8px;font-size:12px">
      <span class="muted">观看条件</span>
      <select id="slimPreset" class="sel sm" style="height:26px">
        <option value="">自定义</option>
        ${SLIM_PRESETS.map((p) => `<option value="${p.key}"${preset && preset.key === p.key ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}
      </select>
      <span class="muted">屏幕</span><input id="slimIn" type="number" min="3" max="200" step="0.1" value="${Number(view.screenIn)}" style="width:62px;height:26px"> <span class="muted">英寸</span>
      <span class="muted">距离</span><input id="slimDist" type="number" min="20" max="2000" step="1" value="${Number(view.distCm)}" style="width:66px;height:26px"> <span class="muted">cm</span>
      <button class="btn sm" id="slimProbeBtn"${busy ? ' disabled' : ''}>${busy ? '核算中…' : (pending ? `查询 B站真实码率并核算（${fmtCount(pending)} 条）` : '用 B站真实码率重算')}</button>
      ${busy ? '<button class="btn sm ghost" id="slimCancelBtn">取消</button>' : ''}
      ${plan && plan.cached > 0 && !busy ? '<button class="btn sm ghost" id="slimForceBtn">强制刷新 B站码率</button>' : ''}
    </div>
    ${status ? `<div class="muted" style="font-size:11px;padding:0 0 6px" id="slimStatus">${status}</div>` : ''}
    ${vision ? `<div class="muted" style="font-size:11px;padding:0 0 8px;line-height:1.7">当前观看条件：屏幕高 ${vision.screenHeightCm} cm，垂直视角 ${vision.vFovDeg}° → 像素密度：4K ${vision.ppdAt['2160']} ppd · 2K ${vision.ppdAt['1440']} ppd · 1080P ${vision.ppdAt['1080']} ppd · 720P ${vision.ppdAt['720']} ppd · 人眼极限 ${vision.limitPpd} ppd（20/20 标准视力 = 1 弧分/像素，60 ppd）。${plan.count ? '' : (pending ? '还有候选视频未查询 B站真实档位，点上方按钮核算。' : '当前观看条件下没有满足 60 ppd 的可降档视频（降档会看出变糊，不推荐）。')}</div>` : ''}
    ${rows}
    ${plan && plan.count > 15 ? `<div class="muted" style="font-size:12px;padding:8px 0 4px">仅列出可省空间最多的前 15 条（共 ${fmtCount(plan.count)} 条）</div>` : ''}
    <div class="muted" style="font-size:11px;line-height:1.7;padding:10px 0 4px;border-top:1px dashed var(--line,#2a2f3a);margin-top:6px">
      <b>依据（非估算）</b>：① 码率取 B站 playurl 接口在当前登录态下实际返回的 DASH 流 <code>bandwidth</code>（每档清晰度取 AVC 优先的真实流，音频取实际音轨码率），目标体积 =（目标视频码率 + 音频码率）× 时长 ÷ 8；② 是否「人眼分辨不出」按视觉生理计算：20/20 视力分辨极限为 1 弧分/像素 = 60 像素/度（ppd），ITU-R BT.500 / BT.2022 以相邻像素在眼节点张 1 弧分定义设计观看距离（1080P ≈ 3.1H，4K ≈ 1.5H），Nature Communications 2025 实测 20/20 对应 60 ppd（年轻人群平均约 94 ppd，这里取更保守的 60 ppd）；Barten CSF 对比敏感度峰值在 2–4 cpd、高频约 60 cpd 截止。目标档在所选屏幕与距离下 PPD ≥ 60 即落在视网膜分辨极限之外；PPD 不足 60 的档位一律不推荐（会看出变糊）。同分辨率降码率档仅在当前为 1080P+/1080P60 大会员档且 B站标准 1080P 真实码率低于本地 70% 时列出。仅列出预计可省 ≥20 MB 且 ≥15% 的视频。
    </div>`;
}

async function renderStats(force = false) {
  const epoch = ROUTE_EPOCH;
  const s = await window.idy.storageStats(!!force).catch(() => null);
  if (!s || !routeAlive(epoch)) { if (!s && routeAlive(epoch)) $('#page').innerHTML = `<div class="empty"><div class="big">!</div>数据统计读取失败</div>`; return; }
  const view = loadSlimView();
  let plan = await window.idy.slimPlan({ screenIn: view.screenIn, distCm: view.distCm, probe: false }).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (plan && !plan.ok) plan = null;
  const span = (ms) => {
    ms = Number(ms || 0);
    if (!ms) return '0 分钟';
    const h = ms / 3600000;
    if (h >= 1) return (h >= 100 ? Math.round(h) : h.toFixed(1).replace(/\.0$/, '')) + ' 小时';
    return Math.max(1, Math.round(ms / 60000)) + ' 分钟';
  };
  const barPct = (v, max) => Math.max(2, Math.round((Number(v) || 0) / Math.max(1, Number(max) || 0) * 100));
  const totalBytes = Number(s.total.bytes) || 0;
  const videoN = Number(s.total.n) || 0;
  const totalDur = Number(s.total.durationMs) || 0;
  const app = s.app || { cache: {}, dbBytes: 0, walBytes: 0, total: 0 };
  const appBytes = Number(app.total) || 0;
  const allBytes = totalBytes + appBytes;
  const avgBytes = videoN ? totalBytes / videoN : 0;
  const avgDur = videoN ? totalDur / videoN : 0;
  const disk = s.disk;
  const free = disk ? Number(disk.free) || 0 : 0;
  const cache = app.cache || {};
  const trash = s.trash || { n: 0, bytes: 0 };
  const watch = s.watch || { n: 0, posMs: 0, finished: 0 };
  const authorRow = (a, val, max, valText) => `<div class="bar-row" style="grid-template-columns:140px 1fr 150px">
      <span ${a.id ? `data-author="${esc(a.id)}"` : ''} title="${esc(a.name || '未知UP主')}" style="cursor:${a.id ? 'pointer' : 'default'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.name || '未知UP主')}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${barPct(val, max)}%"></div></div>
      <span style="text-align:right">${valText}</span></div>`;
  const distRow = (label, val, max, valText) => `<div class="bar-row" style="grid-template-columns:100px 1fr 150px">
      <span>${esc(label)}</span><div class="bar-track"><div class="bar-fill" style="width:${barPct(val, max)}%"></div></div>
      <span style="text-align:right">${valText}</span></div>`;
  const topList = (items, valFn) => items.length
    ? items.slice(0, 10).map((w) => `<div class="hc-row" style="padding:7px 0">
        <span class="k" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(w.title || '')}">${esc(w.title || '无标题')}<span class="muted" style="margin-left:6px;font-size:11px">${esc(w.author_name || '')}</span></span>
        <span class="v" style="flex:0 0 auto;text-align:right">${valFn(w)}</span>
        <button class="btn sm ghost" data-work="${esc(w.id)}">播放</button></div>`).join('')
    : '<div class="muted">暂无</div>';

  const maxByBytes = Math.max(1, ...(s.byAuthor || []).map((a) => a.bytes || 0));
  const maxByDur = Math.max(1, ...(s.byDuration || []).map((a) => a.durationMs || 0));
  const maxByCount = Math.max(1, ...(s.byCount || []).map((a) => a.n || 0));
  const resList = (s.byResolution || []);
  const maxRes = Math.max(1, ...resList.map((r) => r.bytes || 0));
  const years = (s.byYear || []).filter((y) => y.year > 0).slice(0, 10);
  const maxYear = Math.max(1, ...years.map((y) => y.bytes || 0));
  const months = s.byMonth || [];
  const maxMonth = Math.max(1, ...months.map((m) => m.bytes || 0));
  const kinds = (s.byKind || []).map((k) => ({ ...k, label: k.kind === 'video' ? '视频' : (k.kind === 'audio' ? '音频' : (k.kind || '其他')) }));
  const maxKind = Math.max(1, ...kinds.map((k) => k.bytes || 0));
  const slim = s.slim || { cache: {}, cacheTotal: 0 };
  const slimCache = slim.cache || {};
  const slimCacheTotal = Number(slim.cacheTotal) || 0;
  const planSave = plan ? Number(plan.totalSave) || 0 : 0;
  const slimTotal = slimCacheTotal + planSave;
  let reclaimTotal = slimTotal;
  let curView = { screenIn: view.screenIn, distCm: view.distCm };
  let curPlan = plan;
  let slimBusy = false, slimProg = null, slimErr = '';
  let dupBytes = 0;

  $('#page').innerHTML = pageShell('数据统计', '存储占用 / 磁盘剩余 / 无损空间 / 作者与内容排行', '<button class="btn sm ghost" id="stRefresh">刷新</button>') +
    `<div class="pg">
      <div class="stat-grid-lg">
        <div class="cell"><b>${fmtBytes(allBytes)}</b><span>软件总占用 · 素材 ${fmtBytes(totalBytes)} + 应用数据 ${fmtBytes(appBytes)}</span></div>
        <div class="cell"><b>${disk ? fmtBytes(free) : '--'}</b><span>${disk ? `素材盘剩余 · 盘总 ${fmtBytes(disk.total)}，已用 ${Math.round(disk.used / Math.max(1, disk.total) * 100)}%；加上无损腾挪可达 ${fmtBytes(free + slimTotal)}` : '素材盘不可读（目录不存在或未连接）'}</span></div>
        <div class="cell"><b id="stSlimTotal">${fmtBytes(slimTotal)}</b><span id="stSlimSub">可无损腾出空间 · 可删缓存 ${fmtBytes(slimCacheTotal)} + B站真实码率降档省 ${fmtBytes(planSave)}（${fmtCount(plan ? plan.count : 0)} 条），观感几乎无差</span></div>
        <div class="cell"><b>${fmtCount(videoN)} 条</b><span>本地视频 · 总时长 ${span(totalDur)}，平均 ${span(avgDur)}/条</span></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="t">存储构成</span><span class="s">素材目录：${esc(disk ? disk.dir : (STATE.sourceRoot || '未设置'))}</span></div>
        <div class="panel-bd" style="padding-top:2px">
          ${disk ? `<div class="bar-row" style="grid-template-columns:110px 1fr 210px"><span>素材盘容量</span><div class="bar-track"><div class="bar-fill" style="width:${barPct(disk.used, disk.total)}%"></div></div><span style="text-align:right">已用 ${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}</span></div>` : ''}
          <div class="hc-row"><span class="k">本地视频素材</span><span class="v">${fmtBytes(totalBytes)} · ${fmtCount(videoN)} 条 · 占软件总占用 ${allBytes ? Math.round(totalBytes / allBytes * 100) : 0}%</span></div>
          <div class="hc-row"><span class="k">缩略图缓存</span><span class="v">${fmtBytes((cache.thumbs || {}).bytes)} · ${fmtCount((cache.thumbs || {}).count || 0)} 个文件</span></div>
          <div class="hc-row"><span class="k">头像缓存</span><span class="v">${fmtBytes((cache.avatars || {}).bytes)} · ${fmtCount((cache.avatars || {}).count || 0)} 个文件</span></div>
          <div class="hc-row"><span class="k">转码缓存</span><span class="v">${fmtBytes((cache.transcode || {}).bytes)} · ${fmtCount((cache.transcode || {}).count || 0)} 个文件</span></div>
          <div class="hc-row"><span class="k">数据库（含 WAL）</span><span class="v">${fmtBytes((app.dbBytes || 0) + (app.walBytes || 0))}</span></div>
          <div class="hc-row"><span class="k">回收站记录</span><span class="v muted">${fmtCount(trash.n || 0)} 条 · ${fmtBytes(trash.bytes || 0)}（只改索引，不占额外空间）</span></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="t">可无损腾出空间</span><span class="s">不影响观感与画质 · 删后不损伤视频内容</span></div>
        <div class="panel-bd" style="padding-top:2px">
          <div class="set-group-t">可直接删除（缓存可重建，视频不受影响）</div>
          <div class="hc-row"><span class="k">缩略图缓存</span><span class="v">${fmtBytes(slimCache.thumbs)} · ${fmtCount((cache.thumbs || {}).count || 0)} 个文件 · 清后列表按需重新抽帧</span></div>
          <div class="hc-row"><span class="k">头像缓存</span><span class="v">${fmtBytes(slimCache.avatars)} · ${fmtCount((cache.avatars || {}).count || 0)} 个文件 · 需要时自动重新下载</span></div>
          <div class="hc-row"><span class="k">转码残留</span><span class="v">${fmtBytes(slimCache.transcode)} · ${fmtCount((cache.transcode || {}).count || 0)} 个文件 · 下载/转码临时文件（有任务进行中时不要清）</span></div>
          <div class="hc-row"><span class="k">数据库 WAL</span><span class="v">${fmtBytes(slimCache.wal)} · 执行数据库维护后自动回收</span></div>
          <div class="hc-row"><span class="k">精确重复文件</span><span class="v" id="slimDupRow">未检测 · 同内容多份副本只留一份，画面完全一致</span><span class="acts"><button class="btn sm ghost" id="slimDupBtn">检测重复</button></span></div>
          <div id="slimDown">${slimDownHTML(plan, view, null, false)}</div>
        </div>
      </div>
      <div class="grid-2">
        <div class="panel"><div class="panel-hd"><span class="t">占用存储最多的UP主</span><span class="s">前 10 位</span></div>
          <div class="bars" style="padding:10px 18px 16px">${(s.byAuthor || []).slice(0, 10).map((a) => authorRow(a, a.bytes, maxByBytes, `${fmtBytes(a.bytes)} · ${fmtCount(a.n)} 条`)).join('') || '<div class="muted">暂无</div>'}</div></div>
        <div class="panel"><div class="panel-hd"><span class="t">视频时长最多的UP主</span><span class="s">前 10 位</span></div>
          <div class="bars" style="padding:10px 18px 16px">${(s.byDuration || []).slice(0, 10).map((a) => authorRow(a, a.durationMs, maxByDur, `${span(a.durationMs)} · ${fmtCount(a.n)} 条`)).join('') || '<div class="muted">暂无</div>'}</div></div>
        <div class="panel"><div class="panel-hd"><span class="t">作品数最多的UP主</span><span class="s">前 10 位</span></div>
          <div class="bars" style="padding:10px 18px 16px">${(s.byCount || []).slice(0, 10).map((a) => authorRow(a, a.n, maxByCount, `${fmtCount(a.n)} 条 · ${fmtBytes(a.bytes)}`)).join('') || '<div class="muted">暂无</div>'}</div></div>
        <div class="panel"><div class="panel-hd"><span class="t">清晰度分布</span><span class="s">按占用空间</span></div>
          <div class="bars" style="padding:10px 18px 16px">${resList.map((r) => distRow(r.bucket, r.bytes, maxRes, `${fmtBytes(r.bytes)} · ${fmtCount(r.n)} 条`)).join('') || '<div class="muted">暂无</div>'}</div></div>
      </div>
      <div class="grid-2">
        <div class="panel"><div class="panel-hd"><span class="t">年份分布</span><span class="s">按发布年份 · 占用空间</span></div>
          <div class="bars" style="padding:10px 18px 16px">${years.map((y) => distRow(y.year + ' 年', y.bytes, maxYear, `${fmtBytes(y.bytes)} · ${fmtCount(y.n)} 条`)).join('') || '<div class="muted">暂无年份数据</div>'}</div></div>
        <div class="panel"><div class="panel-hd"><span class="t">最近入库</span><span class="s">近 12 个月 · 占用空间</span></div>
          <div class="bars" style="padding:10px 18px 16px">${months.map((m) => distRow(m.month, m.bytes, maxMonth, `${fmtBytes(m.bytes)} · ${fmtCount(m.n)} 条`)).join('') || '<div class="muted">暂无入库记录</div>'}</div></div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">类型分布</span></div>
        <div class="bars" style="padding:10px 18px 16px">${kinds.map((k) => distRow(k.label, k.bytes, maxKind, `${fmtBytes(k.bytes)} · ${fmtCount(k.n)} 条 · ${span(k.durationMs)}`)).join('') || '<div class="muted">暂无</div>'}</div></div>
      <div class="grid-2">
        <div class="panel"><div class="panel-hd"><span class="t">时长最长的视频</span><span class="s">前 10 条</span></div>
          <div class="panel-bd" style="padding-top:2px">${topList(s.byDurationWork || [], (w) => `${span(w.durationMs)} · ${fmtBytes(w.size)}`)}</div></div>
        <div class="panel"><div class="panel-hd"><span class="t">体积最大的视频</span><span class="s">前 10 条</span></div>
          <div class="panel-bd" style="padding-top:2px">${topList(s.biggest || [], (w) => `${fmtBytes(w.size)} · ${span(w.durationMs)}`)}</div></div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">观看统计</span></div>
        <div class="panel-bd" style="padding-top:2px">
          <div class="hc-row"><span class="k">已观看时长</span><span class="v">${span(watch.posMs)}</span></div>
          <div class="hc-row"><span class="k">看过视频</span><span class="v">${fmtCount(watch.n)} 条</span></div>
          <div class="hc-row"><span class="k">已看完</span><span class="v">${fmtCount(watch.finished)} 条 · 看完率 ${watch.n ? Math.round((watch.finished / watch.n) * 100) : 0}%</span></div>
        </div>
      </div>
      <div class="muted" style="font-size:11px;margin:4px 0 12px">统计范围：本地素材索引（status=ok）与应用数据目录；磁盘剩余取素材根目录所在分区实时值，缓存类数据 60 秒内复用。</div>
    </div>`;
  $('#stRefresh').onclick = () => renderStats(true);
  // 可无损腾出空间 = 可删缓存 + 重复副本 + B站真实码率降档（人眼 60 ppd 判据）
  const repaintCards = () => {
    reclaimTotal = slimCacheTotal + (curPlan ? Number(curPlan.totalSave) || 0 : 0) + dupBytes;
    const el = $('#stSlimTotal'), sub = $('#stSlimSub');
    if (el) el.textContent = fmtBytes(reclaimTotal);
    if (sub) sub.textContent = `可无损腾出空间 · 可删缓存 ${fmtBytes(slimCacheTotal)} + B站真实码率降档省 ${fmtBytes(curPlan ? Number(curPlan.totalSave) || 0 : 0)}（${fmtCount(curPlan ? curPlan.count : 0)} 条）${dupBytes ? ' + 重复副本 ' + fmtBytes(dupBytes) : ''}，观感几乎无差`;
  };
  const paintSlim = () => {
    const box = $('#slimDown');
    if (!box) return;
    box.innerHTML = slimDownHTML(curPlan, curView, slimProg, slimBusy);
    bindSlim();
    repaintCards();
  };
  const runPlan = async (probe, force) => {
    if (slimBusy) return;
    slimBusy = true; slimProg = null;
    paintSlim();
    const r = await window.idy.slimPlan({ screenIn: curView.screenIn, distCm: curView.distCm, probe: !!probe, force: !!force }).catch(() => null);
    if (!routeAlive(epoch) || !$('#slimDown')) return;
    slimBusy = false;
    if (r && r.ok) curPlan = r;
    else toast((r && r.error) || '核算失败');
    paintSlim();
  };
  function bindSlim() {
    const box = $('#slimDown');
    if (!box) return;
    const presetSel = $('#slimPreset', box), inIn = $('#slimIn', box), inDist = $('#slimDist', box);
    const applyView = () => {
      curView = {
        screenIn: Math.min(200, Math.max(3, Number(inIn && inIn.value) || 27)),
        distCm: Math.min(2000, Math.max(20, Number(inDist && inDist.value) || 110))
      };
      saveSlimView(curView);
      runPlan(false, false);
    };
    if (presetSel) presetSel.onchange = () => {
      const p = SLIM_PRESETS.find((x) => x.key === presetSel.value);
      if (!p) return;
      curView = { screenIn: p.screenIn, distCm: p.distCm };
      saveSlimView(curView);
      runPlan(false, false);
    };
    if (inIn) inIn.onchange = applyView;
    if (inDist) inDist.onchange = applyView;
    const probeBtn = $('#slimProbeBtn', box);
    if (probeBtn) probeBtn.onclick = () => runPlan(true, false);
    const forceBtn = $('#slimForceBtn', box);
    if (forceBtn) forceBtn.onclick = () => runPlan(true, true);
    const cancelBtn = $('#slimCancelBtn', box);
    if (cancelBtn) cancelBtn.onclick = () => window.idy.slimCancel();
  }
  onLeave(window.idy.onSlimProgress((p) => {
    if (!slimBusy || !p) return;
    slimProg = p;
    const st = $('#slimStatus');
    if (st) st.textContent = `正在向 B站查询真实清晰度与码率：${p.done}/${p.total}${p.title ? ' · ' + String(p.title).slice(0, 30) : ''}`;
  }));
  onLeave(window.idy.onDedup((p) => {
    const row = $('#slimDupRow');
    if (row && row.dataset.busy === '1') row.textContent = `检测中 ${p.percent || 0}% · 已比对 ${p.done}/${p.total}`;
  }));
  const dupBtn = $('#slimDupBtn');
  if (dupBtn) dupBtn.onclick = async () => {
    const row = $('#slimDupRow');
    if (!row || dupBtn.disabled) return;
    dupBtn.disabled = true; dupBtn.textContent = '检测中…'; row.dataset.busy = '1'; row.textContent = '正在检测精确重复文件…';
    const dups = await window.idy.storageDuplicates().catch(() => []);
    if (!routeAlive(epoch) || !$('#slimDupRow')) return;
    row.dataset.busy = '';
    dupBtn.disabled = false; dupBtn.textContent = '重新检测';
    dupBytes = (Array.isArray(dups) ? dups : []).reduce((n, g) => n + g.size * (g.items.length - 1), 0);
    row.textContent = dups.length ? `${dups.length} 组重复 · 可删多余副本 ${fmtBytes(dupBytes)}（每组保留一份，画面完全一致）` : '没有发现整文件完全一致的重复文件';
    repaintCards();
  };
  bindSlim();
}

/* ---------- 数据体检 ---------- */
async function renderHealth() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  page.innerHTML = pageShell('数据体检', '索引 / 缓存 / 日志一次看清，可修的直接修', '') +
    `<div class="pg"><div class="panel"><div class="panel-row"><span class="k">检查中</span><span class="v"><span class="spin"></span> 正在统计索引与文件状态…</span></div></div></div>`;
  const h = await window.idy.healthCheck().catch((e) => ({ error: e.message }));
  if (!routeAlive(epoch)) return;
  if (!h || h.error) { page.innerHTML = `<div class="empty"><div class="big">!</div>体检失败：${esc((h && h.error) || '')}</div>`; return; }
  const bad = (n, v) => `<span class="${n ? 'hc-bad' : 'hc-ok'}">${esc(v)}</span>`;
  page.innerHTML = pageShell('数据体检', '索引 / 缓存 / 日志一次看清，可修的直接修', `<button class="btn sm ghost" id="hcAgain">重新体检</button>`) +
    `<div class="pg">
      <div class="stat-grid-lg">
        <div class="cell"><b>${fmtCount(h.total)}</b><span>索引视频</span></div>
        <div class="cell"><b class="${h.missing ? 'hc-bad' : ''}">${h.missing}</b><span>文件缺失</span></div>
        <div class="cell"><b>${fmtBytes(h.dbSize)}</b><span>数据库</span></div>
        <div class="cell"><b>${fmtBytes(h.cacheBytes)}</b><span>缓存占用</span></div>
      </div>
      <div class="panel">
        <div class="panel-hd"><span class="t">数据与索引</span><span class="s">${h.missing || h.noThumb || h.noSec ? '有项目需要处理' : '全部正常'}</span></div>
        <div class="panel-bd" style="padding-top:2px">
          <div class="hc-row"><span class="k">数据库完整性</span><span class="v">${bad(h.integrity !== 'ok', h.integrity)}</span></div>
          <div class="hc-row"><span class="k">最近扫描</span><span class="v">${esc(h.lastScan || '尚未扫描')} · 扫描记录 ${h.scanRuns} 条</span><span class="acts"><button class="btn sm ghost" data-hcfix="prune">清理旧记录</button></span></div>
          <div class="hc-row"><span class="k">WAL</span><span class="v">${fmtBytes(h.walSize)}</span><span class="acts"><button class="btn sm ghost" data-hcfix="maintenance">数据库维护</button></span></div>
          <div class="hc-row"><span class="k">索引文件缺失</span><span class="v">${bad(h.missing, h.missing ? h.missing + ' 条（路径不存在）' : '全部正常')}</span><span class="acts">${h.missing ? '<button class="btn sm ghost" id="hcReconcile">隐藏失效记录</button>' : ''}<button class="btn sm ghost" id="hcRescan">重建索引</button></span></div>
                    <div class="hc-row"><span class="k">视频封面</span><span class="v">${bad(h.noThumb, h.noThumb ? h.noThumb + ' 条没有封面' : '全部有封面')}</span><span class="acts"><button class="btn sm ghost" data-hcfix="thumbs">重新获取封面</button></span></div>
          <div class="hc-row"><span class="k">UP主 MID</span><span class="v">${bad(h.noSec, h.noSec ? h.noSec + ' 位缺失' : '全部齐全')}</span><span class="acts"><button class="btn sm ghost" id="hcRepair">去修复中心</button></span></div>
        </div>
      </div>
      <div class="grid-2">
        <div class="panel">
          <div class="panel-hd"><span class="t">观看记录与回收站</span></div>
          <div class="panel-bd" style="padding-top:2px">
            <div class="hc-row"><span class="k">观看记录</span><span class="v">${h.watched} 条</span><span class="acts"><button class="btn sm ghost" id="hcWipe">清空历史</button></span></div>
            <div class="hc-row"><span class="k">回收站</span><span class="v">${bad(h.trash, h.trash ? h.trash + ' 条待清理（30 天后自动清）' : '空')}</span><span class="acts"><button class="btn sm ghost" id="hcTrash">查看</button></span></div>
            ${h.needsRescan ? `<div class="hc-row"><span class="k">上次扫描中断</span><span class="v">${bad(1, '库可能不完整，建议立即全量重建')}</span><span class="acts"><button class="btn sm" data-hcfix="rescan">重新扫描</button></span></div>` : ''}
          </div>
        </div>
        <div class="panel"><div class="panel-hd"><span class="t">缓存明细</span><span class="s">${fmtBytes(h.cacheBytes)}</span><div class="acts"><button class="btn sm ghost" id="hcCache">缓存管理</button></div></div>
          <div class="panel-bd" style="padding-top:2px">
            ${[['thumbs', '缩略图'], ['avatars', '头像'], ['transcode', '转码产物']].map(([k, label]) => `<div class="hc-row"><span class="k">${label}</span><span class="v">${fmtBytes((h.cache[k] || {}).bytes)} · ${(h.cache[k] || {}).count || 0} 个文件</span><span class="acts"><button class="btn sm ghost" data-cache-clear="${k}">清理</button></span></div>`).join('')}
          </div>
        </div>
      </div>
      <div class="panel"><div class="panel-hd"><span class="t">建议</span><span class="s">${h.tips.length ? h.tips.length + ' 项' : '一切正常'}</span></div>
        <div class="tip-list">${h.tips.length ? h.tips.map((t) => `<div class="tip-item"><span class="probe-dot bad"></span><span>${esc(t)}</span></div>`).join('') : '<div class="muted">没有需要处理的问题</div>'}</div>
      </div>
    </div>`;
  $('#hcAgain').onclick = () => renderHealth();
  $('#hcRescan').onclick = async () => {
    if (!confirm('全量重建索引会重新扫描素材目录，耗时较长，期间可继续使用。继续？')) return;
    toast('已开始重建索引，进度见底部扫描条');
    const r = await window.idy.scan('full').catch((e) => ({ error: e.message }));
    if (!routeAlive(epoch)) return;
    if (r && r.started === false) toast(r.reason || '扫描已在进行中');
    else if (r && r.error) toast('重建失败：' + r.error);
    renderHealth();
  };
  const hcReconcile = $('#hcReconcile');
  if (hcReconcile) hcReconcile.onclick = async () => {
    hcReconcile.disabled = true;
    hcReconcile.textContent = '校对中…';
    const r = await window.idy.reconcileFiles().catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch)) return;
    if (r && r.ok === false) toast(r.error || '文件校对未执行');
    else if (r && r.skipped) toast(r.reason || '扫描进行中，请稍后');
    else toast(`已隐藏 ${r.missing || 0} 条失效记录，恢复 ${r.restored || 0} 条`);
    renderHealth();
  };
  $('#hcRepair').onclick = () => { location.hash = '#/repair'; };
  $('#hcTrash').onclick = () => { location.hash = '#/trash'; };
  $('#hcCache').onclick = () => { settingsSec = 'store'; location.hash = '#/settings'; };
  $('#hcWipe').onclick = async () => { if (!confirm('清空全部观看记录？')) return; await window.idy.historyClear(); if (!routeAlive(epoch)) return; toast('已清空'); renderHealth(); };
  $$('[data-hcfix]').forEach((b) => b.onclick = async () => {
    const fix = b.dataset.hcfix;
    if (fix === 'thumbs') {
      const r = await window.idy.coverRebuild().catch((e) => ({ ok: false, error: e.message }));
      if (!routeAlive(epoch)) return;
      toast(r && r.ok ? '已开始重新获取封面，进度见任务中心' : '启动失败：' + ((r && r.error) || ''));
      return;
    }
    if (fix === 'rescan') {
      if (!confirm('重新全量扫描索引？')) return;
      toast('已开始重建索引');
      const r = await window.idy.scan('full').catch((e) => ({ error: e.message }));
      if (!routeAlive(epoch)) return;
      if (r && r.started === false) toast(r.reason || '扫描已在进行中');
      else if (r && r.error) toast('重建失败：' + r.error);
      renderHealth();
      return;
    }
    if (fix === 'prune' && !confirm('清理旧的扫描记录？只删除过期的扫描历史，不影响视频和UP主。')) return;
        b.disabled = true;
    const r = await window.idy.healthFix(fix).catch((e) => ({ ok: false, error: e.message }));
    if (!routeAlive(epoch)) return;
    toast(r && r.ok ? '已修复' : '修复失败：' + ((r && r.error) || ''));
    renderHealth();
  });
  $$('[data-cache-clear]').forEach((b) => b.onclick = async () => {
    if (!confirm('清理该缓存？（可重新生成，不影响素材文件）')) return;
    const r = await window.idy.cacheClear(b.dataset.cacheClear).catch(() => null);
    if (!routeAlive(epoch)) return;
    if (!r) return toast('清理失败');
    toast('已清理');
    renderHealth();
  });
}

/* ---------- 候选选择弹窗：替代 prompt 选候选 ---------- */
let pickModalActive = null;
function pickModal(title, items) {
  return new Promise((resolve) => {
    const m = $('#pickModal');
    if (!m) return resolve(-1);
    // 已有候选弹窗未关又触发新的：旧 Promise 先按取消收尾，避免永久挂起与事件覆盖
    if (pickModalActive) pickModalActive(-1);
    $('#pickTitle').textContent = title;
    $('#pickList').innerHTML = items.length
      ? items.map((it, i) => `<div class="pick-item" data-pick="${i}">
          ${it.avatar ? `<span class="avatar" style="width:36px;height:36px"><img src="${esc(it.avatar)}" onerror="this.remove()"></span>` : ''}
          <div style="min-width:0;flex:1"><div class="pi-n">${esc(it.title)}</div><div class="pi-s">${esc(it.sub || '')}</div></div>
        </div>`).join('')
      : '<div class="muted">没有可选项</div>';
    m.classList.remove('hidden');
    let settled = false, onKey = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (pickModalActive === done) pickModalActive = null;
      if (onKey) window.removeEventListener('keydown', onKey, true);
      m.classList.add('hidden'); $('#pickList').innerHTML = ''; resolve(v);
    };
    pickModalActive = done;
    onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(-1); }
    };
    window.addEventListener('keydown', onKey, true);
    $$('#pickList [data-pick]').forEach((el) => el.onclick = () => done(Number(el.dataset.pick)));
    $('#pickClose').onclick = () => done(-1);
    m.onclick = (e) => { if (e.target === m) done(-1); };
  });
}

/* ---------- 通用输入弹窗：替代原生 prompt（支持多行、粘贴多链接） ---------- */
let inputModalCancel = null;
function askText(title, opt = {}) {
  return new Promise((resolve) => {
    const m = $('#inputModal');
    if (!m) return resolve(null);
    // 重复呼出先取消旧弹窗，防止旧 Promise 永不 resolve、监听器泄漏
    if (inputModalCancel) inputModalCancel(null);
    $('#inputTitle').textContent = title || '输入';
    const area = $('#inputArea');
    area.value = opt.value || '';
    area.rows = opt.multiline ? 6 : 2;
    area.placeholder = opt.placeholder || '';
    $('#inputHint').textContent = opt.hint || '';
    m.classList.remove('hidden');
    setTimeout(() => { if (!$('#inputModal').classList.contains('hidden')) { area.focus(); area.select(); } }, 30);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (inputModalCancel === cancel) inputModalCancel = null;
      m.classList.add('hidden'); cleanup(); resolve(v);
    };
    const cancel = () => done(null);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && !opt.multiline && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); done(area.value.trim()); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); done(area.value.trim()); }
    };
    const onMask = (e) => { if (e.target === m) done(null); };
    function cleanup() {
      window.removeEventListener('keydown', onKey, true);
      m.removeEventListener('pointerdown', onMask);
      $('#inputOk').onclick = null; $('#inputCancel').onclick = null; $('#inputClose').onclick = null;
    }
    inputModalCancel = cancel;
    window.addEventListener('keydown', onKey, true);
    m.addEventListener('pointerdown', onMask);
    $('#inputOk').onclick = () => done(area.value.trim());
    $('#inputCancel').onclick = () => done(null);
    $('#inputClose').onclick = () => done(null);
  });
}

/* ---------- 评论抽屉 ---------- */
let commentSeq = 0;
let commentEsc = null;
function closeComments() {
  commentSeq++;
  const m = $('#commentModal');
  if (m) m.classList.add('hidden');
  if (commentEsc) { window.removeEventListener('keydown', commentEsc, true); commentEsc = null; }
}
async function showComments(workId) {
  const m = $('#commentModal');
  if (!m) return;
  if (commentEsc) { window.removeEventListener('keydown', commentEsc, true); commentEsc = null; }
  const seq = ++commentSeq;
  $('#cmList').innerHTML = '<div class="muted" style="padding:18px">正在读取评论…</div>';
  $('#cmCount').textContent = '';
  m.classList.remove('hidden');
  $('#cmClose').onclick = closeComments;
  m.onclick = (e) => { if (e.target === m) closeComments(); };
  commentEsc = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeComments(); }
  };
  window.addEventListener('keydown', commentEsc, true);
  const r = await window.idy.comments(workId, { limit: 60 }).catch((e) => ({ error: e.message }));
  // 期间关了弹窗或点了另一条视频的评论：旧请求作废，不能覆盖新内容
  if (seq !== commentSeq || m.classList.contains('hidden')) return;
  if (!r || r.error) {
    $('#cmList').innerHTML = `<div class="empty" style="padding:26px"><div class="big">!</div>${esc((r && r.error) || '读取失败')}</div>`;
    return;
  }
  $('#cmCount').textContent = `${r.total} 条${r.cached ? ' · 本地缓存' : ' · 已缓存'}`;
  $('#cmList').innerHTML = r.items.length ? r.items.map((c) => `<div class="cm-item">
      <div class="cm-u">${esc(c.user || '匿名')}</div>
      <div class="cm-t">${esc(c.text)}</div>
      <div class="cm-m">♥ ${fmtCount(c.likes)} · ${fmtDate(c.at)}</div>
    </div>`).join('') : '<div class="empty" style="padding:26px">还没有缓存到评论，可能视频已关闭评论</div>';
}

