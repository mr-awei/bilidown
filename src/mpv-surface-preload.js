'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 画面窗口：渲染中间浮层 + 把鼠标事件转给主窗口，判断逻辑全在渲染层
contextBridge.exposeInMainWorld('surface', {
  send: (payload) => ipcRenderer.send('mpv:input', payload),
  onOverlay: (cb) => ipcRenderer.on('surface:overlay', (_e, html) => cb(html)),
  onState: (cb) => ipcRenderer.on('surface:state', (_e, st) => cb(st)),
  onPreview: (cb) => ipcRenderer.on('surface:preview', (_e, p) => cb(p)),
  onCtx: (cb) => ipcRenderer.on('surface:ctx', (_e, m) => cb(m)),
  // 页面就绪握手：主窗口据此重发一次浮层 HTML，避免刚创建时消息发空
  ready: () => ipcRenderer.send('mpv:ready'),
});
