'use strict';

// 本地配置：素材根目录、窗口位置、自动连播等，统一落 data/config.json
const fs = require('node:fs');
const path = require('node:path');

class Config {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'config.json');
    this.data = {};
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = JSON.parse(raw) || {};
    } catch {
      this.data = {};
    }
  }

  get(key, def) {
    return this.data[key] === undefined ? def : this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
    return value;
  }

  patch(obj) {
    Object.assign(this.data, obj || {});
    this.save();
    return this.all();
  }

  all() {
    return { ...this.data };
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch { /* 配置写失败不应影响主流程 */ }
  }
}

module.exports = { Config };
