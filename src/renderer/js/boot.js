'use strict';

// 扫描进度条、B站事件、拖入导入、启动引导
// 由 app.js 按原顺序拆出，加载顺序不可调换（见 index.html）。
function hideScanBar() {
  const bar = $('#scanBar');
  if (bar) bar.classList.add('hidden');
  const cb = $('#scanCancelBtn');
  if (cb) cb.classList.add('hidden');
  const v = $('#scanProgVal');
  if (v) v.textContent = '空闲';
}
function showScanBar(p) {
  const bar = $('#scanBar');
  if (!bar) return;
  const running = p && !['done', 'error'].includes(p.phase);
  bar.classList.toggle('hidden', !running);
  if (!running) return;
  // 目录遍历结束后还有「写库 / 整理UP主资料」两段，进度条不能停在 100% 让人以为卡死
  if (p.phase === 'backfill') {
    $('#scanText').textContent = `整理UP主资料 ${p.authors || 0} 位…`;
    $('#scanFill').style.width = '100%';
    const v0 = $('#scanProgVal');
    if (v0) v0.textContent = `整理UP主资料 ${p.authors || 0} 位…`;
    return;
  }
  const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
  const label = p.phase === 'write' ? '写入索引' : '扫描';
  $('#scanText').textContent = p.phase === 'write'
    ? `${label} ${pct}%（${p.done || 0}/${p.total || 0}）`
    : `${p.current ? p.current + ' · ' : ''}${label} ${pct}%`;
  $('#scanFill').style.width = pct + '%';
  const v = $('#scanProgVal');
  if (v) v.textContent = `${label}中 ${pct}%${p.current && p.phase !== 'write' ? ' · ' + p.current : ''}`;
  const cb = $('#scanCancelBtn');
  if (cb) cb.classList.remove('hidden');
}
$('#scanStopBtn').onclick = async () => { await window.idy.scanCancel(); toast('已请求取消，处理完当前UP主即停'); };
if (window.idy.onTrayNav) window.idy.onTrayNav((route) => { if (typeof route === 'string' && route.startsWith('#/')) location.hash = route; });

// 采集结束汇总弹窗（完成或手动停止都弹，必须手动确认，不自动消失）
function showCollectDone(s) {
  const m = $('#collectDoneModal');
  if (!m || !s) return;
  const esc = (v) => String(v === undefined || v === null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const a = s.authors || {};
  const total = Number(a.total || 0), ok = Number(a.ok || 0), fail = Number(a.fail || 0), stopped = Number(a.stopped || 0);
  $('#collectDoneTitle').textContent = s.riskAbort ? '已触发风控保护并停止' : (s.stopped ? '采集已停止' : (s.error ? '采集异常结束' : '采集完成'));
  const parts = [];
  if (s.riskAbort) {
    parts.push(`<div style="margin-bottom:8px;color:var(--bad,#ef5b5b);font-weight:600">连续多位UP主被B站限流或要求验证，已自动熔断，避免继续消耗当前登录态。</div>`);
    if (s.riskReason) parts.push(`<div style="margin-bottom:8px;color:var(--bad,#ef5b5b)">${esc(s.riskReason)}</div>`);
    parts.push(`<div class="muted" style="margin-bottom:8px">建议等待 10～30 分钟、降低并发/增大请求间隔，或重新登录后再用「全量补漏」续采；不要立刻反复重试。</div>`);
  }
  const isLinkOnly = total === 0;
  parts.push(`<div style="font-weight:600;margin-bottom:4px">本次${isLinkOnly ? '链接下载' : '采集'}${s.riskAbort ? '因风控保护中止' : (s.stopped ? '（已手动停止）' : '')}${isLinkOnly ? '' : (s.collectOnly ? ' · 仅采集（只存列表）' : (s.mode === 'full' ? ' · 全量补漏' : ' · 增量采集'))}</div>`);
  if (!isLinkOnly) parts.push(`<div>共采集 <b>${total}</b> 位UP主：成功 <b style="color:var(--ok,#3ecf8e)">${ok}</b> 位，异常 <b style="color:var(--bad,#ef5b5b)">${fail}</b> 位${stopped ? `，未完成 <b>${stopped}</b> 位` : ''}</div>`);
  if (s.collectOnly) {
    parts.push(`<div>共扫描 <b>${Number(s.works || 0)}</b> 条视频：仅保存封面/标题/列表元数据，<b>未下载视频文件</b>；去采集页点UP主旁的「采集列表」多选后下载选中的内容</div>`);
  } else {
    parts.push(`<div>共${isLinkOnly ? '处理' : '采集'}视频 <b>${Number(s.works || 0)}</b> 条：成功下载 <b style="color:var(--ok,#3ecf8e)">${Number(s.downloaded || 0)}</b> 条，跳过 <b>${Number(s.skipped || 0)}</b> 条，下载失败 <b style="color:var(--bad,#ef5b5b)">${Number(s.downloadFailed || 0)}</b> 条</div>`);
  }
  if (s.error) parts.push(`<div style="margin-top:8px;color:var(--bad,#ef5b5b)">任务异常：${esc(s.error)}</div>`);
  if (Array.isArray(s.errors) && s.errors.length) {
    parts.push(`<div style="margin-top:10px;font-weight:600">异常明细（${s.errors.length}）</div>`);
    parts.push(`<div style="max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:12px">${s.errors.slice(0, 200).map((e) => `<div style="padding:2px 0">• <b>${esc(e.author || 'UP主')}</b>：${esc(e.reason || '未知异常')}</div>`).join('')}</div>`);
  }
  $('#collectDoneBody').innerHTML = parts.join('');
  m.classList.remove('hidden');
  $('#collectDoneOk').onclick = () => m.classList.add('hidden');
}
if (window.idy.onCollectDone) window.idy.onCollectDone(showCollectDone);

window.idy.onScan((p) => {
  showScanBar(p);
  if (p.phase === 'scan' || p.phase === 'skip') {
    const c = $('#feedCount');
    if (c) c.textContent = `扫描中 ${p.current || ''} · ${fmtCount(p.works)}`;
    const t = $('#taskList');
    if (t) requestTaskDrawerRender();
  }
  if (p.phase === 'done') {
    $('#scanBar').classList.add('hidden');
    const cb = $('#scanCancelBtn');
    if (cb) cb.classList.add('hidden');
    toast(`索引完成：${p.authors} 位UP主 / ${fmtCount(p.works)} 条视频${p.stopped ? '（已取消，未处理的UP主保持原样）' : ''}`);
    refreshState();
    // 后台扫描结束不再重建当前页面：整页重排是「屏幕跳动」的主要来源
    if (feed && feed.items.length === 0 && (location.hash === '#/home' || location.hash === '#/featured' || location.hash === '#/hot' || location.hash === '')) renderRoute();
  }
  if (p.phase === 'error') {
    hideScanBar();
    toast('扫描失败：' + p.message);
  }
});

window.idy.onDyProgress((p) => {
  if (p.phase === 'progress') {
    const left = Math.max(0, p.total - p.done);
    const eta = left * 0.3 < 60 ? Math.round(left * 0.3) + ' 秒' : Math.round(left * 0.3 / 60) + ' 分钟';
    const lc = $('.login-card .lc-d');
    if (lc) lc.textContent = `同步中 ${p.done}/${p.total} · 预计还需 ${eta}`;
    const sv = $('#dySyncVal');
    if (sv) sv.textContent = `同步中 ${p.done}/${p.total} · 已回填 ${p.works} 条 · 预计还需 ${eta}`;
    const st = $('#dyStop');
    if (st) st.classList.remove('hidden');
  }
  if (p.phase === 'done') toast(`B站同步完成：${p.authors} 位UP主资料 / ${p.works} 条视频数据`);
  if (p.phase === 'error') toast('B站同步失败：' + p.message);
  if (p.phase === 'done' || p.phase === 'error') {
    const sb = $('#dySyncAll');
    if (sb) { sb.disabled = false; sb.textContent = '采集/更新'; }
    const st = $('#dyStop');
    if (st) st.classList.add('hidden');
    const lc = $('.login-card .lc-d');
    if (lc) lc.textContent = '关注列表与UP主资料实时取自B站';
  }
});

// 封面懒加载时顺带拿回的B站互动数，直接补到卡片和播放器上
window.idy.onWorkDy((p) => {
  if (!p) return;
  $$('.card').forEach((c) => { if (c.dataset.dy === p.awemeId) applyDy(c, p); });
  if (playerWork && playerWork.dyId === p.awemeId && p.likes) $('#likeCount').textContent = fmtCount(p.likes);
});
function applyDy(card, p) {
  const bot = $('.cov-bot', card);
  if (bot && p.likes) {
    const old = $('.lk', bot);
    if (old) {
      if ($('svg', old)) {
        const tn = old.lastChild;
        if (tn && tn.nodeType === 3) tn.nodeValue = fmtCount(p.likes);
        else old.appendChild(document.createTextNode(fmtCount(p.likes)));
      } else {
        old.textContent = '♥ ' + fmtCount(p.likes);
      }
    } else {
      const s = document.createElement('span');
      s.className = 'lk';
      s.textContent = '♥ ' + fmtCount(p.likes);
      bot.insertBefore(s, bot.firstChild);
    }
  }
  if (p.desc) $('.card-desc', card).textContent = p.desc;
}

/* 拖入文件 / 文件夹直接入库 */
let dragOver = false;
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  if (!dragOver) { dragOver = true; document.body.classList.add('dropping'); }
});
window.addEventListener('dragleave', (e) => {
  if (e.clientX <= 0 || e.clientY <= 0) { dragOver = false; document.body.classList.remove('dropping'); }
});
window.addEventListener('dragend', () => {
  dragOver = false;
  document.body.classList.remove('dropping');
});
window.addEventListener('drop', async (e) => {
  const types = (e.dataTransfer && [...e.dataTransfer.types]) || [];
  if (!types.includes('Files')) return;   // 拖选中的文字进输入框：交回浏览器默认行为
  e.preventDefault();
  dragOver = false;
  document.body.classList.remove('dropping');
  const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
  const paths = files.map((f) => window.idy.getFilePath(f)).filter(Boolean);
  if (!paths.length) return toast('没有识别到文件路径');
  const hashBeforeImport = location.hash;
  toast(`正在导入 ${paths.length} 项…`);
  const r = await window.idy.importPaths(paths).catch((err) => ({ error: err.message }));
  if (!r || r.error) return toast('导入失败：' + ((r && r.error) || ''));
  toast(`已导入 ${r.works} 条视频 / ${r.authors} 个UP主`);
  refreshState();
  if (location.hash === hashBeforeImport) renderRoute();
});

(async function boot() {
  if (typeof applyCardShape === 'function') applyCardShape();
  const saved = localStorage.getItem('idy-theme');
  if (saved) document.documentElement.dataset.theme = saved;
  await refreshState();
  AUTOPLAY = STATE.autoplay !== false;
  if (!location.hash) location.hash = '#/bhome';
  else renderRoute();
  // 后台静默预热缩略图，首屏滚动不再现算
  window.idy.onThumbs((p) => {
    const c = $('#feedCount');
    const tv = $('#thumbVal');
    if (!p.finished && p.done < p.total) {
      if (c) c.textContent = `缩略图预热 ${p.done}/${p.total}`;
      if (tv) tv.textContent = `${p.done} / ${p.total}`;
      return;
    }
    if (tv) tv.textContent = '已完成';
    refreshState().then((s) => { if (c) c.textContent = `${fmtCount(s.stats.works || 0)} 条本地视频`; }).catch(() => { });
  });
  window.idy.onCoverFill((p) => {
    const v = $('#coverFillVal');
    const dot = $('#coverFillDot');
    if (dot) dot.classList.toggle('hidden', !!(p && p.finished));
    if (!p || !v) return;
    const btn = $('#coverFillBtn'), stop = $('#coverFillStopBtn');
    if (p.finished) {
      if (p.error) toast('补齐封面失败：' + p.error);
      else toast(`补齐封面结束：成功 ${p.ok || 0}${p.fail ? ` · 失败 ${p.fail}` : ''}`);
      if (btn) btn.disabled = false;
      if (stop) stop.classList.add('hidden');
      window.idy.coverMissing().then((r) => {
        if (!r || !$('#coverFillVal')) return;
        $('#coverFillVal').textContent = r.missing ? `待补齐 ${fmtCount(r.missing)} / ${fmtCount(r.total)} 条` : `已全部补齐（${fmtCount(r.total)} 条）`;
      }).catch(() => { });
      return;
    }
    v.textContent = `补齐中 ${p.done || 0} / ${p.total || 0}（成功 ${p.ok || 0}）`;
    if (btn) btn.disabled = true;
    if (stop) stop.classList.remove('hidden');
  });
  setTimeout(() => window.idy.prewarmThumbs().catch(() => { }), 1500);
})();
