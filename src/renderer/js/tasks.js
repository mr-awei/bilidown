'use strict';

// PagedList 分批列表、任务中心、路由分发 renderRoute
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- 分批渲染列表：滚到底自动加载下一页 ---------- */
class PagedList {
  constructor(pageEl, boxEl, fetcher, render, opt = {}) {
    this.page = pageEl; this.box = boxEl; this.fetcher = fetcher; this.render = render;
    this.offset = 0; this.loading = false; this.done = false; this.failed = false; this.destroyed = false; this.pageSize = opt.pageSize || 60;
    this.onItems = opt.onItems || null;
    this.onScroll = () => this.check();
    pageEl.addEventListener('scroll', this.onScroll, { passive: true });
    this.load();
  }
  destroy() { this.destroyed = true; this.page.removeEventListener('scroll', this.onScroll); }
  check() {
    if (this.loading || this.done || this.failed || !this.box.isConnected) return;
    const bottom = this.box.getBoundingClientRect().bottom - this.page.getBoundingClientRect().bottom;
    if (bottom < 800) this.load();
  }
  retry() {
    if (this.loading) return;
    this.done = false;
    this.failed = false;
    this.box.querySelectorAll('.pl-error').forEach((el) => el.remove());
    if (this.offset === 0) this.box.innerHTML = '';
    this.load();
  }
  async load() {
    if (this.loading || this.done) return;
    this.loading = true;
    this.failed = false;
    const first = this.offset === 0;
    try {
      const r = await this.fetcher(this.offset, this.pageSize);
      if (this.destroyed || !this.box.isConnected) return;   // 已换页，旧结果不能再写 DOM / pageQueue
      const arr = Array.isArray(r) ? r : ((r && r.items) || []);
      this.offset += arr.length;
      if (arr.length < this.pageSize) this.done = true;
      if (first) this.box.innerHTML = '';
      this.box.insertAdjacentHTML('beforeend', this.render(arr));
      if (this.onItems) this.onItems(arr);
      this.check();
    } catch (e) {
      if (this.destroyed || !this.box.isConnected) return;
      this.failed = true;
      const msg = esc(e && e.message ? e.message : '网络或数据库异常');
      const html = `<div class="empty pl-error" style="grid-column:1/-1"><div class="big">!</div>${first ? '加载失败' : '加载下一页失败'}：${msg}<div style="margin-top:10px"><button class="btn sm" data-pl-retry>重试</button></div></div>`;
      if (first) this.box.innerHTML = html;
      else this.box.insertAdjacentHTML('beforeend', html);
      const errs = this.box.querySelectorAll('.pl-error');
      const lastErr = errs[errs.length - 1];
      const btn = lastErr && lastErr.querySelector('[data-pl-retry]');
      if (btn) btn.onclick = () => this.retry();
    } finally { this.loading = false; }
  }
}

/* ---------- 任务中心 ---------- */
const TASK_LABEL = {
  scan: '扫描', dySync: 'B站同步', pins: '置顶补齐',
  thumbs: '缩略图预热', dedup: '重复检测', backup: '备份', backupAuto: '自动备份',
  restore: '恢复备份', health: '体检修复', dyDownload: 'B站下载', dyCatchUp: '追更检查',
  collect: '批量采集',
  archive: '归档整理', migrate: '数据迁移',
};
// 扫描/下载每秒推几十次任务状态，抽屉开着时最多 400ms 重绘一次，避免整页抖
let taskDrawAt = 0;
let taskDrawTimer = 0;
function requestTaskDrawerRender() {
  const drawer = $('#taskDrawer');
  if (!drawer || drawer.classList.contains('hidden')) { updateTaskDot(); return; }
  const now = Date.now();
  if (now - taskDrawAt >= 400) { taskDrawAt = now; renderTaskDrawer(); return; }
  if (taskDrawTimer) return;
  taskDrawTimer = setTimeout(() => {
    taskDrawTimer = 0;
    taskDrawAt = Date.now();
    renderTaskDrawer();
  }, 400 - (now - taskDrawAt));
}
function taskStatusText(t) {
  if (t.status === 'running') return `${t.percent || 0}%`;
  return ({ done: '已完成', error: '失败', cancelled: '已取消' })[t.status] || t.status;
}
function renderTaskDrawer() {
  const list = $('#taskList');
  if (!list) return;
  const items = [...TASKS.values()].sort((a, b) => b.startedAt - a.startedAt);
  const running = items.filter((t) => t.status === 'running').length;
  $('#taskCount').textContent = running ? `${running} 个进行中` : `${items.length} 条记录`;
  $('#taskDot').classList.toggle('hidden', !running);
  list.innerHTML = items.length ? items.map((t) => `<div class="td-item ${t.status}">
    <div class="ti-top"><b>${esc(TASK_LABEL[t.type] || t.type || '任务')}</b><span class="muted">${esc(t.title || '')}</span><span class="ti-state">${taskStatusText(t)}</span></div>
    <div class="td-track"><i class="td-fill" style="width:${t.status === 'done' ? 100 : (t.percent || 0)}%"></i></div>
    ${t.note ? `<div class="ti-note">${esc(t.note)}</div>` : ''}
    ${t.status === 'running' && t.cancelable ? `<button class="td-cancel" data-tcancel="${t.id}">取消</button>` : ''}
  </div>`).join('') : '<div class="muted" style="padding:18px 4px">还没有任务，扫描 / 同步 / 备份时会出现在这里</div>';
  $$('[data-tcancel]', list).forEach((b) => b.onclick = async () => {
    const ok = await window.idy.taskCancel(b.dataset.tcancel).catch(() => false);
    toast(ok ? '已请求取消，处理完当前项即停' : '该任务无法取消');
  });
}
function openTaskDrawer(on) {
  const d = $('#taskDrawer');
  if (!d) return;
  const show = on === undefined ? d.classList.contains('hidden') : !!on;
  d.classList.toggle('hidden', !show);
  if (show) { renderTaskDrawer(); window.idy.tasks().then((list) => { for (const t of list) TASKS.set(t.id, t); renderTaskDrawer(); }).catch(() => { }); }
}
$('#taskBtn').onclick = () => openTaskDrawer();
$('#taskClose').onclick = () => openTaskDrawer(false);
function updateTaskDot() {
  const dot = $('#taskDot');
  if (!dot) return;
  dot.classList.toggle('hidden', ![...TASKS.values()].some((t) => t.status === 'running'));
}
window.idy.onTask((t) => {
  if (!t) return;
  TASKS.set(t.id, { ...(TASKS.get(t.id) || {}), ...t });
  // 抽屉没开时不重绘列表，只亮个小圆点；开着也按 400ms 节流，避免高频扫描把 DOM 反复重建
  requestTaskDrawerRender();
  // 关键：不要再拿任务状态去驱动扫描进度条。
  // 任务收尾时的 taskUpdate(note) 会把状态仍是 running + percent 100 推过来，
  // 之前就会把进度条重新拉出来，扫描结束后永远停在「扫描 100%」，看着像卡死。
  if (t.type === 'scan' && t.status !== 'running') hideScanBar();
});

// 恢复备份 / 清缓存之后：状态与页面全部重来，不然还显示旧数据
window.idy.onLibraryReloaded((p) => {
  refreshState();
  if (playerWork) {
    const reloadId = playerWork.id;
    window.idy.work(reloadId).then((w) => {
      if (w && playerWork && playerWork.id === reloadId) playerWork = w;
    }).catch(() => { });
  }
  // 播放中只刷新后台数据，不重建页面，否则原生画面会闪一下
  // 采集页/单作者采集列表自己有定时刷新；后台 library:reloaded（收藏同步回填、封面补齐、下载落库）时
  // 重建页面会把用户手动取消勾选的作者全部重置回勾选状态，导致下一次「开始采集」误采。
  const routeNow = String(location.hash || '').split('?')[0];
  const selfRefreshing = routeNow === '#/collect' || routeNow.startsWith('#/collect-author/');
  if (!playerWork && !selfRefreshing) renderRoute();
  if (p && p.reason === 'cache') toast('缓存已清理，正在重新加载');
  else if (p && p.reason === 'reconcile' && p.auto) {
    toast(p.missing ? `已自动隐藏 ${p.missing} 条外部删除或移动的视频` : '文件状态已自动恢复');
  } else if (p && p.snapshot) toast('已恢复备份，当前库已存为 ' + p.snapshot);
  else if (p && p.reason === 'coverfill') { /* 进度/结果由封面补齐自身提示 */ }
  else if (p && p.reason !== 'reconcile') toast('数据已重新加载');
});

async function renderRoute() {
  if (typeof noteRouteHash === 'function') noteRouteHash();
  stopHoverPreview();
  runLeaveCleanups();
  // 换页清空多选，避免上一页的多选模式/已选状态带到新页面
  if (typeof clearSelState === 'function') clearSelState();
  else if (typeof SEL !== 'undefined' && (SEL.on || SEL.ids.size)) {
    SEL.ids.clear(); SEL.on = false;
    if (typeof selBar === 'function') selBar();
  }
  if (feed) { feed.destroy(); feed = null; }
  if (paged) { paged.destroy(); paged = null; }
  if (window.__idyDyScroll) { window.__idyDyScroll.page.removeEventListener('scroll', window.__idyDyScroll.fn); window.__idyDyScroll = null; }
  const scrollPage = $('#page');
  if (scrollPage) scrollPage.scrollTop = 0;   // 新页面不能停在上一页的滚动深度
  pageQueue = [];   // 换页必须清空，否则会拿上一页的顺序去连播
  const token = ++renderSeq;
  ROUTE_EPOCH = token;
  const hash = location.hash || '#/home';
  const route = hash.split('?')[0];
  if (route === '#/featured') { location.hash = '#/home'; return; }   // 精选并入本地视频，旧入口/托盘跳转统一回本地视频
  HY = '';
  const si = $('#searchInput');
  if (si) si.placeholder = '搜索你感兴趣的视频';
  const railRoute = route.startsWith('#/author/') ? '#/authors' : route.startsWith('#/collect-author/') ? '#/collect' : route.startsWith('#/dy/') ? '#/me'
    : (route.startsWith('#/col/') || route.startsWith('#/mix/')) ? '#/collections' : route;
  $$('.rail-item').forEach((r) => r.classList.toggle('active', r.dataset.route === railRoute));
  // 左侧导航直达的一级页不需要返回；只有详情/子页才显示
  const TOP_ROUTES = ['#/', '#/bhome', '#/home', '#/hot', '#/fav', '#/collections', '#/history', '#/authors', '#/stats', '#/me', '#/collect', '#/trash', '#/settings'];
  const rb = $('#railBack');
  if (rb) rb.classList.toggle('hidden', TOP_ROUTES.includes(route));
  $$('.top-tab').forEach((r) => r.classList.toggle('active', r.dataset.route === route));

  let fn;
  if (route === '#/bhome') fn = renderOnlineHome;
  else if (route === '#/hot') fn = () => renderHome('hot');
  else if (route === '#/home' || route === '#/') fn = () => renderHome('new');
  else if (route === '#/authors') fn = renderAuthors;
  else if (route === '#/collect') fn = renderCollect;
    else if (route === '#/projects') fn = renderProjects;
  else if (route.startsWith('#/author/')) fn = () => renderAuthor(decodeURIComponent(route.split('/')[2]));
  else if (route.startsWith('#/collect-author/')) fn = () => renderCollectAuthor(decodeURIComponent(route.split('/')[2]));
  else if (route.startsWith('#/mix/')) fn = () => renderMix(decodeURIComponent(route.split('/')[2]));
  else if (route.startsWith('#/search')) {
    const sp = new URLSearchParams(hash.split('?')[1] || '');
    const q = sp.get('q') || '';
    const aid = sp.get('author') || '';
    const aname = sp.get('aname') || '';
    fn = () => renderSearch(q, 'all', aid || null, aname);
  } else if (route === '#/me') fn = renderMe;
  else if (route.startsWith('#/dy/')) fn = () => renderDyList(route.split('/')[2]);
  else if (route === '#/fav') fn = renderFavs;
  else if (route === '#/history') fn = renderHistory;
  else if (route === '#/settings') fn = renderSettings;
  else if (route === '#/collections') fn = renderCollections;
  else if (route.startsWith('#/col/')) fn = () => renderCol(decodeURIComponent(route.split('/')[2]));
  else if (route === '#/source') fn = renderSource;
  else if (route === '#/repair') fn = renderRepair;
  else if (route === '#/storage') fn = renderStorage;
  else if (route === '#/stats') fn = renderStats;
  else if (route === '#/health') fn = renderHealth;
  else if (route === '#/trash') fn = renderTrash;
  else if (route === '#/dashboard') fn = renderDashboard;
  else if (route === '#/logs') fn = renderLogs;
  else fn = () => renderHome('new');
  try {
    await fn();
  } catch (e) {
    if (token !== renderSeq) return;
    $('#page').innerHTML = `<div class="empty"><div class="big">!</div>页面加载失败：${esc(e.message)}</div>`;
  }
}

