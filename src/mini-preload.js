'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('idy', {
  work: (id) => ipcRenderer.invoke('works:get', id),
  watch: (id) => ipcRenderer.invoke('watch:get', id),
  saveWatch: (id, pos, dur) => ipcRenderer.invoke('watch:save', id, pos, dur, false),
  miniClose: () => ipcRenderer.send('mini:close'),
  miniExpand: (id) => ipcRenderer.send('mini:expand', id),
  // 小窗已经开着时再点另一条"小窗"，主进程让它换片
  onPlay: (cb) => ipcRenderer.on('mini:play', (_e, id) => cb(id))
});
