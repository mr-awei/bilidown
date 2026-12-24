'use strict';

// 搜索与主题、标题栏拖拽、多选批量操作、右键菜单、播放器按钮绑定、滚轮与倍速
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- events ---------- */
$('#searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { showHistPop(false); return; }
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  if (!q) return;
  const h = searchHistGet().filter((x) => x !== q);
  h.unshift(q);
  searchHistSet(h);
  showHistPop(false);
  doSearch(q);
});
function authorScope() {
  const m = location.hash.match(/#\/author\/([^?]+)/);
  if (!m) return null;
  return { id: decodeURIComponent(m[1]), name: (document.querySelector('.author-name')?.textContent || '').trim() };
}
function searchHistGet() {
  try { const h = JSON.parse(localStorage.getItem('idy-search-hist') || '[]'); return Array.isArray(h) ? h : []; } catch { return []; }
}
function searchHistSet(list) {
  try { localStorage.setItem('idy-search-hist', JSON.stringify(list.slice(0, 10))); } catch { }
  loadSearchHist();
}
// 搜索历史：可单条删除，也能整表清空（不再只能用 datalist 一次性抹掉）
function loadSearchHist() {
  const h = searchHistGet();
  const pop = $('#histPop');
  if (!pop) return;
  pop.innerHTML = `<div class="hp-head">最近搜索<span data-hp-clear>清空全部</span></div>` + (h.length
    ? h.map((q, i) => `<div class="hp-item" data-hp-go="${i}"><span>${esc(q)}</span><span class="x" data-hp-del="${i}" title="删除这条">✕</span></div>`).join('')
    : '<div class="hp-empty">暂无搜索记录</div>');
  $$('[data-hp-go]', pop).forEach((el) => el.onclick = (e) => {
    if (e.target.closest('[data-hp-del]')) return;
    const q = h[Number(el.dataset.hpGo)];
    showHistPop(false);
    $('#searchInput').value = q;
    doSearch(q);
  });
  $$('[data-hp-del]', pop).forEach((x) => x.onclick = (e) => {
    e.stopPropagation();
    const list = searchHistGet();
    list.splice(Number(x.dataset.hpDel), 1);
    searchHistSet(list);
    toast('已删除这条搜索记录');
  });
  const clr = $('[data-hp-clear]', pop);
  if (clr) clr.onclick = () => { searchHistSet([]); toast('已清空搜索历史'); };
}
function showHistPop(on) {
  const pop = $('#histPop');
  if (!pop) return;
  searchHistOpen = !!on && searchHistGet().length > 0;
  if (searchHistOpen) { loadSearchHist(); }
  pop.classList.toggle('hidden', !searchHistOpen);
}
function doSearch(q) {
  const scope = authorScope();
  location.hash = '#/search?q=' + encodeURIComponent(q) + (scope ? '&author=' + encodeURIComponent(scope.id) + '&aname=' + encodeURIComponent(scope.name) : '');
}
loadSearchHist();
$('#searchBox').addEventListener('click', () => $('#searchInput').focus());
$('#searchInput').addEventListener('focus', () => showHistPop(true));
document.addEventListener('pointerdown', (e) => {
  if (!searchHistOpen) return;
  if (e.target.closest('#histPop') || e.target.closest('#searchBox')) return;
  showHistPop(false);
});
$('#themeBtn').onclick = toggleTheme;
if ($('#cardShapeBtn')) $('#cardShapeBtn').onclick = (e) => { e.stopPropagation(); toggleCardShape(); };
// 补齐封面：缺的才补；已全齐时明确弹窗确认是否强制重抓，避免点了像没反应
async function startCoverFill() {
  const st = await window.idy.coverMissing().catch(() => null);
  if (st && st.running) return toast('封面补齐进行中，进度见任务中心');
  let force = false;
  if (st && st.missing === 0) {
    if (!confirm(`当前 ${st.total} 条视频已全部使用 B 站官方封面。\n\n是否重新抓取一遍官方封面并覆盖本地缓存？`)) return;
    force = true;
  }
  const r = await window.idy.coverFill(force).catch((err) => ({ ok: false, error: err.message }));
  if (!r || r.error) return toast('启动失败：' + ((r && r.error) || '未知错误'));
  if (r.running) return toast('封面任务已在运行，进度见任务中心');
  if (r.none) return toast('封面已经齐了，无需补齐');
  toast(`已开始补齐封面（${r.total || 0} 条），进度见任务中心`);
}
if ($('#coverFillTop')) $('#coverFillTop').onclick = (e) => { e.stopPropagation(); startCoverFill(); };
const loginBtnEl = $('#loginBtn');
// 左下角账号按钮：已登录显示B站头像（加载失败退回昵称首字），未登录显示「登录」
function paintLoginBtn(user, loggedIn) {
  const b = $('#loginBtn');
  if (!b) return;
  const nick = String((user && (user.nickname || user.name)) || '').trim();
  b.title = loggedIn ? ((nick || '已登录') + ' · 点击进入我的') : '登录 / 账号';
  b.textContent = '';
  if (loggedIn && user && user.avatar) {
    const img = document.createElement('img');
    img.alt = nick || '头像';
    img.src = user.avatar;
    img.onerror = () => { if (b.isConnected) b.textContent = nick.slice(0, 1) || '我'; };
    b.appendChild(img);
  } else if (loggedIn) {
    b.textContent = nick ? nick.slice(0, 1) : '我';
  } else {
    b.textContent = '登录';
  }
}
loginBtnEl.onclick = async () => {
  const btn = loginBtnEl;
  const st = await window.idy.dyStatus().catch(() => null);
  if (st && st.loggedIn) {
    if (playerWork) closePlayer();
    location.hash = '#/me';
    return;
  }
  btn.disabled = true; btn.textContent = '…'; btn.title = '等待扫码登录…';
  try {
    const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
    paintLoginBtn(r.loggedIn ? r.user : null, !!r.loggedIn);
    if (r.error) toast('登录失败：' + r.error);
    else toast(r.loggedIn ? `登录成功：${(r.user && r.user.nickname) || ''}` : (r.cancelled ? '已取消登录' : '未完成登录'));
  } finally { btn.disabled = false; if (btn.textContent === '…') paintLoginBtn(null, false); }
  if (location.hash === '#/me' || location.hash === '#/settings') renderRoute();
};
$('#winMin').onclick = () => window.idy.winMin();
$('#winMax').onclick = () => window.idy.winMax();
$('#winClose').onclick = () => window.idy.winClose();

const tb = document.querySelector('.titlebar');
// 顶栏空白处用 Electron 原生 -webkit-app-region:drag，避免 JS 拖拽与原生行为打架
const tbInteractive = (t) => t.closest('input,button,a,select,.tb-btn,.search,.top-tab,.logo,.win');
tb.addEventListener('dblclick', (e) => { if (!tbInteractive(e.target)) window.idy.winMax(); });
$$('.rail-item,.top-tab').forEach((r) => r.onclick = (e) => { e.stopPropagation(); if (playerWork) closePlayer(); location.hash = r.dataset.route; });
if ($('#railBack')) $('#railBack').onclick = () => { if (playerWork) closePlayer(); goBack(); };

function toggleTheme() {
  const html = document.documentElement;
  const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
  html.dataset.theme = next;
  localStorage.setItem('idy-theme', next);
  const v = $('#themeVal');
  if (v) v.textContent = next === 'dark' ? '深色' : '浅色';
}

document.addEventListener('click', (e) => {
  const mixDl = e.target.closest('[data-mixdl]');
  if (mixDl) { e.preventDefault(); e.stopPropagation(); if (typeof downloadBiliMix === 'function') downloadBiliMix(mixDl.dataset.mixdl); return; }
  const author = e.target.closest('[data-author]');
  const biliAuthor = e.target.closest('[data-bili-mid]');
  const work = e.target.closest('[data-work]');
  const mix = e.target.closest('[data-mix]');
  if (mix) { e.preventDefault(); location.hash = '#/mix/' + mix.dataset.mix; return; }
  if (author) { e.preventDefault(); location.hash = '#/author/' + (author.dataset.author || author.closest('[data-author]').dataset.author); return; }
  if (biliAuthor) { e.preventDefault(); const mid = biliAuthor.dataset.biliMid; if (mid) window.idy.openExternal('https://space.bilibili.com/' + mid); return; }
  if (work) {
    if (work.dataset.staged === '1') { e.preventDefault(); if (typeof openStagedCard === 'function') openStagedCard(work); return; }
    if (e.shiftKey && lastSelId) { e.preventDefault(); selRangeTo(work.dataset.work); return; }
    if (e.ctrlKey || e.metaKey || SEL.on) { e.preventDefault(); toggleSel(work.dataset.work); return; }
    e.preventDefault(); openWork(work.dataset.work); return;
  }
  if (e.target.id === 'backBtn') closePlayer();
});

/* ---------- 多选批量操作 ---------- */
const SEL = { ids: new Set(), on: false };
function selBar() {
  let bar = $('#selBar');
  if (!SEL.ids.size && !SEL.on) { if (bar) bar.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'selBar';
    bar.className = 'sel-bar';
    document.body.appendChild(bar);
  }
  bar.innerHTML = `<b>已选 ${SEL.ids.size}</b>
    <button data-sa="pin">置顶</button><button data-sa="unpin">取消置顶</button>
    <button data-sa="seen">标记已看过</button><button data-sa="col">加入合集</button>
    <button data-sa="trans">批量转码</button><button data-sa="csv">导出 CSV</button>
    <button data-sa="archive">按UP主归档</button><button data-sa="trash">移入回收站</button>
    <button data-sa="clear">清空</button>`;
  $$('[data-sa]', bar).forEach((b) => b.onclick = () => selAction(b.dataset.sa));
}
let lastSelId = null;
function clearSelState() {
  SEL.ids.clear(); SEL.on = false; lastSelId = null;
  selBar();
  $$('#page .card.sel').forEach((c) => c.classList.remove('sel'));
  const sm = $('#selMode');
  if (sm) sm.textContent = '多选';
}
function paintSel() {
  document.querySelectorAll('#page .card').forEach((c) => c.classList.toggle('sel', SEL.ids.has(c.dataset.work)));
}
function toggleSel(id) {
  SEL.ids.has(id) ? SEL.ids.delete(id) : SEL.ids.add(id);
  SEL.on = true;
  lastSelId = id;
  paintSel();
  selBar();
}
// Shift 连选：从上次点的那条一路选到这条
function selRangeTo(id) {
  const list = ((feed && feed.items && feed.items.length) ? feed.items : pageQueue).map((x) => x.id);
  const a = list.indexOf(lastSelId), b = list.indexOf(id);
  if (a < 0 || b < 0) return toggleSel(id);
  const [s, e] = a < b ? [a, b] : [b, a];
  for (let i = s; i <= e; i++) SEL.ids.add(list[i]);
  SEL.on = true;
  lastSelId = id;
  paintSel();
  selBar();
}
async function selAction(act) {
  const epoch = ROUTE_EPOCH;
  const ids = expandPartIds([...SEL.ids]);
  if (act === 'clear') { SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar(); paintSel(); return; }
  if (!ids.length) return toast('先选视频');
  if (act === 'pin' || act === 'unpin') {
    let ok = 0, fail = 0;
    for (const id of ids) {
      const w = await window.idy.work(id).catch(() => null);
      if (!w) continue;
      const r = await window.idy.pinWork(w.authorId, id, act === 'pin').catch(() => null);
      r && r.ok ? ok++ : fail++;
    }
    if (routeAlive(epoch)) toast(`置顶成功 ${ok}${fail ? ` · 失败 ${fail}（每UP主上限 10）` : ''}`);
    SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar();
    await refreshState();
    if (routeAlive(epoch)) renderRoute();   // 卡片置顶角标立即更新，别让用户以为没生效
  } else if (act === 'seen') {
    for (const id of ids) {
      const w = await window.idy.work(id).catch(() => null);
      const dur = Math.max(1000, Number(w && w.durationMs) || 0);
      await window.idy.saveWatch(id, dur, dur, true).catch(() => { });
    }
    SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar();
    if (routeAlive(epoch)) toast(`已标记 ${ids.length} 条看过，首页会降权`);
  } else if (act === 'col') {
    const name = await askText('新建合集（选中视频都会加入）', { value: '批量合集' });
    if (!name) return;
    try {
      const c = await window.idy.colSave(name, null, 'collection');
      if (!c) return routeAlive(epoch) && toast('创建失败：名称为空');
      for (const id of ids) await window.idy.colAdd(c.id, id).catch(() => { });
      SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar();
      if (routeAlive(epoch)) toast(`已加入合集「${name}」`);
    } catch (e) { if (routeAlive(epoch)) toast('创建失败：' + ((e && e.message) || '未知错误')); }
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
    SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar();
    if (routeAlive(epoch)) renderRoute();
  } else if (act === 'trash') {
    if (!confirm(`把选中的 ${ids.length} 条移入回收站？磁盘文件不会删除，30 天内可恢复。`)) return;
    await window.idy.workTrash(ids).catch(() => null);
    if (routeAlive(epoch)) toast(`已移入回收站 ${ids.length} 条`);
    await refreshState();
    SEL.ids.clear(); SEL.on = false; lastSelId = null; selBar();
    if (routeAlive(epoch)) renderRoute();
  } else if (act === 'csv') {
    const rows = [['id', 'UP主', '日期', '标题', '路径']];
    for (const id of ids) {
      const w = await window.idy.work(id).catch(() => null);
      if (w) rows.push([w.id, w.author, fmtDate(w.createdAt), (w.desc || w.title || '').replace(/\n/g, ' '), w.absPath]);
    }
    const csv = rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
    a.download = `BILIDOWN_选中_${ids.length}条.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    if (routeAlive(epoch)) toast('已导出 CSV');
  }
}

/* 列表页右键菜单 */
let cardCtxSeq = 0;
document.addEventListener('contextmenu', async (e) => {
  const card = e.target.closest('#page .card');
  if (!card) return;
  e.preventDefault();
  const seq = ++cardCtxSeq;
  const epoch = ROUTE_EPOCH;
  const id = card.dataset.work;
  const w = await window.idy.work(id).catch(() => null);
  if (seq !== cardCtxSeq || !card.isConnected || !w) return;
  const authorId = w.authorId || card.dataset.author || '';
  const inAuthor = !!authorId && location.hash.startsWith('#/author/') && decodeURIComponent(location.hash.split('/')[2]) === authorId;
  const a = authorId ? await window.idy.author(authorId).catch(() => null) : null;
  if (seq !== cardCtxSeq || !card.isConnected) return;
  const pinHint = w.userPin ? '点一次取消' : `${(a && a.userPinCount) || 0}/10`;
  const dyUrl = w.dyId ? 'https://www.bilibili.com/' + 'video/' + w.dyId : '';
  showCtx(e.clientX, e.clientY, [
    { label: '打开文件所在位置', run: () => window.idy.reveal(w.absPath) },
    { label: '播放这一条', run: () => openWork(id) },
    { sep: true },
    { label: '复制完整路径', run: () => copyText(w.absPath || '', '已复制路径') },
    { label: '复制视频标题', run: () => copyText(w.desc || w.title || '', '已复制标题') },
    ...(dyUrl ? [
      { label: '复制B站链接', run: () => copyText(dyUrl, '已复制链接') },
      { label: '在浏览器打开B站原片', run: () => window.idy.openExternal(dyUrl) },
    ] : []),
    { sep: true },
    { label: '加入合集 / 标签', run: () => openCollectionPicker(id) },
    ...(authorId ? [{ label: w.userPin ? '取消本地置顶' : '设为本地置顶', hint: pinHint, run: async () => {
      const r = await window.idy.pinWork(authorId, id, !w.userPin).catch((err) => ({ ok: false, msg: err.message }));
      if (!r || !r.ok) return toast((r && r.msg) || '置顶失败');
      toast(r.pinned ? `已置顶（${r.count}/10）` : '已取消置顶');
      if (routeAlive(epoch)) renderRoute();
    } }] : []),
    { label: '标记为已看过', hint: '推荐降权', run: async () => {
      const dur = Math.max(1000, Number(w.durationMs) || 0);
      await window.idy.saveWatch(id, dur, dur, true).catch(() => { });
      if (routeAlive(epoch)) toast('已标记，首页会更少出现');
    } },
    ...(authorId && !inAuthor ? [{ label: '去该UP主主页', run: () => { location.hash = '#/author/' + authorId; } }] : []),
    { sep: true },
    { label: '查看评论', run: () => showComments(id) },
    { label: '移入回收站', hint: '30 天内可恢复', run: async () => {
      if (!confirm('把这条视频移入回收站？\n\n磁盘文件不会删除，30 天内可在回收站恢复。')) return;
      const r = await window.idy.workTrash([id]).catch((err) => ({ error: err.message }));
      if (r && r.error) return toast('删除失败：' + r.error);
      toast('已移入回收站');
      await refreshState();
      if (routeAlive(epoch)) renderRoute();
    } },
    { label: '按UP主归档到年份目录', run: async () => {
      if (!confirm('把这条视频移动到UP主的年份目录并更新索引？')) return;
      const r = await window.idy.archiveWorks([id]).catch((e) => ({ ok: false, error: e.message }));
      toast(r && r.ok && r.moved ? '已归档' : '未归档：' + ((r && r.skipped && r.skipped[0] && r.skipped[0].reason) || (r && r.error) || ''));
    } }
  ]);
});

let ctxEl = null;
let ctxModel = null;
function closeCtx() {
  if (ctxEl) { ctxEl.remove(); ctxEl = null; }
  ctxModel = null;
  // 画面上的右键菜单画在浮层窗口里，这里要同步关掉
  try { if (window.idy && window.idy.mpv) window.idy.mpv.ctxMenu(null); } catch { }
}
function showCtx(x, y, items) {
  closeCtx();
  // 播放器关闭流程异常时可能残留 mpv-ov；此时没有活动播放任务，必须回到普通 DOM 菜单，否则菜单会被送到不可见的 mpv 浮层
  if (document.body.classList.contains('mpv-ov') && !(typeof playerWork !== 'undefined' && playerWork)) {
    document.body.classList.remove('mpv-ov');
    try { if (typeof mpvOverlayMode === 'function') mpvOverlayMode(false); } catch { }
  }
  // 播放器开着时，菜单必须画在浮层窗口（原生画面会盖住主窗口的 DOM）
  if (document.body.classList.contains('mpv-ov') && playerWork) {
    // 坐标要换算成浮层窗口的基准（浮层窗口 = 画面区矩形）
    const st = (typeof mpvOvBox !== 'undefined' && mpvOvBox) ? mpvOvBox
      : ((typeof mpvStageRect === 'function') ? mpvStageRect() : null);
    const sx = st ? Math.round(x - st.x) : Math.round(x);
    const sy = st ? Math.round(y - st.y) : Math.round(y);
    ctxModel = items;
    window.idy.mpv.ctxMenu({
      x: sx, y: sy,
      items: items.map((it, i) => ({ i, label: esc(it.label), hint: it.hint ? esc(it.hint) : '', sep: !!it.sep })),
    });
    return;
  }
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.innerHTML = items.map((it, i) => it.sep ? '<div class="ctx-sep"></div>' : `<button class="ctx-item" data-i="${i}">${esc(it.label)}${it.hint ? `<span class="ctx-hint">${esc(it.hint)}</span>` : ''}</button>`).join('');
  document.body.appendChild(el);
  el.style.left = Math.min(x, window.innerWidth - el.offsetWidth - 8) + 'px';
  el.style.top = Math.min(y, window.innerHeight - el.offsetHeight - 8) + 'px';
  el.querySelectorAll('.ctx-item').forEach((b) => { b.onclick = () => { const it = items[Number(b.dataset.i)]; closeCtx(); if (it.run) it.run(); }; });
  ctxEl = el;
}
document.addEventListener('pointerdown', (e) => {
  // mpv 接管时菜单画在浮层窗口里（ctxEl 为空），这里也要能关掉它
  if ((ctxEl || ctxModel) && !(e.target && e.target.closest && e.target.closest('.ctx-menu'))) closeCtx();
}, true);
window.addEventListener('blur', closeCtx);
window.addEventListener('resize', closeCtx);

$('#player').addEventListener('contextmenu', (e) => {
  if (!playerWork) return;
  e.preventDefault();
  const w = playerWork;
  const dyUrl = w.dyId ? 'https://www.bilibili.com/' + 'video/' + w.dyId : '';
  showCtx(e.clientX, e.clientY, [
    ...(w.remote ? [] : [
      { label: '打开文件所在位置', run: () => window.idy.reveal(w.absPath) },
      { label: '复制完整路径', run: () => copyText(w.absPath || '', '已复制路径') },
      { sep: true },
    ]),
    { label: '复制视频标题', run: () => copyText(w.desc || w.title || '', '已复制标题') },
    ...(dyUrl ? [
      { label: '复制B站链接', run: () => copyText(dyUrl, '已复制链接') },
      { label: '用浏览器打开B站原视频', run: () => window.idy.openExternal(dyUrl) },
    ] : []),
    { sep: true },
    ...(w.remote ? [] : [{
      label: '重新抓取B站数据', run: async () => {
        toast('抓取中…');
        const res = await window.idy.dyRefreshWork(w.id).catch(() => null);
        if (res && res.ok && res.work) {
          if (!playerWork || playerWork.id !== w.id) return;   // 抓取期间已切条，旧结果不能覆盖新条
          const r = res.work;
          playerWork = { ...playerWork, ...r };
          if (typeof renderPlayerInfo === 'function') renderPlayerInfo(playerWork);
          else if ($('#vpTitle')) $('#vpTitle').textContent = r.title || r.desc || '';
          toast('已更新：' + fmtCount(r.likes || 0) + ' 赞');
        } else {
          toast('刷新失败：' + ((res && res.reason) || '该视频无B站数据（私密或已删）'));
        }
      }
    }]),
    ...(!w.remote ? [{ label: '切到小窗播放', run: () => $('#miniBtn').click() }] : []),
    ...(w.authorId ? [{ label: '去UP主主页', run: () => { closePlayer(); location.hash = '#/author/' + w.authorId; } }] : [])
  ]);
});

$('#backBtn').onclick = closePlayer;
/* 滚轮：作品页播放区上滚动应滚动页面，不再切上/下一条；全屏时按 B 站逻辑调音量。
   画面上覆盖的是 mpv 独立浮层窗口，它的滚轮以非可信 WheelEvent 转回来，需要手动滚动主页面。 */
$('#player').addEventListener('wheel', (e) => {
  if (!playerWork) return;
  if (document.fullscreenElement) {
    e.preventDefault();
    const v = $('#vol');
    if (v) {
      const cur = Math.round(Number(v.value) * 100) || 0;
      const next = Math.min(100, Math.max(0, cur + (e.deltaY < 0 ? 5 : -5)));
      v.value = String(next / 100);
      v.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return;
  }
  // 普通滚动交给 core.js 的全局平滑滚轮处理（包括 mpv 浮层转回来的非可信 wheel）
}, { passive: false });
setVolume(savedVolume());
// 兜底：万一 click 被别的层吞掉，按下就退出
$('#backBtn').addEventListener('pointerdown', (e) => { e.stopPropagation(); closePlayer(); });
$('#playBtn').onclick = () => { const v = $('#vid'); v.paused ? v.play() : v.pause(); };
$('#vid').onclick = () => { const v = $('#vid'); v.paused ? v.play() : v.pause(); };
$('#vid').onplay = () => { $('#playBtn').textContent = '❚❚'; };
$('#vid').onpause = () => { $('#playBtn').textContent = '▶'; };
function vpUpdateProgress(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const cur = $('#vpProgCur');
  if (cur) cur.style.width = p + '%';
  const rect = $('#vpPeakRect');
  if (rect) { rect.setAttribute('width', String(p)); rect.setAttribute('height', '20'); }
}
let seekInputAt = 0;
$('#vid').ontimeupdate = () => {
  const v = $('#vid');
  if (!Number.isFinite(v.duration)) return;
  // 用户正在拖动进度条时，别让 timeupdate 把滑块拽回去
  if (Date.now() - seekInputAt < 600) return;
  const val = Math.round(v.currentTime / v.duration * 1000);
  $('#seek').value = String(val);
  vpUpdateProgress(val / 10);
  $('#curTime').textContent = fmtTime(v.currentTime);
  $('#durTime').textContent = fmtTime(v.duration);
  saveProgress();
};
function vpClampLeft(ratio, width) {
  if (!(width > 0)) return 0;
  if (width <= 160) return width / 2;
  return Math.max(80, Math.min(width - 80, ratio * width));
}
const vpPrev = { show: false, left: '0px', time: '00:00', bg: '', pos: '', size: '', loading: false };
let vpPrevWorkKey = '', vpPrevThumbKey = '', vpThumbDirty = false, vpDomThumbSync = false;
let vpShotKey = '', vpShot = null, vpShotLoading = '';
let vpFrameSeq = 0, vpFrameTimer = 0;
const vpFrameCache = new Map();
let vpHoverSec = 0;

function vpActiveKey() {
  const w = playerWork;
  if (!w) return '';
  return (w.online || w.remote)
    ? 'o:' + (w.bvid || w.dyId || w.id || '') + ':' + (w.cid || 0)
    : 'l:' + (w.id || '');
}
function vpWorkDuration() {
  let d = Number($('#vid') && $('#vid').duration);
  if (!Number.isFinite(d) || d <= 0) {
    const w = playerWork;
    d = Number(w && (w.durationMs || w.duration)) || 0;
    if (d > 10000) d = d / 1000;
  }
  return d > 0 ? d : 0;
}
function vpApplyDom() {
  const box = $('#vpProgPreview'), th = $('#vpProgThumb'), tm = $('#vpProgTime');
  if (box) {
    box.classList.toggle('hidden', !vpPrev.show);
    box.style.left = vpPrev.left;
  }
  if (th) {
    if (!vpDomThumbSync) {
      th.style.backgroundImage = vpPrev.bg || '';
      th.style.backgroundPosition = vpPrev.pos || '';
      th.style.backgroundSize = vpPrev.size || '';
      vpDomThumbSync = true;
    }
    th.style.display = vpPrev.bg ? '' : 'none';
  }
  if (tm) tm.textContent = vpPrev.time;
}
// mpv 浮层模式下由浮层窗口的 #vpProgPreview 显示，走单独轻量通道
function vpPreviewPush(force) {
  if (typeof mpvOverlayOn === 'undefined' || !mpvOverlayOn) { vpThumbDirty = false; return; }
  const api = window.idy && window.idy.mpv;
  if (!api || !api.preview) return;
  const p = { show: !!vpPrev.show, left: vpPrev.left, time: vpPrev.time, loading: !!vpPrev.loading && !vpPrev.bg };
  if (force || vpThumbDirty) {
    p.bg = vpPrev.bg || '';
    p.pos = vpPrev.pos || '';
    p.size = vpPrev.size || '';
    p.loading = !!vpPrev.loading && !vpPrev.bg;
    vpThumbDirty = false;
  }
  try { api.preview(p); } catch { }
}
function vpSetThumb(bg, pos, size, sig) {
  const key = sig || ((bg || '') + '|' + (pos || ''));
  if (key === vpPrevThumbKey) return;
  vpPrevThumbKey = key;
  vpPrev.bg = bg || '';
  vpPrev.pos = pos || '';
  vpPrev.size = size || '';
  vpPrev.loading = false;
  vpThumbDirty = true;
  vpDomThumbSync = false;
  vpApplyDom();
  vpPreviewPush(true);
}
function vpSetLoading(on) {
  const v = !!on;
  if (vpPrev.loading === v) return;
  vpPrev.loading = v;
  vpThumbDirty = true;
  vpDomThumbSync = false;
  vpApplyDom();
  vpPreviewPush(true);
}
function vpBeginLoading() {
  if (vpPrev.loading && !vpPrev.bg) return;
  vpPrevThumbKey = '';
  vpPrev.bg = ''; vpPrev.pos = ''; vpPrev.size = '';
  vpPrev.loading = true;
  vpThumbDirty = true;
  vpDomThumbSync = false;
  vpApplyDom();
  vpPreviewPush(true);
}
function vpEnsureWork() {
  const k = vpActiveKey();
  if (k === vpPrevWorkKey) return;
  vpPrevWorkKey = k;
  vpShotKey = ''; vpShot = null; vpShotLoading = '';
  vpFrameSeq++; clearTimeout(vpFrameTimer);
  vpPrev.bg = ''; vpPrev.pos = ''; vpPrev.size = '';
  vpPrev.loading = false;
  vpPrevThumbKey = ''; vpThumbDirty = true; vpDomThumbSync = false;
}
function vpApplyStoryboard(sec) {
  if (!vpShot || !vpShot.ok) return;
  const arr = vpShot.index || [];
  let fi = 0;
  for (let k = 1; k < arr.length; k++) {
    if (arr[k] <= sec) fi = k - 1; else break;
  }
  const xlen = vpShot.xlen || 10, ylen = vpShot.ylen || 10;
  const per = xlen * ylen;
  const imgIdx = Math.floor(fi / per);
  const tile = fi % per;
  const col = tile % xlen, row = Math.floor(tile / xlen);
  const url = (vpShot.images || [])[imgIdx] || (vpShot.images || []).find(Boolean);
  if (!url) return;
  vpSetThumb(`url("${url}")`, `-${col * 160}px -${row * 90}px`, `${xlen * 160}px ${ylen * 90}px`, `sb:${imgIdx}:${fi}`);
}
async function vpLoadStoryboard() {
  const w = playerWork;
  if (!w || !window.idy || !window.idy.onlineVideoshot) { vpSetLoading(false); return; }
  const key = vpActiveKey();
  if (vpShotKey === key || vpShotLoading === key) return;
  vpShotLoading = key;
  try {
    const r = await window.idy.onlineVideoshot(w.bvid || w.dyId || w.id, w.cid || 0);
    if (vpActiveKey() !== key) return;
    vpShotKey = key;
    vpShot = r && r.ok ? r : null;
    if (vpShot) { if (vpPrev.show) vpApplyStoryboard(vpHoverSec); }
    else vpSetLoading(false);
  } catch {
    if (vpActiveKey() === key) { vpShotKey = key; vpShot = null; vpSetLoading(false); }
  } finally {
    if (vpShotLoading === key) vpShotLoading = '';
  }
}
function vpRequestThumb(sec) {
  const w = playerWork;
  if (!w) return;
  if (w.online || w.remote) {
    if (vpShotKey === vpPrevWorkKey) { if (vpShot) vpApplyStoryboard(sec); }
    else { vpBeginLoading(); vpLoadStoryboard(); }
    return;
  }
  if (!w.id || !window.idy || !window.idy.framePreview) return;
  const bucket = Math.floor(sec * 2) / 2;
  const key = w.id + '@' + bucket;
  const hit = vpFrameCache.get(key);
  if (hit) {
    clearTimeout(vpFrameTimer);
    vpFrameSeq++;
    vpSetThumb(`url("${hit}")`, 'center', 'cover', 'fr:' + key);
    return;
  }
  const workKey = vpActiveKey();
  vpBeginLoading();
  vpFrameSeq++;
  const seq = vpFrameSeq;
  clearTimeout(vpFrameTimer);
  vpFrameTimer = setTimeout(async () => {
    if (seq !== vpFrameSeq || !vpPrev.show) return;
    try {
      const r = await window.idy.framePreview(w.id, Math.round(bucket * 1000));
      if (seq !== vpFrameSeq || !vpPrev.show || vpActiveKey() !== workKey) return;
      if (!r || !r.dataUrl) { vpSetLoading(false); return; }
      if (vpFrameCache.size >= 80) vpFrameCache.delete(vpFrameCache.keys().next().value);
      vpFrameCache.set(key, r.dataUrl);
      vpSetThumb(`url("${r.dataUrl}")`, 'center', 'cover', 'fr:' + key);
    } catch {
      if (seq === vpFrameSeq && vpActiveKey() === workKey) vpSetLoading(false);
    }
  }, 80);
}
function vpHoverRatio(ratio) {
  const w = playerWork;
  const p = $('#player');
  if (!w || (typeof ratio === 'number' && ratio < 0) || (p && p.classList.contains('hidden'))) {
    vpHoverHide();
    return;
  }
  const dur = vpWorkDuration();
  if (!(dur > 0)) { vpHoverHide(); return; }
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  vpEnsureWork();
  const prog = document.querySelector('.vp-progress');
  const width = prog && prog.getBoundingClientRect ? prog.getBoundingClientRect().width : 0;
  vpHoverSec = Math.max(0, Math.min(r * dur, dur - 0.05));
  vpPrev.show = true;
  vpPrev.left = vpClampLeft(r, width) + 'px';
  vpPrev.time = fmtTime(vpHoverSec);
  vpApplyDom();
  vpPreviewPush(false);
  vpRequestThumb(vpHoverSec);
}
function vpHoverHide(clear) {
  const was = vpPrev.show || !!clear;
  vpPrev.show = false;
  vpPrev.loading = false;
  clearTimeout(vpFrameTimer);
  vpFrameSeq++;
  if (clear) {
    vpPrevWorkKey = '';
    vpShotKey = ''; vpShot = null; vpShotLoading = '';
    vpPrev.bg = ''; vpPrev.pos = ''; vpPrev.size = '';
    vpPrevThumbKey = ''; vpThumbDirty = true; vpDomThumbSync = false;
  }
  if (!was) return;
  vpApplyDom();
  vpPreviewPush(true);
}
window.vpHoverRatio = vpHoverRatio;
window.vpHoverHide = vpHoverHide;
window.vpPreviewPush = vpPreviewPush;
const vpProgEl = document.querySelector('.vp-progress');
if (vpProgEl) {
  vpProgEl.addEventListener('mousemove', (e) => {
    if (typeof mpvOverlayOn !== 'undefined' && mpvOverlayOn) return;
    const r = vpProgEl.getBoundingClientRect();
    if (!r.width) return;
    vpHoverRatio(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  });
  vpProgEl.addEventListener('mouseleave', () => {
    if (typeof mpvOverlayOn !== 'undefined' && mpvOverlayOn) return;
    vpHoverHide();
  });
}
$('#vid').onended = () => { saveProgress(true); };
$('#seek').oninput = () => {
  const v = $('#vid');
  if (typeof vpHoverHide === 'function') vpHoverHide();
  seekInputAt = Date.now();
  const val = Number($('#seek').value) || 0;
  vpUpdateProgress(val / 10);
  if (Number.isFinite(v.duration)) {
    const t = val / 1000 * v.duration;
    v.currentTime = t;
    $('#curTime').textContent = fmtTime(t);
  }
};
$('#muteBtn').onclick = () => {
  const v = $('#vid');
  v.muted = !v.muted;
  try { localStorage.setItem('idy-muted', v.muted ? '1' : '0'); } catch { }
  $('#muteBtn').textContent = v.muted ? '🔇' : '🔊';
};
$('#vol').oninput = () => setVolume($('#vol').value);
function setPlaybackRate(rate) {
  const v = Math.min(4, Math.max(0.1, Math.round(Number(rate || 1) * 10) / 10));
  $('#vid').playbackRate = v;
  $('#speedBtn').textContent = v === 1 ? '倍速' : (Number(v.toFixed(2)) + 'x');
  toast('倍速 ' + v.toFixed(1) + 'x');
  return v;
}
function nudgeSpeed(delta) {
  const cur = Math.round((Number($('#vid').playbackRate) || 1) * 10) / 10;
  return setPlaybackRate(cur + delta);
}
function cycleSpeed() {
  const rates = [1, 1.25, 1.5, 2, 3, 0.75, 0.5];
  const cur = $('#vid').playbackRate || 1;
  const next = rates[(rates.indexOf(cur) + 1) % rates.length] || 1;
  setPlaybackRate(next);
}
$('#speedBtn').onclick = () => {
  const rates = [2, 1.5, 1.25, 1, 0.75, 0.5, 3, 2.5];
  const cur = Number($('#vid').playbackRate) || 1;
  openVpStreamMenu('倍速', 'speedBtn', rates.map((r) => ({
    title: r.toFixed(1) + 'x', sub: '', cur: Math.abs(r - cur) < 0.01,
  })), (i) => { if (rates[i]) setPlaybackRate(rates[i]); });
};
async function openTrackPicker(kind) {
  if (typeof mpvOn === 'undefined' || !mpvOn) return toast('仅 mpv 播放内核支持切换轨道');
  const tracks = await window.idy.mpv.tracks().catch(() => []);
  const list = (tracks || []).filter((t) => t.type === kind);
  const items = [{ title: '关闭', sub: '' }].concat(list.map((t) => ({
    title: (t.title || t.lang || ('#' + t.id)) + (t.selected ? '（当前）' : ''),
    sub: [t.lang, t.codec, t.external ? '外置' : ''].filter(Boolean).join(' · '),
  })));
  const i = await pickModal(kind === 'sub' ? '选择字幕 / 弹幕轨' : '选择音轨', items);
  if (i < 0) return;
  const r = await window.idy.mpv.setTrack(kind, i === 0 ? 'no' : list[i - 1].id).catch((e) => ({ ok: false, error: e.message }));
  toast(r && r.ok ? (i === 0 ? '已关闭' : '已切换轨道') : ('切换失败：' + ((r && r.error) || '未知错误')));
}
if ($('#subBtn')) $('#subBtn').onclick = () => {
  if (playerWork && playerWork.online) pickOnlineSubtitle();
  else openTrackPicker('sub');
};
if ($('#audioBtn')) $('#audioBtn').onclick = () => openTrackPicker('audio');
$('#fullBtn').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); };
$('#favBtn').onclick = () => toggleBiliFav(playerWork);
$('#likeBtn').onclick = () => toggleBiliLike(playerWork);
$('#shareBtn').onclick = () => {
  if (!playerWork) return;
  const p = playerWork.absPath || playerWork.relPath || '';
  if (playerWork.dyId) { copyText('https://www.bilibili.com/video/' + playerWork.dyId, '已复制B站视频链接'); return; }
  if (!p) return toast('这条没有本地文件路径');
  copyText(p, '已复制本地文件路径');
};
$('#miniBtn').onclick = async () => {
  if (!playerWork) return;
  if (playerWork.remote) return toast('这条视频不支持小窗播放');
  const id = playerWork.id;
  const r = await window.idy.miniOpen(id).catch((e) => ({ error: e.message }));
  if (!r || r.error) return toast('小窗打开失败：' + ((r && r.error) || ''));
  closePlayer();
  toast('已切换到小窗播放');
};
window.idy.onMiniExpand((id) => { window.idy.work(id).then((w) => w && openPlayer(w)); });

/* 快捷键：可自定义，绑定存 localStorage，冲突会提示 */
