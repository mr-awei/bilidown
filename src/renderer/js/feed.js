'use strict';

/* ---------- 列表筛选（分辨率 / 时长 / 年份），跨页面记住 ---------- */
const LIST_FILTER_KEY = 'idy-list-filters';
function readListFilters() {
  try {
    const o = JSON.parse(localStorage.getItem(LIST_FILTER_KEY) || '{}') || {};
    return { res: o.res || null, dur: o.dur || null, year: o.year || null };
  } catch { return { res: null, dur: null, year: null }; }
}
function saveListFilters(el) {
  const root = el && el.closest ? el.closest('.filter-bar') : $('#listFilters');
  if (!root) return;
  const val = (name) => root.querySelector(`select[data-filter="${name}"]`)?.value || '';
  try {
    localStorage.setItem(LIST_FILTER_KEY, JSON.stringify({ res: val('res') || null, dur: val('dur') || null, year: val('year') || null }));
  } catch { }
}
function listFilterBarHTML(id = 'listFilters') {
  const f = readListFilters();
  const yNow = new Date().getFullYear();
  let years = '';
  for (let y = Math.max(yNow, 2026); y >= 2012; y--) years += `<option value="${y}"${Number(f.year) === y ? ' selected' : ''}>${y} 年</option>`;
  const opt = (v, label, cur) => `<option value="${v}"${(cur || '') === v ? ' selected' : ''}>${label}</option>`;
  return `<div class="filter-bar" id="${id}">
    <span class="fb-label">筛选</span>
    <select data-filter="res" title="按分辨率筛选">${opt('', '分辨率：全部', f.res)}${opt('4k', '4K 及以上', f.res)}${opt('2k', '2K', f.res)}${opt('1080', '1080P', f.res)}${opt('720', '720P', f.res)}${opt('sd', '低于 720P', f.res)}</select>
    <select data-filter="dur" title="按视频时长筛选">${opt('', '时长：全部', f.dur)}${opt('lt1', '1 分钟以内', f.dur)}${opt('1to5', '1 - 5 分钟', f.dur)}${opt('5to15', '5 - 15 分钟', f.dur)}${opt('15to30', '15 - 30 分钟', f.dur)}${opt('30to60', '30 - 60 分钟', f.dur)}${opt('gt60', '60 分钟以上', f.dur)}</select>
    <select data-filter="year" title="按发布年份筛选">${opt('', '年份：全部', f.year)}${years}</select>
    <button class="btn sm ghost" data-filter-reset="1" title="清空筛选">重置</button>
  </div>`;
}
function bindListFilterBar(root, onChange) {
  if (!root) return;
  $$('select[data-filter]', root).forEach((s) => { s.onchange = () => { saveListFilters(s); onChange(); }; });
  const rst = $('[data-filter-reset]', root);
  if (rst) rst.onclick = () => {
    $$('select[data-filter]', root).forEach((s) => { s.value = ''; });
    saveListFilters(root);
    onChange();
  };
}

// VirtualFeed 虚拟信息流：首页 / 精选 / 收藏页
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
// 同一 #page 只允许一个活跃实例：作者页等内部刷新会直接重绘而不经过 renderRoute，
// 旧实例若不解绑 scroll 监听，滚动时会把旧卡片重新 append 回新 #vgrid，与新卡片同坐标叠字。
const ACTIVE_FEEDS = new Set();
class VirtualFeed {
  constructor(pageEl, opt) {
    this.page = pageEl;
    this.opt = opt;
    this.items = [];
    this.feedId = null;
    this.loading = false;
    this.done = false;
    this.error = null;
    this.destroyed = false;
    this.fetcher = typeof opt.fetcher === 'function' ? opt.fetcher : null;
    this.cols = 4;
    this.rowH = 380;
    this.startRow = -1;
    this.rendered = new Map();   // workId → 已渲染卡片节点，滚动时只增删进出缓冲区的行，不再整片重建
    this.cellW = 0;
    this.gap = 16;
    this.renderedTotal = -1;
    this.renderedCols = -1;
    this.onScroll = () => {
      if (this.scrollRaf || this.destroyed) return;
      this.scrollRaf = requestAnimationFrame(() => { this.scrollRaf = 0; this.scroll(); });
    };
    // 接管同一 #page 前先彻底销毁旧实例（解绑滚动监听 + 移除旧卡片），
    // 只清 #vgrid 不够：旧实例仍在滚动时把 rendered 里的旧节点 append 回来
    for (const old of ACTIVE_FEEDS) {
      if (old.page === pageEl) old.destroy();
    }
    ACTIVE_FEEDS.add(this);
    const oldGrid = pageEl.querySelector('#vgrid');
    if (oldGrid) oldGrid.innerHTML = '';
    pageEl.addEventListener('scroll', this.onScroll, { passive: true });
    this.loadMore();
  }
  destroy() {
    this.destroyed = true;
    ACTIVE_FEEDS.delete(this);
    if (this.scrollRaf) { cancelAnimationFrame(this.scrollRaf); this.scrollRaf = 0; }
    this.page.removeEventListener('scroll', this.onScroll);
    for (const el of this.rendered.values()) { try { el.remove(); } catch { } }
    this.rendered.clear();
    this.startRow = -1;
  }

  async loadMore() {
    if (this.destroyed || this.loading || this.done || this.error) return;
    this.loading = true;
    try {
      let rows;
      if (this.fetcher) {
        rows = await this.fetcher(this.items.length, 60);
      } else if (this.opt.mode === 'featured' || this.opt.mode === 'home' || this.opt.mode === 'new') {
        if (!this.feedId) {
          const r = await window.idy.feedStart({
            mode: this.opt.mode === 'new' ? 'home' : this.opt.mode, kind: this.opt.kind || null, limit: 60,
            res: this.opt.res || null, dur: this.opt.dur || null, year: this.opt.year || null,
          });
          this.feedId = r.feedId;
          rows = r.items;
        } else {
          rows = await window.idy.feedPage(this.feedId, this.items.length, 60);
        }
      } else {
        rows = await loadWorksPage(this.opt, this.items.length, 60);
      }
      if (this.destroyed) return;   // 请求期间已换页，不能再把旧数据画到新页面的 #vspace
      if (!Array.isArray(rows)) rows = [];
      this.items.push(...rows);
      if (this.fetcher && this.opt.infinite) { if (!rows.length) this.done = true; }
      else if (rows.length < 60) this.done = true;
    } catch (e) {
      // 关键：不能把 loading 永远卡在 true，否则信息流会彻底停住且没有任何提示
      this.error = (e && e.message) ? e.message : '加载失败，请重试';
    } finally {
      this.loading = false;
      this.layout();
    }
  }

  retry() {
    if (this.loading) return;
    this.error = null;
    this.done = false;
    this.loadMore();
  }

  // 时间线跳转：把 index 之前的页先拉下来，再滚到那一行
  async jumpTo(index) {
    let guard = 60;
    while (!this.destroyed && this.items.length <= index && !this.done && guard-- > 0) await this.loadMore();
    if (this.destroyed) return;
    if (this.startRow === -1) this.layout();
    const row = Math.floor(index / this.cols);
    const vspace = $('#vspace');
    const vTop = vspace ? vspace.getBoundingClientRect().top - this.page.getBoundingClientRect().top + this.page.scrollTop : 0;
    this.page.scrollTop = vTop + row * this.rowH;
    this.scroll(true);
  }

  async jumpToDate(y, m) {
    const hit = (w) => !w.pinned && (() => { const d = new Date(w.createdAt || 0); return d.getFullYear() === y && d.getMonth() + 1 === m; })();
    let guard = 60;
    let idx = this.items.findIndex(hit);
    while (!this.destroyed && idx < 0 && !this.done && guard-- > 0) { await this.loadMore(); idx = this.items.findIndex(hit); }
    if (this.destroyed || idx < 0) return;
    await this.jumpTo(idx);
    if (this.destroyed) return;
    // 用实际渲染出的首卡反推真实顶端索引，逐次校正
    for (let k = 0; k < 4; k++) {
      await new Promise((r) => setTimeout(r, 120));
      if (this.destroyed) return;
      // 节点被复用后 DOM 顺序不再等于视觉顺序：按实际坐标取最左上角的首卡
      const cards = [...document.querySelectorAll('#vgrid .card')];
      cards.sort((a, b) => (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0) || (parseFloat(a.style.left) || 0) - (parseFloat(b.style.left) || 0));
      const first = cards[0];
      const realIdx = first ? this.items.findIndex((w) => w.id === first.dataset.work) : -1;
      if (realIdx < 0 || Math.abs(realIdx - idx) < this.cols) break;
      this.page.scrollTop += Math.floor((idx - realIdx) / this.cols) * this.rowH;
      this.scroll(true);
    }
  }

  layout() {
    if (this.destroyed) return;
    const vspace = $('#vspace');
    const vgrid = $('#vgrid');
    if (!vspace || !vgrid) return;
    if (this.error) {
      this.rendered.clear();
      this.startRow = -1;
      this.renderedTotal = -1;
      vspace.style.height = '260px';
      vgrid.style.top = '0px';
      vgrid.style.gridTemplateColumns = '1fr';
      vgrid.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="big">!</div>信息流加载失败：${esc(this.error)}<div style="margin-top:14px"><button class="btn sm" data-feed-retry="1">重试</button></div></div>`;
      const b = vgrid.querySelector('[data-feed-retry]');
      if (b) b.onclick = () => this.retry();
      return;
    }
    const width = vspace.clientWidth || 900;
    if (!this.items.length && this.done) {
      this.rendered.clear();
      this.startRow = -1;
      this.renderedTotal = -1;
      vspace.style.height = '260px';
      vgrid.style.top = '0px';
      vgrid.style.gridTemplateColumns = '1fr';
      vgrid.style.rowGap = '0';
      vgrid.style.columnGap = '0';
      vgrid.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="big">▤</div>${this.opt.online ? '暂时没有拿到首页推荐，点右下角刷新重试' : (this.opt.kind ? '当前分类下还没有本地视频' : (this.opt.authorId ? '当前筛选条件下没有视频' : '还没有本地视频，先去采集或选择素材目录'))}</div>`;
      return;
    }
    let cols = width >= 1120 ? 4 : width >= 820 ? 3 : 2;
    const d = density();
    if (d === 'dense') cols = Math.min(5, cols + 1);
    if (d === 'loose') cols = Math.max(2, cols - 1);
    this.cols = cols;
    const gap = 16;
    this.gap = gap;
    this.cellW = (width - gap * (this.cols - 1)) / this.cols;
    const landscape = typeof cardShape === 'function' && cardShape() === 'landscape';
    // 竖版 3:4：高 = 宽×4/3；横版 16:9：高 = 宽×9/16。行高必须跟实际封面比例一致，否则虚拟列表滚动会跳/闪
    this.coverH = landscape ? this.cellW * 9 / 16 : this.cellW * 4 / 3;
    this.rowH = Math.ceil(this.coverH + 72) + 22;
    const rows = Math.ceil(this.items.length / this.cols);
    const staleEmpty = vgrid.querySelector(':scope > .empty');
    if (staleEmpty && (this.items.length || this.done)) staleEmpty.remove();
    vspace.style.height = Math.max(600, rows * this.rowH + 40) + 'px';
    vgrid.style.gridTemplateColumns = `repeat(${this.cols},minmax(0,1fr))`;
    vgrid.style.rowGap = '22px';
    vgrid.style.columnGap = gap + 'px';
    this.startRow = -1;
    this.scroll(true);
  }

  scroll(force = false) {
    if (this.destroyed) return;
    const page = this.page;
    const vspace = $('#vspace');
    const vgrid = $('#vgrid');
    if (!vspace || !vgrid || this.error) return;
    const viewport = page.clientHeight;
    const vTop = vspace.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop;
    const top = Math.max(0, page.scrollTop - vTop);
    const visible = Math.ceil(viewport / this.rowH) + 2;
    let start = Math.max(0, Math.floor(top / this.rowH) - 2);
    if (!force && start === this.startRow && this.renderedTotal === this.items.length && this.renderedCols === this.cols) return;
    this.startRow = start;
    // 滚动中先收掉悬停预览，避免视频浮层跟着卡片位置变化闪动
    if (typeof stopHoverPreview === 'function') stopHoverPreview();
    const totalRows = Math.ceil(this.items.length / this.cols);
    const end = Math.min(totalRows, start + visible + 2);
    const first = start * this.cols;
    const last = Math.min(this.items.length, end * this.cols);
    vgrid.style.top = '0px';
    // 复用已有卡片节点（图片不解码重绘），只把新进入缓冲区的加进来、离开的移掉
    const want = new Set();
    for (let i = first; i < last; i++) {
      const w = this.items[i];
      if (!w) continue;
      want.add(w.id);
      let el = this.rendered.get(w.id);
      if (!el) {
        const tmp = document.createElement('div');
        tmp.innerHTML = cardHTML(w);
        el = tmp.firstElementChild;
        if (!el) continue;
        const selectedNow = typeof this.opt.isSelected === 'function'
          ? !!this.opt.isSelected(w)
          : (typeof SEL !== 'undefined' && SEL.ids.has(w.id));
        if (selectedNow) el.classList.add('sel');
        vgrid.appendChild(el);
        this.rendered.set(w.id, el);
      }
      // 复用节点时同步标题与分P列表：同一 id 的数据可能已更新（如标题修正、新增分P）
      const rawText = cleanTitleText(w.desc || w.title);
      const baseText = Number(w.partCount) > 1 ? stripPartSuffix(rawText) : rawText.replace(/\s*_\s*P\d+\s*$/i, '');
      const text = cleanTitleText(baseText) || '无标题';
      const descEl = el.querySelector('.card-desc');
      if (descEl && descEl.dataset.text !== text) {
        descEl.dataset.text = text;
        descEl.innerHTML = hy(text);
      }
      if (Array.isArray(w.partIds) && w.partIds.length > 1) el.dataset.partIds = w.partIds.join(',');
      else delete el.dataset.partIds;
      const row = Math.floor(i / this.cols), col = i % this.cols;
      el.style.width = this.cellW + 'px';
      el.style.left = (col * (this.cellW + this.gap)) + 'px';
      el.style.top = (row * this.rowH) + 'px';
    }
    for (const [id, el] of this.rendered) {
      if (!want.has(id)) { el.remove(); this.rendered.delete(id); }
    }
    this.renderedTotal = this.items.length;
    this.renderedCols = this.cols;
    if (page.scrollTop + viewport > vTop + totalRows * this.rowH - 700) this.loadMore();
  }
}

// back=true 时把「返回」固定在标题最左侧，二级页面统一从这里进出
function pageShell(title, sub, extra = '', back = false) {
  const b = back ? '<button class="btn sm ghost page-back-btn" onclick="goBack()">← 返回</button>' : '';
  return `<div class="feed-head"><div class="feed-title">${b}<h2>${esc(title)}</h2><div class="desc">${esc(sub || '')}</div><div class="right-tools">${extra}</div></div></div>`;
}

function feedPage(mode) {
  // B 站 PC 首页：顶栏频道 + 左侧栏负责导航，内容区直接铺卡片，只有右下角刷新按钮
  return `<div class="feed-head home-head hidden"></div>
    <div class="vwrap">${listFilterBarHTML()}<div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>
    <button class="fab" id="feedRefresh" title="换一批">↻</button>`;
}

function startFeed(mode) {
  const build = () => {
    const kind = $('.chip.active')?.dataset.kind || '';
    if (typeof clearSelState === 'function') clearSelState();
    if (feed) feed.destroy();
    $('#page').scrollTop = 0;
    feed = new VirtualFeed($('#page'), { mode, sort: mode === 'hot' ? 'hot' : 'new', kind: kind || null, ...readListFilters() });
  };
  bindListFilterBar($('#listFilters'), () => { if (mode === 'featured' || mode === 'home' || mode === 'hot' || mode === 'new') build(); });
  $$('.chip').forEach((c) => c.onclick = () => {
    $$('.chip').forEach((x) => x.classList.toggle('active', x === c));
    build();
  });
  const rf = $('#feedRefresh');
  if (rf) rf.onclick = () => build();
  const sm = $('#selMode');
  if (sm) sm.onclick = () => {
    SEL.on = !SEL.on;
    sm.textContent = SEL.on ? '退出多选' : '多选';
    if (!SEL.on) { SEL.ids.clear(); selBar(); $$('#vgrid .card.sel').forEach((c) => c.classList.remove('sel')); }
    toast(SEL.on ? '点卡片多选 · 再点一次取消' : '已退出多选');
  };
  $$('[data-density]').forEach((b) => b.onclick = () => {
    setDensity(b.dataset.density); setDensityUI();
    if (feed) feed.layout();
  });
  setDensityUI();
  build();
  const c = $('#feedCount');
  if (c) c.textContent = `${fmtCount(STATE.stats.works || 0)} 条本地视频`;
}

async function renderHome(mode) {
  $('#page').innerHTML = feedPage(mode);
  startFeed(mode);
  if (!STATE.stats.works) {
    const card = document.createElement('div');
    card.className = 'panel';
    card.style.margin = '18px 0';
    card.innerHTML = `<div class="panel-row"><span class="k">还没有素材</span><span class="v">${STATE.stats.rootExists === false ? '当前素材目录不可读，请重新选择' : '选择B站素材根目录后开始建立索引'}</span><button class="btn" id="onboardPick">选择素材目录</button></div>`;
    const head = $('.feed-head');
    if (head) head.after(card);
    const btn = $('#onboardPick');
    if (btn) btn.onclick = async () => {
      if (btn.disabled) return;
      const epoch = ROUTE_EPOCH;
      btn.disabled = true; btn.textContent = '选择中…';
      try {
        const r = await window.idy.chooseSourceRoot().catch((e) => ({ ok: false, error: e.message }));
        if (!r || r.canceled) return;
        if (!r.ok) { if (routeAlive(epoch)) toast('设置失败：' + (r.error || '')); return; }
        await refreshState();
        if (!routeAlive(epoch) || !btn.isConnected) {
          // 选择目录期间已切走：索引仍要后台建好，但不要 toast/重绘用户当前页面
          window.idy.scan('full').catch(() => { });
          return;
        }
        toast('目录已更新，正在建立索引');
        btn.textContent = '正在建立索引…';
        const sr = await window.idy.scan('full').catch((e) => ({ error: e.message }));
        if (!routeAlive(epoch) || !btn.isConnected) return;
        if (sr && sr.error) return toast('扫描失败：' + sr.error);
        if (sr && sr.started === false) toast(sr.reason || '扫描已在进行中，进度见页头');
        if (typeof renderRoute === 'function') renderRoute();
      } finally {
        if (btn.isConnected) { btn.disabled = false; btn.textContent = '选择素材目录'; }
      }
    };
  }
  if (mode !== 'featured' && mode !== 'hot') {
    const stillHome = () => {
      const r = (location.hash || '#/home').split('?')[0];
      return r === '#/home' || r === '#/';
    };
    const ups = await window.idy.subUpdates().catch(() => []);
    if (!stillHome() || !$('.feed-head')) return;
    if (ups.length) {
      const bar = document.createElement('div');
      bar.innerHTML = `<div class="sub-bar"><b>${ups.length} 位关注UP主有新视频</b><span>${ups.slice(0, 4).map((u) => esc(u.name) + ' +' + u.dy_new_count).join(' · ')}</span><button class="btn sm" id="subGo">去看</button></div>`;
      $('.feed-head').prepend(bar.firstChild);
      $('.feed-head').classList.remove('hidden');
      $('#subGo').onclick = () => { window.idy.clearUpdates().catch(() => {}); location.hash = '#/authors'; };
    }
    // 首页续播：最近 3 条未看完的记录，带进度条，不用先跑去「我的」
    const his = (await window.idy.history(0, 3).catch(() => ({ items: [] }))).items || [];
    if (!stillHome() || !$('.feed-head')) return;
    const left = his.filter((w) => w.durMs && w.posMs < w.durMs * 0.95);
    if (left.length) {
      const box = document.createElement('div');
      box.className = 'resume-bar';
      box.innerHTML = `<span class="rb-t">继续观看</span>` + left.map((w) => {
        const pct = Math.max(2, Math.min(100, Math.round((w.posMs / Math.max(1, w.durMs)) * 100)));
        return `<span class="rb-item" data-work="${w.id}" title="${esc(w.title)}">
          <img src="idy://thumb/${w.id}" onerror="this.style.display='none'">
          <span class="rb-meta"><b>${esc((w.title || '').slice(0, 16) || '未命名')}</b><i class="rb-track"><i style="width:${pct}%"></i></i></span>
        </span>`;
      }).join('') + `<button class="btn sm ghost" id="rbMore">全部历史</button>`;
      const head = $('.feed-head');
      if (head) head.after(box);
      $('#rbMore').onclick = () => { location.hash = '#/history'; };
    }
  }
}

/* ---------- 新首页：B站官方首页推荐流（在线播放，不下载，只留视频过滤广告） ---------- */
let onlineFreshIdx = 1;
let onlineSeen = new Set();
let onlineFeed = null;
let onlineGen = 0;
function renderOnlineHome() {
  const page = $('#page');
  page.innerHTML = `<div class="feed-head"><div class="feed-title"><h2>首页</h2><div class="desc">B 站官方首页推荐 · 点击直接在线播放 · 已过滤广告，仅展示视频</div></div></div>
    <div class="vwrap"><div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>
    <button class="fab" id="feedRefresh" title="换一批">↻</button>`;
  const fetcher = async () => {
    const myGen = onlineGen;
    const out = [];
    let emptyRounds = 0;
    for (let round = 0; round < 4 && out.length < 48; round++) {
      if (myGen !== onlineGen) break;
      const idx = onlineFreshIdx++;
      const list = await window.idy.onlineHome(idx).catch(() => []);
      if (myGen !== onlineGen) return out;
      if (!Array.isArray(list) || !list.length) { emptyRounds++; if (emptyRounds >= 2) break; continue; }
      for (const it of list) {
        if (!it || !it.id || !it.bvid || onlineSeen.has(it.id)) continue;
        onlineSeen.add(it.id);
        out.push(it);
        if (out.length >= 48) break;
      }
      if (list.length < 8) break;
    }
    return out;
  };
  const build = () => {
    onlineGen++;
    if (onlineFeed) { onlineFeed.destroy(); onlineFeed = null; }
    onlineFreshIdx = 1;
    onlineSeen = new Set();
    page.scrollTop = 0;
    onlineFeed = new VirtualFeed(page, { mode: 'online', online: true, infinite: true, fetcher });
    feed = onlineFeed;
  };
  const rf = $('#feedRefresh');
  if (rf) rf.onclick = () => { build(); toast('已换一批'); };
  build();
}

