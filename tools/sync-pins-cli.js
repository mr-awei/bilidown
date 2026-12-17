'use strict';

// 命令行跑抖音置顶/头像补齐，供自动化与排障使用。
// 用法：electron tools/sync-pins-cli.js [probe|pins|avatars|all]
const { app } = require('electron');
const path = require('node:path');

const DATA_DIR = process.env.IDY_DATA_DIR || path.join(__dirname, '..', 'data');
const { Library } = require('../src/main/library');
const dy = require('../src/main/douyin').default;

app.disableHardwareAcceleration();

const OK_SCHEME = /^(https?|file|idy|data|blob|about|devtools|chrome-extension):/i;
app.on('web-contents-created', (_e, wc) => {
  const deny = (url) => !!url && !OK_SCHEME.test(url);
  wc.on('will-navigate', (e, url) => { if (deny(url)) e.preventDefault(); });
  wc.on('will-redirect', (e, url) => { if (deny(url)) e.preventDefault(); });
  wc.on('will-frame-navigate', (e) => { if (deny(e.url)) e.preventDefault(); });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.whenReady().then(async () => {
  const lib = new Library(DATA_DIR);
  const mode = process.argv[2] || 'all';
  try {
    if (mode === 'probe') {
      console.log('ensure', await dy.ensure(), dy.win && dy.win.webContents.getURL());
      console.log('login', JSON.stringify(await dy.loginState()));
      const sec = 'MS4wLjABAAAANFwl5kv_YrBrpvz0hobrhek6AylaOBTw7cLrtur7Fiw';
      const p = await dy.profile(sec);
      console.log('profile', p && p.nickname, p && p.workCount);
      const posts = await dy.posts(sec, 0, 18);
      console.log('posts', posts && posts.items.length, JSON.stringify((posts && posts.items || []).slice(0, 1)));
    } else {
      if (mode === 'all' || mode === 'pins') {
        const r = await lib.syncPins(dy, {
          delay: Number(process.env.PIN_DELAY || 1500),
          force: process.env.PIN_FORCE !== '0',
          onProgress: (p) => console.log('PROGRESS ' + JSON.stringify(p)),
        });
        console.log('PINS_RESULT ' + JSON.stringify(r));
      }
      if (mode === 'all' || mode === 'avatars') {
        const r = await lib.fillAvatars({ onProgress: (p) => console.log('AVATAR ' + JSON.stringify(p)) });
        console.log('AVATAR_RESULT ' + JSON.stringify(r));
      }
    }
  } catch (e) {
    console.error('FATAL', (e && e.stack) || e);
    process.exitCode = 1;
  } finally {
    dy.destroy();
    setTimeout(() => app.quit(), 300);
  }
});
