'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', 'src', 'renderer', 'js');

function makeSandbox(dom = {}) {
  const listeners = { window: [], page: [] };
  const document = {
    querySelector: dom.querySelector || (() => null),
    querySelectorAll: () => [],
    createElement: dom.createElement || (() => makeCardEl()),
    addEventListener: () => { },
    removeEventListener: () => { },
    body: { },
  };
  const window = {
    addEventListener: (type, fn) => listeners.window.push(fn),
    removeEventListener: (type, fn) => {
      const i = listeners.window.indexOf(fn);
      if (i >= 0) listeners.window.splice(i, 1);
    },
  };
  const sandbox = {
    document,
    window,
    localStorage: { getItem: () => null, setItem: () => { } },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    console,
  };
  const ctx = vm.createContext(sandbox);
  for (const name of ['core.js', 'feed.js']) {
    vm.runInContext(fs.readFileSync(path.join(rendererDir, name), 'utf8'), ctx, { filename: name });
  }
  return { ctx, listeners };
}

function makeCardEl() {
  const desc = { dataset: { text: '' }, innerHTML: '' };
  const el = {
    style: { },
    dataset: { work: '' },
    classList: { add() { }, remove() { }, toggle() { } },
    firstElementChild: null,
    parentNode: null,
    querySelector: (sel) => (sel === '.card-desc' ? desc : null),
    remove() {
      if (this.parentNode) {
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      }
    },
  };
  el.firstElementChild = el;
  Object.defineProperty(el, 'innerHTML', {
    set(v) {
      this._html = String(v);
      const m = /data-work="([^"]*)"/.exec(this._html);
      if (m) this.dataset.work = m[1];
      const d = /<div class="card-desc" data-text="([^"]*)"/.exec(this._html);
      if (d) desc.dataset.text = d[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    },
    get() { return this._html || ''; },
  });
  return el;
}

test('cardHTML 清理标题中的控制字符', () => {
  const { ctx } = makeSandbox();
  const html = ctx.cardHTML({
    id: 'w1',
    desc: '好不容易逛个超市\b\b跳个舞吧！\rRing Ring Ring 听到你说嗨！',
    author: '韩小沐',
  });
  const desc = /<div class="card-desc"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  assert.equal(/[\x00-\x1f\x7f]/.test(desc), false);
  assert.match(desc, /好不容易逛个超市 跳个舞吧！ Ring Ring Ring 听到你说嗨！/);
  assert.match(html, /class="card-desc" data-text="/);
});

test('同一 #page 重建 VirtualFeed 时旧实例解绑且不残留卡片', async () => {
  const vgrid = {
    style: { },
    children: [],
    innerHTML: '',
    appendChild(el) { el.parentNode = this; this.children.push(el); },
    querySelector: () => null,
  };
  Object.defineProperty(vgrid, 'innerHTML', {
    set(v) { if (!v) this.children.length = 0; this._html = v; },
    get() { return this._html || ''; },
  });
  const vspace = { style: { }, getBoundingClientRect: () => ({ top: 0 }) };
  const { ctx, listeners } = makeSandbox({
    querySelector: (sel) => (sel === '#vspace' ? vspace : sel === '#vgrid' ? vgrid : null),
  });
  const VirtualFeed = vm.runInContext('VirtualFeed', ctx);
  const pageEl = {
    clientHeight: 900,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: (sel) => (sel === '#vgrid' ? vgrid : null),
    addEventListener: (type, fn) => listeners.page.push(fn),
    removeEventListener: (type, fn) => {
      const i = listeners.page.indexOf(fn);
      if (i >= 0) listeners.page.splice(i, 1);
    },
  };
  const mk = (id, desc) => ({ id, desc, author: '韩小沐', createdAt: 0 });

  const f1 = new VirtualFeed(pageEl, { fetcher: async () => [] });
  f1.done = true;
  f1.items = [mk('a', '旧标题')];
  f1.layout();
  assert.equal(vgrid.children.length, 1);
  assert.equal(listeners.page.length, 1);

  const f2 = new VirtualFeed(pageEl, { fetcher: async () => [] });
  f2.done = true;
  f2.items = [mk('b', '新标题')];
  f2.layout();
  assert.equal(f1.destroyed, true);
  assert.equal(f1.rendered.size, 0);
  assert.equal(listeners.page.length, 1, '旧实例的 scroll 监听必须解绑');
  assert.equal(vgrid.children.length, 1, '新 #vgrid 中不能有旧卡片残留');
  assert.equal(vgrid.children[0].dataset.work, 'b');

  // 旧实例即使被触发滚动，也不得把旧卡片塞回新网格
  f1.scroll(true);
  assert.equal(vgrid.children.length, 1);
  assert.equal(vgrid.children[0].dataset.work, 'b');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(vgrid.children.length, 1);
  f2.destroy();
});

test('多P聚合卡片只显示主标题并带分P角标与 partIds', () => {
  const { ctx } = makeSandbox();
  const html = ctx.cardHTML({
    id: 'p1',
    dyId: 'BV13y4y1b7JN',
    title: '【南开大学×欣小萌】致我们在南开园的春天 P1 致2020年的春天_P1',
    author: '欣小萌',
    partCount: 3,
    partIds: ['p1', 'p2', 'p3'],
  });
  assert.match(html, /class="badge part">3 分P</);
  assert.match(html, /data-part-ids="p1,p2,p3"/);
  assert.match(html, /data-text="【南开大学×欣小萌】致我们在南开园的春天"/);
  assert.doesNotMatch(html, /_P1|P1 致2020年的春天/);

  const single = ctx.cardHTML({ id: 's1', title: '单P视频_P1', author: '韩小沐' });
  assert.match(single, /data-text="单P视频"/);
  assert.doesNotMatch(single, /badge part/);
});
