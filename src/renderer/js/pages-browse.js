'use strict';

// 批量采集、作者列表、作者页、合集、搜索、我的、抖音列表
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
/* ---------- 批量采集：作者主页 / 单个作品 ---------- */
async function renderCollect() {
  const page = $('#page');
  page.innerHTML = pageShell('采集列表', '日常增量追新 · 手动全量补漏 · 本地已有自动跳过', `<span class="muted" id="colState">空闲</span>
    <button class="btn sm" id="colProjectsBtn">作者管理</button>
    <button class="btn sm ghost" id="colExtraBtn">附加功能</button>
    <button class="btn sm ghost" id="colSettingsBtn">采集设置</button>`) +
    `<div class="cl-wrap">
      <div class="cl-bar">
        <label><input id="clAllChk" type="checkbox" checked> 全选</label>
        <span class="muted" id="clPickSum">选中 0 / 0</span>
        <button class="btn sm" id="caPick">采集选中</button>
        <button class="btn sm ghost" id="caAll">增量采集全部</button>
        <button class="btn sm ghost" id="caFull">全量补漏</button>
        <button class="btn sm ghost" id="caPending">续采未完成</button>
        <button class="btn sm ghost" id="caStop" disabled>停止</button>
        <button class="btn sm ghost" id="caReset">重置状态</button>
        <span style="flex:1"></span>
        <button class="btn sm ghost" id="dlImportBtn">导入下载列表</button>
        <button class="btn sm ghost" id="dlExportBtn">导出下载列表</button>
        <span class="muted" id="caSum">加载中…</span>
      </div>
      <div class="cl-grid">
        <div class="panel cl-panel">
          <div class="cl-body" id="caList">
            <div class="cl-head"><span class="idx">#</span><span class="pi">选</span><span class="nm">作者</span><span class="stt">采集状态</span></div>
            <div id="caRows"><div class="muted cl-empty">加载中…</div></div>
          </div>
        </div>
        <div class="panel cl-panel">
          <div class="cl-tools">
            <button class="btn sm ghost" id="dlSelectFail" type="button">一键选中失败</button>
            <button class="btn sm ghost" id="dlClearSel" type="button">清空选择</button>
            <span class="muted" id="dlPickSum">选中 0</span>
            <span style="flex:1"></span>
            <span class="muted" id="dlCount">共 0 条</span>
            <button class="btn sm ghost" id="dlRetrySel" disabled>重试选中</button>
            <button class="btn sm" id="dlRetryFail">重试全部失败</button>
          </div>
          <div class="cl-body" id="collectList">
            <div class="cl-head"><span class="idx">#</span><span class="pi">选</span><span class="nm2">作者</span><span class="ds">作品文案</span><span class="du">时长</span><span class="stt2">下载状态</span></div>
            <div id="clRows"><div class="muted cl-empty">还没有下载记录</div></div>
          </div>
        </div>
      </div>
      <details class="panel cl-more">
        <summary>按链接采集（作者主页 / 单个作品，临时采几条）</summary>
        <div style="padding:4px 16px 14px">
          <textarea id="collectInput" class="collect-input" rows="3" spellcheck="false" placeholder="https://www.douyin.com/user/MS4wLjAB...   ← 作者主页&#10;https://www.douyin.com/video/7603908267895387569   ← 单个作品&#10;也支持 v.douyin.com 短链和整段分享文案"></textarea>
          <div style="margin-top:8px;display:flex;align-items:center;gap:10px"><button class="btn sm" id="collectGo">采集链接</button><span class="muted" id="collectSum"></span></div>
        </div>
      </details>
    </div>`;

  const fmtDur = (ms) => {
    const sec = Math.round((Number(ms) || 0) / 1000);
    if (!sec) return '—';
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  };

  // —— 左：采集列表（作者）——
  let caItems = [];
  let caRunning = false;
  const picked = new Set();
  const dispName = (a) => a.alias || a.name;
  const selectable = (a) => !!(a.secUid && a.dirRel && !a.blocked && !a.hidden);
  const caDetail = (a) => {
    if (a.hidden) return ['bad', '已移除（不参与采集，可右键恢复）'];
    if (a.blocked) return ['', '已屏蔽（不参与采集）'];
    if (a.group && !a.dirRel) return ['', '虚拟分组，跳过'];
    if (!a.secUid) return ['', '缺 SEC_UID，跳过'];
    if (a.status === 'running') return ['run', `读取第 ${a.page || 1} 页作品列表${a.fresh ? ` · 新采 ${a.fresh}` : ''}`];
    if (a.status === 'wait') return ['', '等待采集'];
    if (a.status === 'done') {
      if (!a.fresh) return ['ok', `采集完毕，没有新作品${a.failed ? `（失败 ${a.failed}）` : ''}`];
      return ['ok', `采集完毕，共 ${a.fresh} 新作品，下载成功 ${a.fresh} 个${a.failed ? `（失败 ${a.failed}）` : ''}`];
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
    const sum = $('#caSum');
    if (sum) {
      const visible = caItems.filter((a) => !a.hidden);
      const runPos = visible.findIndex((a) => a.status === 'running');
      const runText = runPos >= 0 ? ` · 当前第 ${runPos + 1}/${visible.length} 位` : '';
      sum.textContent = `共 ${live.length} 位 · 可采 ${avail.length} · 屏蔽 ${blockedN}${deletedN ? ` · 已移除 ${deletedN}` : ''} · 完成 ${avail.filter((a) => a.status === 'done').length} · 失败 ${avail.filter((a) => a.status === 'fail').length}${runText}`;
    }
    const ps = $('#clPickSum');
    if (ps) ps.textContent = `选中 ${avail.filter((a) => picked.has(a.id)).length} / ${avail.length}`;
    const chk = $('#clAllChk');
    if (chk) chk.checked = avail.length > 0 && avail.every((a) => picked.has(a.id));
    const kw = '';
    const view = caItems.filter((a) => !a.hidden);
    const top = box.scrollTop;
    rows.innerHTML = '';
    if (!view.length) { rows.innerHTML = `<div class="muted cl-empty">${caItems.length ? '没有匹配的作者' : '没有作者'}</div>`; return; }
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
      nm.appendChild(nmT); nm.appendChild(nmS);
      const st = document.createElement('div');
      st.className = 'stt ' + (cls === 'ok' ? 'cl-st-ok' : cls === 'run' ? 'cl-st-run' : cls === 'bad' ? 'cl-st-bad' : 'cl-st-wait');
      st.textContent = txt; st.title = txt;
      row.appendChild(idx); row.appendChild(cb); row.appendChild(nm); row.appendChild(st);
      rows.appendChild(row);
    }
    box.scrollTop = top;
  };
  const refreshAuthors = async () => {
    const r = await window.idy.collectList().catch(() => null);
    if (!r || !$('#caList')) return;
    const first = !caItems.length;
    caItems = r.items || [];
    caRunning = !!r.running;
    if (first) for (const a of caItems) if (selectable(a)) picked.add(a.id);
    const ids = new Set(caItems.filter(selectable).map((a) => a.id));
    for (const id of [...picked]) if (!ids.has(id)) picked.delete(id);
    $('#caAll').disabled = caRunning;
    $('#caFull').disabled = caRunning;
    $('#caPending').disabled = caRunning;
    $('#caPick').disabled = caRunning;
    $('#caStop').disabled = !caRunning;
    const cs = $('#colState');
    if (cs) cs.textContent = caRunning ? '采集中…' : '空闲';
    paintAuthors();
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

  // 路径/空间小工具（作者页脚、右键菜单用）
  const joinRoot = (rel) => {
    const root = String(STATE.sourceRoot || '').replace(/[\\/]+$/, '');
    const r = String(rel || '').replace(/\//g, '\\').replace(/^\\+/, '');
    return root && r ? root + '\\' + r : (root || '');
  };
  const fmtGB = (n) => (n / 1073741824).toFixed(1) + ' GB';

  // 作者行右键菜单：目录 / 主页 / 采集 / 状态 / 复制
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
        const cur = a.absDir || a.dirRel || a.name;
        const v = await askText(`修改保存位置（「${a.name}」）`, { value: cur, placeholder: '素材根目录下的目录名', hint: '会同时重命名磁盘目录并更新作者/作品索引，目录名不能含 \\ / : * ? " < > |' });
        if (v === null || String(v).trim() === cur) return;
        const r = await window.idy.projectsRenameDir(a.id, String(v).trim()).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改保存位置失败：' + ((r && r.error) || ''));
        toast(`已迁移目录 → ${r.dirRel}`);
        await refreshAuthors();
      } });
      items.push({ sep: true });
    }
    if (!a.hidden) items.push({ label: '打开作者主页', run: () => { location.hash = '#/author/' + encodeURIComponent(a.id); } });
    if (a.secUid) items.push({ label: '打开抖音主页', run: () => window.idy.openExternal('https://www.douyin.com/user/' + a.secUid) });
    items.push({ sep: true });
    if (usable && !caRunning) {
      items.push({ label: '采集该作者', run: () => startCollect({ onlyPending: false, authorIds: [a.id] }, () => `已开始采集「${dispName(a)}」`) });
      if (picked.has(a.id) && selIds.length > 1) items.push({ label: `采集选中作者（${selIds.length} 位）`, run: () => startCollect({ onlyPending: false, authorIds: selIds }, (r) => `已开始采集 ${r.started} 位作者`) });
    }
    items.push({ label: '重置该作者采集状态', run: async () => { await window.idy.collectStateReset(a.id).catch(() => { }); await refreshAuthors(); toast('已重置「' + dispName(a) + '」的采集状态'); } });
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
      items.push({ label: '修改 SEC_UID', run: async () => {
        const v = await askText(`修改 SEC_UID（「${a.name}」）`, { value: a.secUid || '', placeholder: 'MS4w…', hint: '留空表示清空；格式不对或与其他作者冲突会保存失败' });
        if (v === null) return;
        const r = await window.idy.collectAuthorEdit(a.id, { secUid: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
        toast(r.warning || '已保存 SEC_UID');
        await refreshAuthors();
      } });
      items.push({ label: a.blocked ? '取消屏蔽（恢复参与采集）' : '暂时屏蔽（暂停采集，保留作品）', run: async () => {
        const r = await window.idy.collectAuthorBlock(a.id, !a.blocked).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('操作失败：' + ((r && r.error) || ''));
        toast(a.blocked ? `已取消屏蔽：${dispName(a)}` : `已屏蔽（暂停采集）：${dispName(a)}`);
        await refreshAuthors();
      } });
      items.push({ label: '从采集列表删除（保留本地作品）', run: async () => {
        if (!confirm(`从采集列表删除「${dispName(a)}」？\n\n· 今后不再自动采集该作者的新作品\n· 已有作品不会删除或移入回收站，仍可正常浏览\n· 可在「作者项目管理 → 显示已删除」里恢复采集`)) return;
        const r = await window.idy.collectAuthorDelete(a.id).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('删除失败：' + ((r && r.error) || ''));
        toast(`已移出采集列表：${dispName(a)}，本地作品不受影响`);
        await refreshAuthors();
      } });
    } else {
      items.push({ label: '恢复作者（清除删除标记）', run: async () => {
        const r = await window.idy.collectAuthorRestore(a.id).catch((err) => ({ ok: false, error: err.message }));
        if (!r || !r.ok) return toast('恢复失败：' + ((r && r.error) || ''));
        toast(`已恢复作者：${dispName(a)}`);
        await refreshAuthors();
      } });
    }
    items.push({ label: '打开作者管理', run: () => { location.hash = '#/projects'; } });
    items.push({ sep: true });
    items.push({ label: '复制作者名称', run: () => copyText(a.name || '', '已复制') });
    if (a.secUid) {
      items.push({ label: '复制 SEC_UID', run: () => copyText(a.secUid, '已复制') });
      items.push({ label: '复制作者主页链接', run: () => copyText('https://www.douyin.com/user/' + a.secUid, '已复制') });
    }
    showCtx(e.clientX, e.clientY, items);
  });

  // —— 右：下载列表（逐条实时更新）——
  let recentRows = [];
  const dlPicked = new Set();
  let dlRunning = false;
  const dlFailed = (r) => r && r.status === 'fail' && !!r.awemeId;
  const updateDlTools = () => {
    const failRows = recentRows.filter(dlFailed);
    for (const rid of [...dlPicked]) if (!failRows.some((r) => r.rid === rid)) dlPicked.delete(rid);
    const count = $('#dlCount');
    if (count) count.textContent = `共 ${recentRows.length} 条 · 失败 ${failRows.length}`;
    const sum = $('#dlPickSum');
    if (sum) sum.textContent = `选中失败 ${dlPicked.size}`;
    const selectBtn = $('#dlSelectFail');
    if (selectBtn) {
      selectBtn.disabled = dlRunning || !failRows.length;
      selectBtn.textContent = dlPicked.size === failRows.length && failRows.length ? '已全选失败' : '一键选中失败';
    }
    const clearBtn = $('#dlClearSel');
    if (clearBtn) clearBtn.disabled = dlRunning || !dlPicked.size;
    const selBtn = $('#dlRetrySel');
    if (selBtn) { selBtn.disabled = dlRunning || !dlPicked.size; selBtn.textContent = dlRunning ? '重试中…' : `重试选中${dlPicked.size ? `（${dlPicked.size}）` : ''}`; }
    const allBtn = $('#dlRetryFail');
    if (allBtn) { allBtn.disabled = dlRunning || !failRows.length; allBtn.textContent = dlRunning ? '重试中…' : `重试全部失败${failRows.length ? `（${failRows.length}）` : ''}`; }
  };
  const paintRecent = () => {
    const box = $('#collectList'), rows = $('#clRows');
    if (!box || !rows) return;
    if (!recentRows.length) { rows.innerHTML = '<div class="muted cl-empty">还没有下载记录</div>'; updateDlTools(); return; }
    const top = box.scrollTop;
    rows.innerHTML = '';
    const shown = recentRows.slice(0, 200);
    shown.forEach((r, offset) => {
      const idxNo = recentRows.indexOf(r) + 1;
      const row = document.createElement('div'); row.className = 'cl-row'; row.dataset.rid = r.rid || '';
      const idx = document.createElement('span'); idx.className = 'idx'; idx.textContent = String(idxNo || offset + 1);
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.className = 'pi dl-chk';
      cb.disabled = !dlFailed(r) || dlRunning;
      cb.checked = dlFailed(r) && dlPicked.has(r.rid);
      const nm = document.createElement('div'); nm.className = 'nm2'; nm.textContent = r.author || '';
      const ds = document.createElement('div'); ds.className = 'ds';
      ds.textContent = r.desc || `（${r.kind === 'album' ? '图集' : r.awemeId ? '视频' : '作品'} ${r.awemeId || ''}）`;
      ds.title = r.desc || '';
      const du = document.createElement('div'); du.className = 'du'; du.textContent = fmtDur(r.durationMs);
      const st = document.createElement('div');
      let txt = '下载中…', cls = 'cl-st-run';
      if (r.status === 'done') { txt = '下载成功'; cls = 'cl-st-ok'; }
      else if (r.status === 'fail') { txt = r.reason ? `失败：${r.reason}` : '下载失败'; cls = 'cl-st-bad'; }
      st.className = 'stt2 ' + cls; st.textContent = txt; st.title = txt;
      row.appendChild(idx); row.appendChild(cb); row.appendChild(nm); row.appendChild(ds); row.appendChild(du); row.appendChild(st);
      rows.appendChild(row);
    });
    box.scrollTop = top;
    updateDlTools();
  };
  const refreshRecent = async () => {
    recentRows = (await window.idy.collectRecent().catch(() => [])) || [];
    if ($('#collectList')) paintRecent();
  };
  const retryDownloads = async (rids) => {
    if (dlRunning) return;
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
      toast(`重试完成：成功 ${res.success} 条${res.failed ? `，仍失败 ${res.failed} 条` : ''}${res.truncated ? '；单次最多 100 条，可再次点击继续' : ''}`);
      await refreshRecent();
      if (res.success) await refreshAuthors();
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
  $('#clRows').addEventListener('click', (e) => {
    const cb = e.target.closest('.dl-chk');
    if (!cb) return;
    const row = cb.closest('.cl-row');
    const r = row && recentRows.find((x) => x.rid === row.dataset.rid);
    if (!r || !dlFailed(r)) return;
    if (cb.checked) dlPicked.add(r.rid); else dlPicked.delete(r.rid);
    updateDlTools();
  });

  // 下载列表右键菜单：播放 / 定位文件与作者 / 打开网页 / 复制
  const locateAuthor = (authorId) => {
    const row = $('#caList') && $('#caList').querySelector(`.cl-row[data-id="${authorId}"]`);
    if (!row) return toast('左侧列表里没有这位作者');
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
    const url = r.awemeId ? ('https://www.douyin.com/' + (r.kind === 'album' ? 'note/' : 'video/') + r.awemeId) : '';
    const items = [
      ...(dlFailed(r) ? [{ label: '重新下载这条', run: () => retryDownloads([r.rid]) }, { sep: true }] : []),
      { label: '播放作品', run: async () => {
        if (!r.awemeId) return toast('没有作品 ID');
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
      { label: '定位采集项目', run: () => { if (author) locateAuthor(author.id); else toast('左侧列表里没有这位作者'); } },
      { sep: true },
      { label: '打开作品网页', run: () => { if (url) window.idy.openExternal(url); else toast('没有作品 ID'); } },
      { label: '打开对应作者抖音主页', run: () => { if (author && author.secUid) window.idy.openExternal('https://www.douyin.com/user/' + author.secUid); else toast('这位作者没有 SEC_UID'); } },
      { label: '查看作者主页', run: () => { if (author) location.hash = '#/author/' + encodeURIComponent(author.id); else toast('左侧列表里没有这位作者'); } },
      { sep: true },
      { label: '复制作品文案', run: () => copyText(r.desc || '', '已复制文案') },
      ...(url ? [{ label: '复制抖音链接', run: () => copyText(url, '已复制链接') }] : []),
      ...(r.reason ? [{ label: '复制失败原因', run: () => copyText(r.reason, '已复制') }] : [])
    ];
    showCtx(e.clientX, e.clientY, items);
  });
  onLeave(window.idy.onCollectItem((e) => {
    if (!$('#collectList') || !e) return;
    const i = recentRows.findIndex((x) => x.rid && x.rid === e.rid);
    if (i >= 0) recentRows[i] = e; else recentRows.unshift(e);
    if (recentRows.length > 400) recentRows.length = 400;
    paintRecent();
  }));
  onLeave(window.idy.onCollectAuthor((a) => {
    if (!$('#caList') || !a || !a.id) return;
    const i = caItems.findIndex((x) => x.id === a.id);
    if (i >= 0) { caItems[i] = { ...caItems[i], ...a }; paintAuthors(); }
  }));
  onLeave(window.idy.onCollect((p) => { if ($('#caList') && (p.type === 'done' || p.summary)) refreshAuthors(); }));

  let pollTimer = 0;
  onLeave(() => { if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; } });
  const ensurePoll = () => {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!$('#caList')) { clearInterval(pollTimer); return; }
      if (caRunning) refreshAuthors();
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
      await refreshAuthors();
      await refreshRecent();
      ensurePoll();
    } finally { collectStarting = false; }
  };
  $('#caAll').onclick = async () => {
    const total = caItems.filter(selectable).length;
    if (!total) return toast('采集列表里没有可采集的作者（需有 SEC_UID 且未被屏蔽）');
    if (!confirm(`增量扫描全部 ${total} 位作者？\n\n· 从最新作品开始，连续 2 页都已下载就停止翻页\n· 已下载作品按作品 ID / 数据库 / 磁盘文件去重，不会重复下载\n· 更早历史或怀疑漏采时，可手动点「全量补漏」\n· 触发风控会自动熔断，避免继续消耗登录态`)) return;
    startCollect({ onlyPending: false }, (r) => `已开始增量采集 ${r.started} 位作者`);
  };
  $('#caFull').onclick = async () => {
    const allIds = caItems.filter(selectable).map((a) => a.id);
    const selectedIds = allIds.filter((id) => picked.has(id));
    const ids = selectedIds.length ? selectedIds : allIds;
    if (!ids.length) return toast('采集列表里没有可采集的作者（需有 SEC_UID 且未被屏蔽）');
    const scope = selectedIds.length ? `选中的 ${ids.length} 位` : `全部 ${ids.length} 位`;
    if (!confirm(`对${scope}执行全量补漏？\n\n· 会从头翻到末页，请求量和耗时明显高于日常增量\n· 已存在作品仍会跳过，不会重复下载\n· 建议只在怀疑漏作品、失败修复后或网络稳定时使用\n· 连续触发风控会自动停止，请冷却后再试`)) return;
    startCollect({ onlyPending: false, authorIds: selectedIds.length ? ids : undefined, fullScan: true }, (r) => `已开始全量补漏 ${r.started} 位作者`);
  };
  $('#caPick').onclick = async () => {
    const ids = caItems.filter((a) => selectable(a) && picked.has(a.id)).map((a) => a.id);
    if (!ids.length) return toast('先勾选作者');
    if (!confirm(`增量采集选中的 ${ids.length} 位作者？\n\n· 追到连续已下载页即停 · 不会重复下载 · 更早历史可用「全量补漏」`)) return;
    startCollect({ onlyPending: false, authorIds: ids }, (r) => `已开始增量采集 ${r.started} 位作者`);
  };
  $('#caPending').onclick = () => startCollect({ onlyPending: true, fullScan: true }, (r) => `继续全量校验 ${r.started} 位未完成作者`);
  $('#caStop').onclick = async () => { await window.idy.dyCollectStop(); toast('已请求停止，当前这条下完就收手'); };
  $('#caReset').onclick = async () => {
    if (!confirm('重置所有作者的采集状态？（不会删除已下载作品）')) return;
    await window.idy.collectStateReset().catch(() => { });
    await refreshAuthors();
    toast('已重置采集状态');
  };
  $('#colSettingsBtn').onclick = () => { settingsSec = 'collect'; location.hash = '#/settings'; };
  $('#colExtraBtn').onclick = () => { location.hash = '#/extra'; };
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
  $('#collectGo').onclick = async () => {
    const text = $('#collectInput').value.trim();
    if (!text) return toast('先粘贴链接');
    const btn = $('#collectGo');
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '采集中…';
    $('#collectSum').textContent = '采集中…';
    try {
      const r = await window.idy.dyCollect({ text }).catch((err) => ({ ok: false, error: err.message }));
      if (!btn.isConnected) return;   // 已离开采集页，别再操作旧页面
      if (!r || !r.ok) { $('#collectSum').textContent = ''; return toast('采集失败：' + ((r && r.error) || '未知原因')); }
      $('#collectSum').textContent = `下载 ${r.downloaded} · 跳过 ${r.skipped} · 失败 ${r.failed}`;
      toast(`采集完成：下载 ${r.downloaded} 条`);
      await refreshRecent();
      await refreshAuthors();
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '采集链接'; }
    }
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

async function renderAuthors() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  const head = await window.idy.authors({ ...authorFilter, limit: 1 }).catch(() => ({ total: 0, items: [] }));
  if (!routeAlive(epoch)) return;
  page.innerHTML = pageShell('关注', '本地作者库 · 可多选作者批量采集其全部作品', `<span class="muted" id="authorTotal">${fmtCount(head.total || 0)} 位作者</span>
    <button class="btn sm ghost" id="authorRefreshProfiles">刷新抖音数据</button>
    <button class="btn sm ghost" id="authorCatchUp">检查更新</button>
    <button class="btn sm ghost" id="authorPickMode">多选采集</button>`) +
    `<div class="pg">
    <div class="search-toolbar">
      <input id="authorQ" placeholder="搜索作者名 / 抖音号 / SEC_UID" value="${esc(authorFilter.q)}" style="flex:1;min-width:200px">
      <select class="mini-sel" id="authorSort">
        ${[['recent', '最近更新'], ['works', '作品最多'], ['fans', '粉丝最多'], ['name', '按名字']].map(([k, v]) => `<option value="${k}" ${authorFilter.sort === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
      <div class="chip ${authorFilter.subscribedOnly ? 'active' : ''}" id="authorSubOnly">只看已关注</div>
      <div class="chip ${authorFilter.hasNew ? 'active' : ''}" id="authorNewOnly">有新作品</div>
    </div>
    <div class="pick-bar hidden" id="pickBar">
      <span class="pb-info">已选 <b id="pickCount">0</b> 位作者</span>
      <button class="btn sm ghost" id="pickAll">全选当前筛选</button>
      <button class="btn sm ghost" id="pickNone">清空</button>
      <span style="flex:1"></span>
      <label class="pb-limit">每位最多 <input id="pickLimit" type="number" min="0" step="1" value="0"> 条（0 = 全部）</label>
      <button class="btn sm" id="pickCollect">开始采集</button>
      <button class="btn sm ghost hidden" id="pickStop">停止</button>
      <button class="btn sm ghost" id="pickExit">退出多选</button>
    </div>
    <div class="collect-log hidden" id="pickLog"></div>
    <div class="vwrap"><div class="author-list" id="authorList"></div></div></div>`;
  let timer = 0;
  let profileOffs = [];
  const mountList = () => {
    const box = $('#authorList');
    if (!box) return;   // 已离开作者页：不能把下一页的 paged 销毁掉
    if (paged) { paged.destroy(); paged = null; }
    box.innerHTML = '';
    paged = new PagedList(page, box, (o, l) => window.idy.authors({ ...authorFilter, offset: o, limit: l }), renderAuthorRows);
  };
  onLeave(() => {
    clearTimeout(timer);
    profileOffs.forEach((off) => { try { off(); } catch { } });
    profileOffs = [];
    if (pickCollectOff) { pickCollectOff(); pickCollectOff = null; }
  });
  $('#authorQ').oninput = (e) => {
    clearTimeout(timer);
    const v = e.target.value.trim();
    timer = setTimeout(async () => {
      authorFilter.q = v;
      const h = await window.idy.authors({ ...authorFilter, limit: 1 }).catch(() => ({ total: 0 }));
      if (!$('#authorList')) return;
      const n = $('#authorTotal');
      if (n) n.textContent = `${fmtCount(h.total || 0)} 位作者`;
      mountList();
    }, 280);
  };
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
      if (!ids.length) { toast('当前列表没有可检查的作者'); return; }
      const r = await window.idy.dyCatchUp({ ids }).catch((err) => ({ ok: false, error: err.message }));
      if (!r || r.ok === false) { toast('检查失败：' + ((r && r.error) || '未知原因')); return; }
      if (r.noEligible) toast('当前作者都缺少 SEC_UID，无法检查更新');
      else if (r.cancelled) toast(`已停止：检查 ${r.authors} 位，新作品 ${r.found} 条，失败 ${r.failed}`);
      else toast(`检查 ${r.authors} 位：新作品 ${r.found} 条${r.downloaded ? `，下载 ${r.downloaded} 条` : ''}${r.failed ? `，失败 ${r.failed}` : ''}`);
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
      b.textContent = '刷新抖音数据';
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
      if (!ids.length) { toast('当前列表没有可刷新的作者'); return; }
      const r = await window.idy.dyRefreshProfiles({ ids }).catch((err) => ({ ok: false, error: err.message }));
      if (r && r.running) {
        paintProfileState(await window.idy.dyProfileStatus().catch(() => ({ running: true })));
        return;
      }
      if (!r || r.ok === false) { toast('刷新失败：' + ((r && r.error) || '未知原因')); return; }
      if (r.noEligible) toast('当前作者都缺少 SEC_UID，无法刷新抖音资料');
      else if (r.riskAbort) toast(`连续失败已熔断：成功 ${r.updated}，失败 ${r.failed}。请冷却后再试`);
      else if (r.cancelled) toast(`已停止：资料成功 ${r.updated}，失败 ${r.failed}`);
      else toast(`抖音资料刷新完成：成功 ${r.updated} 位${r.failed ? `，失败 ${r.failed} 位` : ''}`);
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
          ${a.group ? `<div class="muted author-meta-line" style="font-size:11px">${fmtCount(a.workCount)} 本地作品 · 本地分组${a.lastAt ? ' · ' + fmtDate(a.lastAt) : ''}</div>` : `<div class="muted author-meta-line" style="font-size:11px">本地作品 <b>${fmtCount(a.workCount)}</b> · 抖音作品 <b>${dyWorkStat(a)}</b>${a.lastAt ? ' · ' + fmtDate(a.lastAt) : ''}</div>
          <div class="muted author-meta-line" style="font-size:11px">粉丝 ${profileStat(a, 'dyFollowerCount', 'followerCount')} · 关注 ${profileStat(a, 'dyFollowingCount', 'followingCount')} · 获赞 ${profileStat(a, 'dyLikeCount', 'likeCount')}</div>`}
        </div>
        ${a.group ? '' : `<button class="btn sm ${a.subscribed ? '' : 'ghost'}" data-sub="${a.id}">${a.subscribed ? '已关注' : '关注'}</button>`}
        <button class="btn sm ghost" data-ahide="${a.id}" title="从库中移除该作者">移除</button>
      </div>`;
  }).join('') : '<div class="empty"><div class="big">◎</div>没有匹配的作者</div>');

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
    if (on) toast('勾选作者后点「开始采集」，会增量扫描这些作者的最新作品，需要补历史可在采集页全量补漏');
  };
  const pickLog = (txt, cls) => {
    const box = $('#pickLog');
    if (!box) return;
    box.classList.remove('hidden');
    const d = document.createElement('div');
    d.className = 'collect-line ' + (cls || '');
    d.textContent = txt;
    box.prepend(d);
    while (box.children.length > 200) box.lastElementChild.remove();
  };

  $('#authorPickMode').onclick = () => setPickMode(!authorPickOn);
  $('#pickExit').onclick = () => setPickMode(false);
  $('#pickNone').onclick = () => { authorPick.clear(); paintPick(); };
  $('#pickAll').onclick = async () => {
    $('#pickAll').disabled = true;
    const ids = await window.idy.authorIds({ ...authorFilter }).catch(() => []);
    ids.forEach((id) => authorPick.add(id));
    paintPick();
    toast(`已选中 ${authorPick.size} 位作者`);
  };
  $('#pickCollect').onclick = async () => {
    if (authorCollecting || !authorPick.size) return;
    const ids = [...authorPick];
    const limit = Math.max(0, Number($('#pickLimit').value) || 0);
    if (!confirm(`增量采集选中的 ${ids.length} 位作者？\n\n· 追到连续已下载页即停，已下载作品自动跳过\n· 采集会放慢请求节奏，连续风控会自动熔断\n· 可随时点「停止」；历史漏采请用采集页「全量补漏」`)) return;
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
    // 分批发给主进程：一次太多作者会做很久，分批才能让「停止」及时生效
    const CHUNK = 150;
    const sum = { downloaded: 0, skipped: 0, failed: 0 };
    const noSec = [];
    let err = '';
    for (let i = 0; i < ids.length && !collectStopped; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      if (ids.length > CHUNK) pickLog(`— 第 ${Math.floor(i / CHUNK) + 1}/${Math.ceil(ids.length / CHUNK)} 批（${part.length} 位作者）`);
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
    if (!$('#pickBar')) {                                   // 采集期间已经离开作者页，只给一句结论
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
    if (noSec.length) pickLog(`· 跳过缺 SEC_UID 的作者：${noSec.join('、')}`);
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
  // 关注 = 本地订阅：会统计新作品数并在首页顶部提示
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
      toast(on ? '已关注，新作品会在首页提示' : '已取消关注');
      return;
    }
    const h = e.target.closest('[data-ahide]');
    if (h) {
      e.preventDefault(); e.stopPropagation();
      if (!confirm('从关注作者列表移除这位作者？\n\n· 已有作品不会删除或移入回收站，仍可搜索和打开\n· 本地扫描暂时跳过该作者目录\n· 之后可在「作者项目管理 → 显示已删除」里恢复')) return;
      const r = await window.idy.authorHide(h.dataset.ahide, true).catch((err) => ({ ok: false, error: err.message }));
      if (!r || !r.ok) return toast('移除失败：' + ((r && r.error) || ''));
      if (!routeAlive(epoch)) return;
      toast('已从关注列表移除，作品保留；可在作者项目管理恢复');
      renderAuthors();
    }
  };
}

async function renderAuthor(id) {
  const epoch = ROUTE_EPOCH;
  const a = await window.idy.author(id).catch(() => null);
  if (!routeAlive(epoch)) return;
  if (!a) { toast('作者不存在'); return location.hash = '#/authors'; }
  const si = $('#searchInput');
  if (si) si.placeholder = '搜索 ' + a.name + ' 的作品';
  const tl = await window.idy.authorTimeline(id).catch(() => []);
  if (!routeAlive(epoch)) return;   // 读时间线期间已切走
  const page = $('#page');
  // 我的点赞/收藏是本地分组，不是抖音作者，不能拿本地条数冒充「抖音作品」
  const group = a.group || '';
  const subHTML = group
    ? `<div class="author-sub">本地分组 · 作品只保存在本机</div>`
    : `<div class="author-sub">${a.dyName && a.dyName !== a.name ? `抖音当前昵称：${esc(a.dyName)} · ` : ''}抖音号：${esc(a.douyin_id || '--')} · UID：${esc(a.uid || '--')}${a.secUid ? ` · SEC_UID：${esc(a.secUid.slice(0, 18))}…` : ''}</div>`;
  const statsHTML = group
    ? `<div class="mini-stats">
        <span><b>${fmtCount(a.workCount)}</b> 本地作品</span>
        <span><b id="groupCloudCount">--</b> ${group === '我的点赞' ? '抖音点赞' : '抖音收藏'}</span>
        <span><b>${a.mixes.length}</b> 合集</span>
      </div>`
    : `<div class="mini-stats">
        <span><b>${fmtCount(a.dyWorkCount || a.workCount)}</b> 抖音作品</span>
        <span><b>${fmtCount(a.dyLikeCount || a.likeCount)}</b> 获赞</span>
        <span><b>${fmtCount(a.dyFollowerCount || a.followerCount)}</b> 粉丝</span>
        <span><b>${fmtCount(a.dyFollowingCount || a.followingCount)}</b> 关注</span>
        <span class="muted">本地 ${fmtCount(a.workCount)} 条</span>
      </div>`;
  const actionsHTML = group ? '' : `${a.secUid ? '<button class="btn sm ghost" id="dyHomeBtn">抖音主页</button>' : ''}
    <button class="btn sm ghost" id="dySyncOne"${a.secUid ? ' style="margin-left:8px"' : ''}>${a.syncedAt ? '刷新抖音数据' : '同步抖音数据'}</button>
    <button class="btn sm ${a.subscribed ? '' : 'ghost'}" id="subBtn" style="margin-left:8px">${a.subscribed ? '已订阅更新' : '订阅更新'}</button>
    ${a.secUid ? '' : '<button class="btn sm ghost" id="secBtn" style="margin-left:8px">粘主页链接补置顶</button>'}`;
  page.innerHTML = `
    <div class="banner">${a.avatar ? `<img src="idy://avatar/${a.id}" onerror="this.remove()">` : ''}<button class="btn sm ghost back-float" onclick="goBack()">← 返回</button></div>
    <div class="author-head">
      <div class="author-row">${avatarHTML(a.name, 'big-avatar', a.id)}
        <div style="flex:1"><div class="author-name">${esc(a.name)}</div>
          ${subHTML}
          ${statsHTML}
        </div>${actionsHTML}</div>
      ${!group && a.signature ? `<div class="muted" style="margin-top:10px;font-size:12px;white-space:pre-line">${esc(a.signature)}</div>` : ''}
      ${!group && a.syncedAt ? `<div class="muted" style="margin-top:6px;font-size:11px">抖音数据同步于 ${new Date(a.syncedAt).toLocaleString()}</div>` : ''}
    </div>
    <div class="author-tabs"><div class="t on" data-atab="works">本地作品 ${fmtCount(a.workCount)}</div><div class="t" data-atab="mixes">合集 ${a.mixes.length}</div></div>
    <div class="a-timeline" id="aTimeline">${tl.length ? `<div class="atl-items">${tl.map((t, i) => `${i === 0 || tl[i - 1].year !== t.year ? `<div class="atl-year">${t.year}</div>` : ''}<div class="atl-item" data-tl="${i}"><span class="atl-date">${fmtYmd(t.ts)}</span><i class="atl-dot" style="width:${5 + Math.min(5, Math.ceil(t.n / 8))}px;height:${5 + Math.min(5, Math.ceil(t.n / 8))}px"></i></div>`).join('')}</div>` : ''}</div>
    <div id="authorBody"></div>`;

  if (group) {
    const cloud = $('#groupCloudCount');
    const put = (v) => { if (cloud) cloud.textContent = v; };
    if (group === '我的点赞') {
      window.idy.dyMine().then((r) => {
        const n = r && r.user ? Number(r.user.favoritingCount) : NaN;
        put(Number.isFinite(n) ? fmtCount(n) : '--');
      }).catch(() => put('--'));
    } else {
      window.idy.dyCollections(0, 1).then((r) => {
        if (!r || !Array.isArray(r.items)) return put('--');
        put(`${r.items.length}${r.hasMore ? '+' : ''}`);
      }).catch(() => put('--'));
    }
  } else {
    if ($('#dyHomeBtn')) $('#dyHomeBtn').onclick = () => {
      if (!a.secUid) return toast('这位作者没有 SEC_UID');
      window.idy.openExternal('https://www.douyin.com/user/' + a.secUid);
    };
    $('#subBtn').onclick = async () => {
      const v = await window.idy.subAuthor(a.id).catch((e) => { toast('操作失败：' + e.message); return null; });
      if (v === null || !routeAlive(epoch)) return;
      toast(v ? '已订阅，首页会提示该作者新作品' : '已取消订阅');
      renderAuthor(id);
    };
    if ($('#secBtn')) $('#secBtn').onclick = async () => {
      const url = await askText('粘贴抖音主页链接', { placeholder: 'https://www.douyin.com/user/MS4wLjAB...', hint: '用来补 SEC_UID，补齐后才能拉取置顶与新作品' });
      if (!url) return;
      const r = await window.idy.dySetSec(a.id, url).catch((e) => ({ error: e.message }));
      if (!r || r.error) return toast(r && r.error ? r.error : '没识别到 SEC_UID');
      if (!routeAlive(epoch)) return;
      toast(`已定位账号，补到 ${r.tops || 0} 条置顶`);
      renderAuthor(id);
    };
    $('#dySyncOne').onclick = async () => {
      const btn = $('#dySyncOne');
      btn.textContent = '同步中…'; btn.disabled = true;
      try {
        const r = await window.idy.dySyncAuthor(a.id).catch((e) => ({ error: e.message }));
        if (r && r.error) return toast('同步失败：' + r.error);
        toast('抖音数据已同步（含置顶）');
        if (routeAlive(epoch)) renderAuthor(id);
      } finally {
        if (btn.isConnected) { btn.disabled = false; btn.textContent = '刷新抖音数据'; }
      }
    };
  }

  const body = $('#authorBody');
  let curFeed = null;
  const showWorks = () => {
    if (curFeed) { curFeed.destroy(); curFeed = null; feed = null; }
    $('#aTimeline').classList.remove('hidden');
    body.innerHTML = `<div class="vwrap" style="padding-right:${tl.length ? 34 : 0}px"><div class="vspace" id="vspace"><div class="vgrid" id="vgrid"></div></div></div>`;
    feed = new VirtualFeed(page, { authorId: a.id, sort: 'new' });
    curFeed = feed;
    markTl(0);
  };
  const showMixes = () => {
    if (curFeed) { curFeed.destroy(); curFeed = null; }
    if (feed) { feed.destroy(); feed = null; }
    $('#aTimeline').classList.add('hidden');
    body.innerHTML = a.mixes.length ? `<div class="mix-row" style="flex-wrap:wrap">${a.mixes.map((m) => `
      <div class="mix-card" data-mix="${m.id}" style="flex:0 0 220px"><div class="cover"><div class="ph">▤</div>
      <img src="${m.cover ? 'idy://thumb/' + m.id : ''}" onerror="this.style.display='none'"></div>
      <div class="mt">${esc(m.title)} · ${m.itemCount}</div></div>`).join('')}</div>` : `<div class="empty"><div class="big">▤</div>暂无合集</div>`;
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
  const tlByScroll = () => {
    const d = document.querySelector('#vgrid .card .date')?.textContent || '';
    const m = d.match(/^(\d{4})-(\d{2})/);
    if (!m) return;
    const i = tl.findIndex((t) => t.year === Number(m[1]) && t.month === Number(m[2]));
    if (i >= 0) markTl(i);
  };  if (window._tlScroll) page.removeEventListener('scroll', window._tlScroll);
  window._tlScroll = tlByScroll;
  page.addEventListener('scroll', tlByScroll, { passive: true });
  onLeave(() => { page.removeEventListener('scroll', tlByScroll); if (window._tlScroll === tlByScroll) window._tlScroll = null; });
  const markTop = () => {
    const d = document.querySelector('#vgrid .card .date')?.textContent || '';
    const m = d.match(/^(\d{4})-(\d{2})/);
    if (!m) return;
    const i = tl.findIndex((t) => t.year === Number(m[1]) && t.month === Number(m[2]));
    if (i >= 0) markTl(i);
  };
  $$('[data-tl]', page).forEach((el) => el.onclick = async () => {
    const t = tl[Number(el.dataset.tl)];
    if (!curFeed || !t) return;
    markTl(Number(el.dataset.tl));
    toast(`跳到 ${fmtYmd(t.ts)} 起的作品`);
    await curFeed.jumpToDate(t.year, t.month);
    markTop();
  });
  showWorks();
}

async function renderMix(id) {
  const epoch = ROUTE_EPOCH;
  const works = await window.idy.works({ mixId: id, limit: 200 }).catch(() => []);
  if (!routeAlive(epoch)) return;
  pageQueue = works.slice();
  $('#page').innerHTML = pageShell('合集', `${works.length} 条`, '', true) +
    `<div class="vwrap"><div class="grid">${works.map(cardHTML).join('')}</div></div>`;
}

let searchSeq = 0;
async function renderSearch(query, tab = 'all', authorId = null, authorName = '', opt = {}) {
  const seq = ++searchSeq;
  const epoch = ROUTE_EPOCH;
  HY = query;
  const sort = opt.sort || 'new';
  const only = opt.only || null;
  const page = $('#page');
  const kind = tab === 'video' ? 'video' : tab === 'album' ? 'album' : null;
  if (paged) { paged.destroy(); paged = null; }
  const res = await window.idy.search(query, { limit: 1, authorId: authorId || null, kind, sort, only })
    .catch((e) => ({ total: 0, items: [], authors: [], collections: [], error: e.message }));
  if (seq !== searchSeq || !routeAlive(epoch)) return;
  pageQueue = [];
  page.innerHTML = `<div class="search-page">
    <div class="page-back"><button class="btn sm ghost" onclick="goBack()">← 返回</button></div>
    <div class="search-head">“${esc(query)}” · ${authorId ? `仅在 <b>${esc(authorName || '该作者')}</b> 的作品中搜索 · ` : ''}找到 <b>${fmtCount(res.total || 0)}</b> 条作品${(res.authors || []).length ? `、${res.authors.length} 位作者` : ''}${res.error ? ' · ' + esc(res.error) : ''}${authorId ? ` <span class="tag-pill" data-scope-clear>× 取消限定</span>` : ''}</div>
    <div class="search-tabs">${[['all', '综合'], ['video', '视频'], ['album', '图集'], ...(authorId ? [] : [['author', '作者']])].map(([k, v]) => `<div class="t ${tab === k ? 'on' : ''}" data-stab="${k}">${v}</div>`).join('')}
      <span style="flex:1"></span>
      <select class="mini-sel" id="searchSort">
        ${[['new', '最新发布'], ['old', '最早发布'], ['like', '点赞最多'], ['size', '体积最大']].map(([k, v]) => `<option value="${k}" ${sort === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
    </div>
    ${tab === 'all' ? `<div class="chips" style="margin:4px 0 8px">
      ${[['', '全部'], ['fav', '已收藏'], ['watched', '看过'], ['pinned', '置顶']].map(([k, v]) => `<div class="chip ${(!only && !k) || only === k ? 'active' : ''}" data-sonly="${k}">${v}</div>`).join('')}
    </div>` : ''}
    ${tab === 'author' || tab === 'all' ? `<div class="author-list">${(res.authors || []).map((a) => `<div class="author-row-card" data-author="${a.id}">${avatarHTML(a.name, '', a.id)}<div><div style="font-weight:600">${esc(a.name)}</div><div class="muted" style="font-size:11px">${a.workCount} 作品</div></div></div>`).join('')}</div>` : ''}
    ${(res.collections || []).length && tab === 'all' ? `<div class="tag-row" style="margin:8px 0">${res.collections.map((c) => `<span class="tag-pill" data-col="${c.id}">⊞ ${esc(c.name)} ${c.count}</span>`).join('')}</div>` : ''}
    ${tab !== 'author' ? `<div class="grid" id="searchGrid"></div>` : ''}
  </div>`;
  $$('[data-stab]', page).forEach((t) => t.onclick = () => {
    // 只有「综合」页有筛选条；切到视频/图集时不能把看不见的筛选条件继续带着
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
      : `<div class="empty" style="grid-column:1/-1"><div class="big">⌕</div>没有匹配的作品${only ? '（当前有筛选条件）' : ''}</div>`),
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
      <div class="muted" style="font-size:12px">${me ? `抖音号：${esc(me.douyinId || '--')}${me.signature ? ' · ' + esc(me.signature.slice(0, 34)) : ''}` : (dy.loggedIn ? '抖音已登录' : '未登录 · 数据仅保存在本机')}</div></div></div>
    <div class="login-card">${avatarHTML('抖', '')}<div><div class="lc-t">${dy.loggedIn ? '抖音账号已登录' : '登录抖音，同步点赞 · 收藏 · 关注'}</div>
      <div class="lc-d">${dy.loggedIn ? '点赞/收藏/关注已可直接打开，数据实时取自抖音' : '扫码登录后可拉取自己的点赞、收藏、关注；不登录也能同步作者公开数据'}</div></div>
      ${dy.loggedIn ? `<button class="btn ghost" id="meLogout">退出登录</button><button class="btn" id="meLogin">重新登录</button>` : `<button class="btn" id="meLogin">登录</button>`}</div>
    <div class="stat-grid">
      ${me ? `<div class="stat-cell" data-dylist="liked"><b>${fmtCount(me.favoritingCount)}</b><span>我的喜欢</span></div>
      <div class="stat-cell" data-dylist="following"><b>${fmtCount(me.followingCount)}</b><span>关注</span></div>
      <div class="stat-cell"><b>${fmtCount(me.followerCount)}</b><span>粉丝</span></div>
      <div class="stat-cell" data-dylist="collections" id="dyColCell"><b>…</b><span>我的收藏</span></div>` : ''}
      <div class="stat-cell"><b>${fmtCount(hisTotal)}</b><span>观看过</span></div><div class="stat-cell"><b>${fmtCount(favsTotal)}</b><span>本地收藏</span></div>
      <div class="stat-cell"><b>${fmtCount(stats.works)}</b><span>本地视频</span></div><div class="stat-cell"><b>${fmtCount(stats.authors)}</b><span>作者</span></div></div>
    <div class="panel" style="margin-top:20px"><div class="panel-row"><span class="k">抖音数据同步</span><span class="v" id="dySyncVal">${dy.syncedAt ? '上次 ' + new Date(dy.syncedAt).toLocaleString() : '尚未同步'} · ${dy.authors} 位作者可用</span><button class="btn sm" id="meDySync">同步</button></div>
    <div class="panel-row"><span class="k">继续观看</span><span class="v">${his.length ? esc(his[0].title) : '暂无记录'}</span>${his.length ? `<button class="btn sm" data-work="${his[0].id}">继续</button>` : ''}</div>
    <div class="panel-row"><span class="k">最近收藏</span><span class="v">${favs.length ? esc(favs[0].title) : '暂无收藏'}</span>${favs.length ? `<button class="btn sm ghost" data-work="${favs[0].id}">查看</button>` : ''}</div></div>
  </div>`;
  $('#meLogin').onclick = async () => {
    const btn = $('#meLogin');
    btn.disabled = true; btn.textContent = '等待扫码…';
    toast('请在弹出的窗口扫码登录抖音');
    try {
      const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
      if (r.error) toast('登录失败：' + r.error);
      else toast(r.loggedIn ? `登录成功：${(r.user && r.user.nickname) || ''}` : (r.cancelled ? '已取消登录' : '未完成登录'));
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '登录'; }
    }
    if (!routeAlive(epoch)) return;   // 登录期间已切走，不要重绘当前页面
    if ($('#page')) renderRoute();
  };
  const lo = $('#meLogout');
  if (lo) lo.onclick = async () => {
    if (!confirm('退出抖音账号？本地素材、收藏和观看记录不受影响。')) return;
    await window.idy.dyLogout();
    toast('已退出抖音账号，本地数据不受影响');
    if (routeAlive(epoch)) renderRoute();
  };
  $$('[data-dylist]').forEach((c) => {
    c.style.cursor = 'pointer';
    c.onclick = () => { location.hash = '#/dy/' + c.dataset.dylist; };
  });
  const col = $('#dyColCell');
  if (col) window.idy.dyCollections(0, 20).then((r) => {
    if (!col.isConnected) return;
    const n = (r && r.items) ? r.items.length : 0;
    col.querySelector('b').textContent = n ? `${n}${r.hasMore ? '+' : ''}` : '0';
  }).catch(() => { if (col.isConnected) col.querySelector('b').textContent = '0'; });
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
    toast('已开始同步抖音数据，进度显示在上方');
    window.idy.dySync().then((r) => {
      if (!b.isConnected) return;
      b.disabled = false; b.textContent = '同步';
      if (r && r.error) toast('同步失败：' + r.error);
      refreshState();
    }).catch((e) => { if (b.isConnected) { b.disabled = false; b.textContent = '同步'; } toast('同步失败：' + e.message); });
  };
}

// 点赞/收藏里的一条：本地有就放本地文件，没有就用抖音播放地址在软件内直接播
async function openDyItem(it) {
  const awemeId = String((it && it.awemeId) || '').replace(/\D/g, '');
  if (!awemeId) return;
  const localId = await window.idy.dyLocalWork(awemeId).catch(() => null);
  if (localId) return openWork(localId);
  const noteUrl = 'https://www.douyin.com/' + (it.imageCount ? 'note/' : 'video/') + awemeId;
  if (!it.videoUrl) {
    window.idy.openExternal(noteUrl);
    return toast('这条还没有播放地址，已用浏览器打开');
  }
  playerQueue = [];
  openPlayer({
    id: 'dy:' + awemeId,
    kind: 'video',
    remote: true,
    media: it.videoUrl,
    author: it.nickname || '抖音',
    authorId: '',
    desc: it.desc || '',
    title: it.desc || '',
    createdAt: it.createTime || 0,
    likes: it.likes || 0,
    dyId: awemeId,
    absPath: '',
  });
}

async function renderDyList(kind) {
  const epoch = ROUTE_EPOCH;
  const title = { liked: '我的点赞', collections: '我的收藏', following: '我的关注' }[kind] || '抖音列表';
  const page = $('#page');
  const cacheKey = 'idy-dy-' + kind;
  const cached = (() => { try { return JSON.parse(localStorage.getItem(cacheKey) || '{}'); } catch { return {}; } })();
  const subHint = kind === 'following' ? '数据实时取自抖音（需登录）'
    : `数据实时取自抖音（需登录） · 直接存进「${kind === 'liked' ? '我的点赞' : '我的收藏'}」目录，图集连同原声一起落盘`;
  page.innerHTML = pageShell(title, subHint, '<span class="muted" id="dyListCount">加载中…</span>', true) +
    `<div class="pg" id="dyListBody"><div class="empty"><div class="big">…</div>正在拉取</div></div>`;
  const st = await window.idy.dyStatus().catch(() => ({ loggedIn: false }));
  if (!routeAlive(epoch)) return;
  if (!st.loggedIn) {
    if ((cached.items || []).length) {
      $('#dyListCount').textContent = `离线镜像 · ${cached.items.length} 条 · ${cached.at ? fmtDate(cached.at) : ''}`;
      $('#dyListBody').innerHTML = `<div class="grid">${cached.items.map((w) => `
        <div class="card" data-dyopen="${esc(w.awemeId || '')}">
          <div class="cover"><img src="${esc(w.coverUrl)}" loading="lazy" onerror="this.style.display='none'">
            <div class="cov-bot"><span class="lk">♥ ${fmtCount(w.likes || 0)}</span></div></div>
          <div class="card-info"><div class="card-desc">${esc(w.desc || '无文案')}</div>
          <div class="card-author"><span>${esc(w.nickname || '')}</span><span class="date">${fmtDate(w.createTime)}</span></div></div>
        </div>`).join('')}</div>`;
      $$('[data-dyopen]').forEach((el) => {
        el.onclick = () => openDyItem((cached.items || []).find((x) => String(x.awemeId) === el.dataset.dyopen) || { awemeId: el.dataset.dyopen });
      });
      return;
    }
    $('#dyListBody').innerHTML = `<div class="empty"><div class="big">🔒</div>需要先登录抖音<div style="margin-top:12px"><button class="btn" id="dyListLogin">登录</button></div></div>`;
    $('#dyListLogin').onclick = async () => {
      const btn = $('#dyListLogin');
      btn.disabled = true; btn.textContent = '等待扫码…';
      try {
        const r = await window.idy.dyLogin().catch((e) => ({ loggedIn: false, error: e.message }));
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
    const load = async (reset) => {
      const r = await window.idy.dyFollowing(offset, 40).catch(() => null);
      if (!routeAlive(epoch) || !$('#dyListBody')) return;
      const items = (r && r.items) || [];
      offset += items.length;
      total = (r && r.total) || total || offset;
      $('#dyListCount').textContent = `${fmtCount(total)} 位 · 已显示 ${offset}`;
      const html = items.map((u) => `
        <div class="author-row-card" data-sec="${esc(u.secUid || '')}">
          <span class="avatar" style="width:44px;height:44px"><img src="${esc(u.avatar)}" onerror="this.remove()">${esc((u.nickname || '?')[0])}</span>
          <div style="min-width:0;flex:1"><div style="font-weight:600">${esc(u.nickname)}</div>
          <div class="muted" style="font-size:11px">${fmtCount(u.followerCount)} 粉丝 · ${esc((u.signature || '').slice(0, 30) || '--')}</div></div>
          <button class="btn sm ghost">抖音打开</button></div>`).join('');
      if (reset) $('#dyListBody').innerHTML = `<div class="author-list" id="dyFollowList"></div>`;
      const box = $('#dyFollowList');
      if (!box) return;
      if (!items.length && !box.children.length) {
        box.innerHTML = `<div class="empty"><div class="big">◌</div>没有关注任何账号</div>`;
        return;
      }
      box.insertAdjacentHTML('beforeend', html);
      $$('.author-row-card[data-sec]', box).forEach((el) => {
        el.onclick = () => window.idy.openExternal('https://www.douyin.com/user/' + el.dataset.sec);
      });
      const more = $('#dyFollowMore');
      if (more) more.remove();
      if (!r || !r.hasMore) return;
      box.insertAdjacentHTML('beforeend', '<div style="padding:10px 0"><button class="btn ghost" id="dyFollowMore" style="width:100%">加载更多</button></div>');
      $('#dyFollowMore').onclick = (ev) => { ev.currentTarget.remove(); load(false); };
    };
    await load(true);
    return;
  }

  // 点赞 / 收藏：按 cursor 翻页，滑到底自动续，支持一键下载到本地
  // 下载落到 素材根/我的点赞/作者、素材根/我的收藏/作者，与扫描规则一致
  const dlGroup = kind === 'liked' ? '我的点赞' : '我的收藏';
  let cursor = 0, hasMore = true, busy = false, all = [];
  $('#dyListBody').innerHTML = '<div class="grid" id="dyGrid"></div>';
  const grid = $('#dyGrid');
  const updateDlAll = () => {
    const b = $('#dyDlAll');
    if (b && !b.disabled) b.textContent = `下载已加载的 ${all.length} 条`;
  };
  const append = (items) => {
    if (!items.length || !grid.isConnected) return;
    all = all.concat(items);
    updateDlAll();
    grid.insertAdjacentHTML('beforeend', items.map((w) => `
      <div class="card" data-dyopen="${esc(w.awemeId || '')}">
        <div class="cover">
          <img src="${esc(w.coverUrl)}" loading="lazy" onerror="this.style.display='none'">
          <div class="cov-top">${w.imageCount ? '<span class="badge album">图集</span>' : ''}</div>
          <div class="cov-bot"><span class="lk">♥ ${fmtCount(w.likes || 0)}</span></div></div>
        <div class="card-info"><div class="card-desc">${esc(w.desc || '无文案')}</div>
        <div class="card-author"><span>${esc(w.nickname || '')}</span><span class="date">${fmtDate(w.createTime)}</span>
          <button class="btn sm ghost" data-dydl="${esc(w.awemeId || '')}" style="margin-left:auto">下载</button></div></div>
      </div>`).join(''));
  };
  const load = async () => {
    if (busy || !hasMore) return;
    busy = true;
    try {
      const r = kind === 'liked'
        ? await window.idy.dyLiked(cursor, 30).catch(() => null)
        : await window.idy.dyCollections(cursor, 30).catch(() => null);
      if (!grid.isConnected) return;
      const items = (r && r.items) || [];
      append(items);
      cursor = (r && r.cursor) || cursor + items.length;
      hasMore = !!(r && r.hasMore) && items.length > 0;
      $('#dyListCount').textContent = `已加载 ${all.length} 条${hasMore ? ' · 继续下滑加载更多' : ''}`;
      try { localStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), items: all.slice(-80) })); } catch { }
      if (!items.length && !all.length) {
        grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="big">◌</div>${kind === 'liked' ? '还没有点赞的作品' : '还没有收藏的作品'}</div>`;
      }
    } finally { busy = false; }
  };
  await load();
  if (!routeAlive(epoch)) return;
  if (window.__idyDyScroll) window.__idyDyScroll.page.removeEventListener('scroll', window.__idyDyScroll.fn);
  const dyScroll = () => {
    if (!grid.isConnected) return;
    const near = $('#page').scrollHeight - $('#page').scrollTop - $('#page').clientHeight < 700;
    if (near) load();
  };
  $('#page').addEventListener('scroll', dyScroll, { passive: true });
  window.__idyDyScroll = { page: $('#page'), fn: dyScroll };
  $('#dyGrid').onclick = async (e) => {
    const dl = e.target.closest('[data-dydl]');
    if (dl) {
      e.preventDefault(); e.stopPropagation();
      const it = all.find((x) => String(x.awemeId) === dl.dataset.dydl);
      if (!it) return;
      dl.disabled = true; dl.textContent = '下载中';
      try {
        const r = await window.idy.dyDownload([it], dlGroup).catch((e) => ({ ok: false, error: e.message }));
        toast(r && r.okCount ? '已下载到素材根' : '下载失败：' + ((r && (r.failures && r.failures[0] && r.failures[0].reason || r.error)) || ''));
      } finally { dl.disabled = false; dl.textContent = '下载'; }
      return;
    }
    const card = e.target.closest('[data-dyopen]');
    if (card) openDyItem(all.find((x) => String(x.awemeId) === card.dataset.dyopen) || { awemeId: card.dataset.dyopen });
  };
  const bar = document.createElement('div');
  bar.style.cssText = 'padding:12px 0;display:flex;gap:8px';
  bar.innerHTML = '<button class="btn ghost" id="dyDlAll">下载已加载的 ' + all.length + ' 条</button>';
  grid.after(bar);
  $('#dyDlAll').onclick = async () => {
    if (!all.length) return;
    const b = $('#dyDlAll');
    b.disabled = true; b.textContent = '下载中…（可到任务中心看进度）';
    try {
      const r = await window.idy.dyDownload(all, dlGroup).catch((e) => ({ ok: false, error: e.message }));
      toast(r.ok ? `成功 ${r.okCount} 条，失败 ${r.fail}` : '下载失败：' + (r.error || ''));
    } finally { b.disabled = false; b.textContent = `下载已加载的 ${all.length} 条`; }
  };
}

/* ---------- 附加功能：搜索用户/作品、关注/粉丝、采集评论、导出项目、Cookie 信息 ---------- */
async function renderExtra() {
  const page = $('#page');
  page.innerHTML = pageShell('附加功能', '搜索用户与作品 · 关注/粉丝列表 · 采集评论 · 导出项目列表 · 查看抖音账号与 Cookie', '', true) + `
  <div class="pg ex-grid">
    <div class="panel ex-card">
      <div class="panel-hd"><b>搜索用户</b><span class="muted">按昵称/关键词搜索抖音用户，可一键加入采集列表</span></div>
      <div class="ex-row"><input id="exUserKw" class="ipt" placeholder="输入用户昵称 / 关键词"><button class="btn sm" id="exUserBtn">搜索用户</button></div>
      <div id="exUserRes" class="ex-res"><div class="muted">未搜索</div></div>
    </div>
    <div class="panel ex-card">
      <div class="panel-hd"><b>搜索作品</b><span class="muted">按关键词搜索作品，可复制链接或直接采集</span></div>
      <div class="ex-row"><input id="exWorkKw" class="ipt" placeholder="输入作品关键词"><button class="btn sm" id="exWorkBtn">搜索作品</button></div>
      <div id="exWorkRes" class="ex-res"><div class="muted">未搜索</div></div>
    </div>
    <div class="panel ex-card">
      <div class="panel-hd"><b>关注 / 粉丝列表</b><span class="muted">输入用户 SEC_UID 或主页链接后获取（通常需要先登录）</span></div>
      <div class="ex-row"><input id="exRelTarget" class="ipt" placeholder="用户主页链接 / SEC_UID"><button class="btn sm" id="exFollowingBtn">获取关注列表</button><button class="btn sm ghost" id="exFansBtn">获取粉丝列表</button></div>
      <div id="exRelRes" class="ex-res"><div class="muted">未获取</div></div>
    </div>
    <div class="panel ex-card">
      <div class="panel-hd"><b>采集评论</b><span class="muted">输入作品 ID 或作品链接，拉取评论（本地已有作品会同步入库）</span></div>
      <div class="ex-row"><input id="exCmtTarget" class="ipt" placeholder="作品 ID / 作品链接"><select id="exCmtPages" class="ipt"><option value="1">1 页</option><option value="3" selected>3 页</option><option value="5">5 页</option><option value="10">10 页</option></select><button class="btn sm" id="exCmtBtn">采集评论</button><button class="btn sm ghost" id="exCmtExport" disabled>导出结果</button></div>
      <div id="exCmtRes" class="ex-res"><div class="muted">未采集</div></div>
    </div>
    <div class="panel ex-card">
      <div class="panel-hd"><b>导出采集项目列表</b><span class="muted">把当前数据库采集列表导出为 Excel(CSV) / 文本 / JSON</span></div>
      <div class="ex-row"><button class="btn sm" id="exExpCsv">导出到 Excel 表格(CSV)</button><button class="btn sm ghost" id="exExpTxt">导出到文本文件(TXT)</button><button class="btn sm ghost" id="exExpJson">导出 JSON</button></div>
      <div class="ex-res"><div class="muted">只导出未移除的作者（含名称 / 自定义名 / SEC_UID / 目录 / 作品数 / 屏蔽状态）</div></div>
    </div>
    <div class="panel ex-card">
      <div class="panel-hd"><b>抖音账号与 Cookie</b><span class="muted">查看当前登录态、用户信息与 Cookie 概况</span></div>
      <div class="ex-row"><button class="btn sm" id="exSessRefresh">刷新</button><button class="btn sm ghost" id="exCookieCopy">复制 Cookie</button><button class="btn sm ghost" id="exGoLogin">去登录设置</button></div>
      <div id="exSessRes" class="ex-res"><div class="muted">加载中…</div></div>
    </div>
  </div>`;

  const fmtTs = (ms) => ms ? new Date(ms).toLocaleString() : '会话结束';
  const $btn = (id) => $('#' + id);
  const busy = async (btn, fn) => {
    if (!btn) return;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '处理中…';
    try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; }
  };
  // —— 搜索用户 ——
  let exUsers = [];
  const paintExUsers = () => {
    const box = $('#exUserRes');
    if (!box) return;
    if (!exUsers.length) { box.innerHTML = '<div class="muted">没有搜到用户</div>'; return; }
    box.innerHTML = exUsers.map((u, i) => `<div class="ex-item">
      ${u.avatar ? `<span class="avatar" style="width:34px;height:34px"><img src="${esc(u.avatar)}" onerror="this.remove()"></span>` : ''}
      <div class="ex-main"><div class="ex-t">${esc(u.nickname || '（无昵称）')}</div>
        <div class="ex-s">粉丝 ${fmtCount(u.followerCount || 0)} · 作品 ${fmtCount(u.workCount || 0)} · ${esc(u.secUid || '')}</div></div>
      <button class="btn sm ghost" data-exadd="${i}">加入采集</button></div>`).join('');
    $$('#exUserRes [data-exadd]').forEach((b) => b.onclick = async () => {
      const u = exUsers[Number(b.dataset.exadd)];
      if (!u) return;
      await busy(b, async () => {
        const r = await window.idy.collectAuthorAdd({ text: u.secUid }).catch((e) => ({ ok: false, error: e.message }));
        if (!r || !r.ok) return toast('添加失败：' + ((r && r.error) || ''));
        if (r.added) toast(`已加入采集列表：${u.nickname}`);
        else if (r.restored) toast(`已恢复作者：${u.nickname}`);
        else if (r.existing) toast('已在采集列表里');
        else toast(`添加失败：${(r.errors && r.errors[0]) || '未知原因'}`);
      });
    });
  };
  $btn('exUserBtn').onclick = async () => {
    const kw = $('#exUserKw').value.trim();
    if (!kw) return toast('先输入关键词');
    await busy($btn('exUserBtn'), async () => {
      $('#exUserRes').innerHTML = '<div class="muted">搜索中…（需要打开抖音页面，可能要 10 秒左右）</div>';
      exUsers = (await window.idy.extraSearchUsers(kw).catch(() => [])) || [];
      paintExUsers();
    });
  };
  $('#exUserKw').onkeydown = (e) => { if (e.key === 'Enter') $btn('exUserBtn').click(); };

  // —— 搜索作品 ——
  let exWorks = [];
  const paintExWorks = () => {
    const box = $('#exWorkRes');
    if (!box) return;
    if (!exWorks.length) { box.innerHTML = '<div class="muted">没有搜到作品</div>'; return; }
    box.innerHTML = exWorks.map((w, i) => {
      const url = 'https://www.douyin.com/' + (w.imageCount ? 'note/' : 'video/') + w.awemeId;
      return `<div class="ex-item"><div class="ex-main"><div class="ex-t">${esc(w.desc || `（作品 ${w.awemeId}）`)}</div>
        <div class="ex-s">${esc(w.author || '')} · ♥ ${fmtCount(w.likes || 0)} · ID ${esc(w.awemeId || '')}</div></div>
        <button class="btn sm ghost" data-excopy="${i}">复制链接</button>
        <button class="btn sm ghost" data-exdl="${i}">采集作品</button>
        <button class="btn sm ghost" data-exopen="${i}">打开网页</button></div>`;
    }).join('');
    $$('#exWorkRes [data-excopy]').forEach((b) => b.onclick = () => {
      const w = exWorks[Number(b.dataset.excopy)];
      if (w) copyText('https://www.douyin.com/' + (w.imageCount ? 'note/' : 'video/') + w.awemeId, '已复制作品链接');
    });
    $$('#exWorkRes [data-exopen]').forEach((b) => b.onclick = () => {
      const w = exWorks[Number(b.dataset.exopen)];
      if (w) window.idy.openExternal('https://www.douyin.com/' + (w.imageCount ? 'note/' : 'video/') + w.awemeId);
    });
    $$('#exWorkRes [data-exdl]').forEach((b) => b.onclick = () => busy(b, async () => {
      const w = exWorks[Number(b.dataset.exdl)];
      if (!w) return;
      const url = 'https://www.douyin.com/' + (w.imageCount ? 'note/' : 'video/') + w.awemeId;
      const r = await window.idy.dyCollect({ links: [url] }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('采集失败：' + ((r && r.error) || ''));
      toast(`采集完成：下载 ${r.downloaded} · 跳过 ${r.skipped} · 失败 ${r.failed}`);
    }));
  };
  $btn('exWorkBtn').onclick = async () => {
    const kw = $('#exWorkKw').value.trim();
    if (!kw) return toast('先输入关键词');
    await busy($btn('exWorkBtn'), async () => {
      $('#exWorkRes').innerHTML = '<div class="muted">搜索中…</div>';
      const r = await window.idy.extraSearchWorks(kw).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) { $('#exWorkRes').innerHTML = `<div class="muted">${esc((r && r.error) || '搜索失败')}</div>`; return; }
      exWorks = r.items || [];
      paintExWorks();
    });
  };
  $('#exWorkKw').onkeydown = (e) => { if (e.key === 'Enter') $btn('exWorkBtn').click(); };

  // —— 关注 / 粉丝列表 ——
  let exRel = { kind: '', secUid: '', next: 0, items: [], total: 0, hasMore: false };
  const paintExRel = () => {
    const box = $('#exRelRes');
    if (!exRel.items.length) { box.innerHTML = '<div class="muted">没有拿到数据（可能是未登录或对方隐藏了列表）</div>'; return; }
    box.innerHTML = `<div class="muted" style="padding:0 0 6px">${exRel.kind === 'fans' ? '粉丝' : '关注'} 共 ${fmtCount(exRel.total)} 位 · 已加载 ${exRel.items.length}</div>` +
      exRel.items.map((u, i) => `<div class="ex-item">
        ${u.avatar ? `<span class="avatar" style="width:32px;height:32px"><img src="${esc(u.avatar)}" onerror="this.remove()"></span>` : ''}
        <div class="ex-main"><div class="ex-t">${esc(u.nickname || '（无昵称）')}</div><div class="ex-s">粉丝 ${fmtCount(u.followerCount || 0)} · 作品 ${fmtCount(u.workCount || 0)} · ${esc(u.secUid || '')}</div></div>
        <button class="btn sm ghost" data-reladd="${i}">加入采集</button></div>`).join('') +
      (exRel.hasMore ? '<div style="padding:8px 0"><button class="btn sm ghost" id="exRelMore">加载更多</button></div>' : '');
    const more = $('#exRelMore');
    if (more) more.onclick = () => loadRel(true);
    $$('#exRelRes [data-reladd]').forEach((b) => b.onclick = () => busy(b, async () => {
      const u = exRel.items[Number(b.dataset.reladd)];
      if (!u || !u.secUid) return;
      const r = await window.idy.collectAuthorAdd({ text: u.secUid }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('添加失败：' + ((r && r.error) || ''));
      toast(r.added ? `已加入采集列表：${u.nickname}` : r.restored ? `已恢复作者：${u.nickname}` : r.existing ? '已在采集列表里' : '添加失败：' + ((r.errors && r.errors[0]) || ''));
    }));
  };
  const loadRel = async (more) => {
    if (!exRel.kind) return;
    if (!more) { exRel.items = []; exRel.next = 0; $('#exRelRes').innerHTML = '<div class="muted">获取中…</div>'; }
    const r = await window.idy.extraRelation({ kind: exRel.kind, target: exRel.target || exRel.secUid, offset: exRel.next }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (!more) $('#exRelRes').innerHTML = `<div class="muted">${esc((r && r.error) || '获取失败')}</div>`; else toast('加载失败：' + ((r && r.error) || '')); return; }
    exRel.secUid = r.secUid; exRel.target = r.secUid;
    exRel.items = more ? exRel.items.concat(r.items || []) : (r.items || []);
    exRel.next = (Number(r.offset) || 0) + 20;
    exRel.total = r.total || 0; exRel.hasMore = !!r.hasMore;
    paintExRel();
  };
  const startRel = (kind) => busy(kind === 'fans' ? $btn('exFansBtn') : $btn('exFollowingBtn'), async () => {
    const target = $('#exRelTarget').value.trim();
    if (!target) return toast('先输入用户主页链接或 SEC_UID');
    exRel = { kind, secUid: '', target, next: 0, items: [], total: 0, hasMore: false };
    await loadRel(false);
  });
  $btn('exFollowingBtn').onclick = () => startRel('following');
  $btn('exFansBtn').onclick = () => startRel('fans');

  // —— 采集评论 ——
  let exCmt = { awemeId: '', items: [] };
  $btn('exCmtBtn').onclick = () => busy($btn('exCmtBtn'), async () => {
    const target = $('#exCmtTarget').value.trim();
    if (!target) return toast('先输入作品 ID 或作品链接');
    $('#exCmtRes').innerHTML = '<div class="muted">拉取中…</div>';
    const pages = Number($('#exCmtPages').value) || 3;
    const r = await window.idy.extraComments({ target, pages }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { $('#exCmtRes').innerHTML = `<div class="muted">${esc((r && r.error) || '采集失败')}</div>`; $btn('exCmtExport').disabled = true; return; }
    exCmt = { awemeId: r.awemeId, items: r.items || [] };
    $btn('exCmtExport').disabled = !exCmt.items.length;
    const head = `<div class="muted" style="padding:0 0 6px">作品 ${esc(r.awemeId)} · 共 ${fmtCount(r.total || exCmt.items.length)} 条评论 · 已取 ${exCmt.items.length} 条${r.saved ? ` · 已入库 ${r.saved} 条` : ''}</div>`;
    $('#exCmtRes').innerHTML = head + (exCmt.items.length
      ? exCmt.items.map((c) => `<div class="ex-item"><div class="ex-main"><div class="ex-t">${esc(c.user || '匿名')}：${esc(c.text || '')}</div><div class="ex-s">♥ ${fmtCount(c.likes || 0)} · 回复 ${fmtCount(c.replies || 0)} · ${c.at ? fmtTs(c.at) : ''}</div></div></div>`).join('')
      : '<div class="muted">没有评论</div>');
  });
  $btn('exCmtExport').onclick = async () => {
    if (!exCmt.items.length) return toast('先采集评论');
    const text = exCmt.items.map((c, i) => `${i + 1}. [${c.likes || 0}赞] ${c.user || '匿名'}：${c.text || ''}`).join('\r\n');
    const r = await window.idy.extraSaveText({ name: `IDY-评论-${exCmt.awemeId}.txt`, title: '导出评论', text }).catch((e) => ({ ok: false, error: e.message }));
    if (r && r.ok) toast(`已导出 ${exCmt.items.length} 条评论 → ${r.path}`);
    else if (r && !r.canceled) toast('导出失败：' + ((r && r.error) || ''));
  };

  // —— 导出采集项目列表 ——
  const doExport = async (format) => {
    const r = await window.idy.collectExportList({ format }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { if (r && r.canceled) return; toast('导出失败：' + ((r && r.error) || '')); return; }
    toast(`已导出 ${r.count} 个项目 → ${r.path}`);
  };
  $btn('exExpCsv').onclick = () => doExport('csv');
  $btn('exExpTxt').onclick = () => doExport('txt');
  $btn('exExpJson').onclick = () => doExport('json');

  // —— 抖音账号与 Cookie ——
  let exSession = null;
  const loadSession = async () => {
    if (!$('#exSessRes')) return;
    const r = await window.idy.extraSession().catch((e) => ({ error: e.message }));
    if (!$('#exSessRes')) return;   // 读取期间已离开页面
    exSession = r;
    if (!r || r.error) { $('#exSessRes').innerHTML = `<div class="muted">读取失败：${esc((r && r.error) || '')}</div>`; return; }
    const self = r.self;
    const info = self
      ? `<div class="ex-kv"><span>昵称</span><b>${esc(self.nickname || '')}</b></div>
         <div class="ex-kv"><span>抖音号</span><b>${esc(self.douyinId || '—')}</b></div>
         <div class="ex-kv"><span>UID</span><b>${esc(self.uid || '—')}</b></div>
         <div class="ex-kv"><span>SEC_UID</span><b class="ex-break">${esc(self.secUid || '—')}</b></div>
         <div class="ex-kv"><span>粉丝 / 关注 / 作品</span><b>${fmtCount(self.followerCount || 0)} / ${fmtCount(self.followingCount || 0)} / ${fmtCount(self.workCount || 0)}</b></div>`
      : '<div class="muted" style="padding:4px 0">未拿到用户资料（可能未登录，或登录态已过期，请重新登录抖音）</div>';
    const ck = (r.cookies || []).slice(0, 60).map((c) => `<div class="ex-kv"><span>${esc(c.name)}</span><b>${c.expires ? fmtTs(c.expires) : '会话结束'}${c.httpOnly ? ' · HttpOnly' : ''}</b></div>`).join('');
    $('#exSessRes').innerHTML = `<div class="ex-kv"><span>登录状态</span><b>${r.loggedIn ? '<span class="pill ok">已登录</span>' : '<span class="pill bad">未登录</span>'}</b></div>
      ${info}
      <div class="ex-kv"><span>Cookie 数量</span><b>${r.cookieCount || 0} 条（仅显示名称与有效期）</b></div>
      ${ck ? `<details class="ex-cks"><summary>展开 Cookie 列表（${(r.cookies || []).length}）</summary><div class="ex-cklist">${ck}</div></details>` : ''}`;
  };
  $btn('exSessRefresh').onclick = () => busy($btn('exSessRefresh'), loadSession);
  $btn('exCookieCopy').onclick = () => busy($btn('exCookieCopy'), async () => {
    const r = await window.idy.extraCookieText().catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok || !r.text) return toast('没有可复制的 Cookie' + (r && r.error ? '：' + r.error : ''));
    copyText(r.text, `已复制 ${r.count} 条 Cookie（注意保密，勿发给他人）`);
  });
  $btn('exGoLogin').onclick = () => { settingsSec = 'dy'; location.hash = '#/settings'; };
  loadSession();
}

/* ---------- 作者项目管理（对应旧工具“项目管理”独立窗口） ---------- */
async function renderProjects() {
  const epoch = ROUTE_EPOCH;
  const page = $('#page');
  page.innerHTML = pageShell('作者项目管理', '新增 / 修改 / 删除 / 彻底删除项目 / 暂时屏蔽 / 迁移目录 / 更新原始昵称 / 查重', '', true) + `
  <div class="pg">
    <div class="panel pj-card">
      <div class="pj-add-hd">
        <span>请在下方文本框输入支持的链接再点击“新增项目”按钮：</span>
        <span class="pj-cats"><b>主链接添加项目：</b>
          <label><input id="pjCatAuthor" type="checkbox" checked> 作者作品</label>
          <label class="off" title="IDY 当前版本不含直播录制模块"><input id="pjCatLive" type="checkbox" disabled> 直播录制</label>
          <label><input id="pjCatLike" type="checkbox"> 喜欢作品</label>
          <label><input id="pjCatFav" type="checkbox"> 收藏作品</label>
        </span>
      </div>
      <textarea id="pjLinks" class="collect-input pj-links" rows="4" spellcheck="false" placeholder="每行一个：作者主页链接 / v.douyin 短链 / SEC_UID，可用 链接|自定义名称&#10;勾选「喜欢作品 / 收藏作品」时无需链接，会创建对应虚拟分组项目"></textarea>
      <div class="pj-actions">
        <button class="btn sm" id="pjAddBtn">新增项目</button>
        <button class="btn sm ghost" id="pjBackBtn">返回主界面</button>
        <button class="btn sm ghost" id="pjImportDbBtn">导入其他数据库</button>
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
      <button class="btn sm ghost" data-pjop="clear">清除标记</button>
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
  const catOf = (a) => (a.group ? (a.group === '我的点赞' ? '喜欢作品' : '收藏作品') : '作者作品');
  const origName = (a) => a.dyName || a.name || '';
  const statusOf = (a) => {
    if (a.hidden) return ['deleted', '已删除'];
    if (a.group) return ['group', '虚拟分组'];
    if (a.blocked) return ['blocked', '已屏蔽'];
    if (!a.secUid) return ['nosec', '缺 SEC_UID'];
    if (a.status === 'running') return ['running', `采集中 第 ${a.page || 1} 页`];
    if (a.status === 'wait') return ['wait', '等待采集'];
    if (a.status === 'done') return ['done', a.fresh ? `采集完成 新采 ${a.fresh}` : '采集完成'];
    if (a.status === 'fail') return ['fail', '采集失败'];
    return ['need', '需采集'];
  };
  const sRank = { running: 0, wait: 1, need: 2, fail: 3, done: 4, nosec: 5, blocked: 6, group: 7, deleted: 8 };
  const cRank = { 作者作品: 0, 喜欢作品: 1, 收藏作品: 2 };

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
        <td data-cell="orig" title="双击跳转抖音主页">${esc(origName(a))}</td>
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

  // —— 双击单元格操作（对应旧工具底部提示） ——
  $('#pjBody').addEventListener('dblclick', async (e) => {
    const td = e.target.closest('td[data-cell]');
    if (!td) return;
    const tr = td.closest('tr');
    const a = pjItems.find((x) => x.id === tr.dataset.id);
    if (!a) return;
    const cell = td.dataset.cell;
    if (cell === 'seq') {
      $('#pjState').textContent = `正在更新「${a.name}」原始昵称…`;
      const r = await window.idy.projectsRefreshOriginal([a.id]).catch((err) => ({ ok: false, error: err.message }));
      $('#pjState').textContent = '';
      toast(r && r.ok ? (r.updated ? `已更新原始昵称：${a.name}` : `更新失败：${(r.errors && r.errors[0]) || '未知原因'}`) : '更新失败');
      await refreshProjects();
    } else if (cell === 'cat') {
      if (a.group) return toast(`${catOf(a)}（${a.name}）· 虚拟分组 · 本地 ${a.workCount || 0} 条`);
      location.hash = '#/author/' + encodeURIComponent(a.id);
    } else if (cell === 'alias') {
      const v = await askText(`修改自定义名称（原名称：${a.name}）`, { value: a.alias || '', placeholder: '留空则显示原名称', hint: '只影响显示，不改磁盘目录和原名称' });
      if (v === null) return;
      const r = await window.idy.collectAuthorEdit(a.id, { alias: String(v).trim() }).catch((err) => ({ ok: false, error: err.message }));
      if (!r || !r.ok) return toast('修改失败：' + ((r && r.error) || ''));
      toast('已保存自定义名称');
      await refreshProjects();
    } else if (cell === 'orig') {
      if (!a.secUid) return toast('该项目没有 SEC_UID，无法打开抖音主页');
      window.idy.openExternal('https://www.douyin.com/user/' + a.secUid);
    } else if (cell === 'dir') {
      if (a.group) return toast('虚拟分组项目不能修改保存位置');
      if (a.hidden) return toast('已删除项目不能修改保存位置');
      const cur = a.absDir || a.dirRel || a.name;
      const v = await askText(`修改保存位置（「${a.name}」）`, { value: cur, placeholder: '素材根目录下的目录名', hint: '会同时重命名磁盘目录并更新作者/作品索引，目录名不能含 \\ / : * ? " < > |' });
      if (v === null || String(v).trim() === cur) return;
      const r = await window.idy.projectsRenameDir(a.id, String(v).trim()).catch((err) => ({ ok: false, error: err.message }));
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
    const cats = [];
    if ($('#pjCatAuthor').checked) cats.push('author');
    if ($('#pjCatLike').checked) cats.push('like');
    if ($('#pjCatFav').checked) cats.push('fav');
    if (!cats.length) return toast('至少勾选一个项目类别（作者作品 / 喜欢作品 / 收藏作品）');
    const text = $('#pjLinks').value.trim();
    if (cats.length === 1 && cats[0] === 'author' && !text) return toast('请粘贴作者主页链接 / 分享链接 / SEC_UID');
    const btn = $('#pjAddBtn');
    const old = btn.textContent; btn.disabled = true; btn.textContent = '新增中…';
    const r = await window.idy.projectsAdd({ text, cats }).catch((e) => ({ ok: false, error: e.message }));
    btn.disabled = false; btn.textContent = old;
    if (!r || !r.ok) { toast('新增失败：' + ((r && r.error) || '未知错误')); return; }
    const parts = [];
    if (r.added) parts.push(`新增 ${r.added}`);
    if (r.existing) parts.push(`已存在 ${r.existing}`);
    if (r.restored) parts.push(`恢复 ${r.restored}`);
    if (r.failed) parts.push(`失败 ${r.failed}`);
    $('#pjAddSum').textContent = `上次结果：${parts.join(' · ') || '没有变化'}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`;
    toast(`新增项目完成：${parts.join(' · ') || '没有变化'}`);
    if (r.added && cats.includes('author')) $('#pjLinks').value = '';
    await refreshProjects();
  };
  $('#pjImportDbBtn').onclick = async () => {
    const btn = $('#pjImportDbBtn');
    const old = btn.textContent; btn.disabled = true; btn.textContent = '导入中…';
    const r = await window.idy.projectsImportDatabase().catch((e) => ({ ok: false, error: e.message }));
    btn.disabled = false; btn.textContent = old;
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
      if (!r || !r.ok) return toast('查重失败：' + ((r && r.error) || ''));
      pjDupIds = new Set(); const box = $('#pjDupBox');
      if (!r.groups.length) { box.classList.add('hidden'); box.innerHTML = ''; paint(); return toast('没有发现名称 / 位置 / SEC_UID 重复的项目'); }
      for (const g of r.groups) for (const it of g.items) pjDupIds.add(it.id);
      box.innerHTML = `<div class="pj-dup-hd">发现 ${r.groups.length} 组重复</div>` + r.groups.map((g) => `<div class="pj-dup-line"><span class="pill bad">${esc(g.type)}</span><b>${esc(g.key)}</b><span class="muted">${g.items.map((x) => `${esc(x.name)}（${esc(x.dir)}）`).join('　|　')}</span></div>`).join('');
      box.classList.remove('hidden');
      paint();
      toast(`发现 ${r.groups.length} 组重复，已高亮标出`);
      return;
    }
    if (!ids.length) return toast('先勾选项目');
    if (op === 'del') {
      if (collectRunningGuard()) return;
      if (!confirm(`删除选中的 ${ids.length} 个采集项目？\n\n· 只是移出采集列表，今后不再自动采集\n· 已有作品不会进回收站，仍可在首页、搜索和作者页正常查看\n· 勾选“显示已删除”后可双击工作状态恢复采集`)) return;
      let ok = 0;
      for (const id of ids) { const r = await window.idy.collectAuthorDelete(id).catch(() => null); if (r && r.ok) ok++; }
      toast(`已移出采集列表 ${ok} 个项目，本地作品保留`);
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
      toast(allBlocked ? `已取消屏蔽 ${ok} 个项目（恢复采集）` : `已屏蔽 ${ok} 个项目（暂停采集，保留作品）`);
      await refreshProjects();
    } else if (op === 'refresh') {
      const good = items.filter((a) => !a.group);
      if (!good.length) return toast('先勾选要更新原始名称的项目');
      $('#pjState').textContent = `正在更新 ${good.length} 个项目的原始昵称…`;
      const r = await window.idy.projectsRefreshOriginal(good.map((a) => a.id)).catch((e) => ({ ok: false, error: e.message }));
      $('#pjState').textContent = '';
      if (!r || !r.ok) return toast('更新失败：' + ((r && r.error) || ''));
      toast(`更新原始名称完成：成功 ${r.updated} · 失败 ${r.failed}${r.errors && r.errors.length ? '｜' + r.errors[0] : ''}`);
      await refreshProjects();
    } else if (op === 'purge') {
      if (collectRunningGuard()) return;
      if (!confirm(`彻底删除选中的 ${ids.length} 个采集项目？\n\n· 只从采集列表和项目管理列表移除，不再自动/批量采集\n· 不删除磁盘文件、作品索引和作者资料\n· 作品仍可在首页、搜索、作者页、收藏和历史正常查看，关注页也保留该作者\n· 列表中不再显示；如需恢复采集，请重新添加作者链接/SEC_UID`)) return;
      const r = await window.idy.projectsPurge(ids, false).catch((e) => ({ ok: false, error: e.message }));
      if (!r || !r.ok) return toast('彻底删除项目失败：' + ((r && r.error) || ''));
      toast(`已从采集列表彻底移除 ${r.removed} 个项目，作品和关注页均保留${r.failed ? `，失败 ${r.failed}：${r.errors[0] || ''}` : ''}`);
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

