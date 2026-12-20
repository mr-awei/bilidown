'use strict';

// 统一错误落盘：替代散落的空 catch，出问题至少能在 error.log 里看到
// 超过 2MB 轮转成 error.log.1，读取时必须两份都看，否则一轮转就"读不到错误"
const fs = require('node:fs');
const path = require('node:path');

let logFile = null;
let actFile = null;
const MAX_SIZE = 2 * 1024 * 1024;
const ROTATED = 1;   // error.log.1 .. error.log.N

function init(dataDir) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    logFile = path.join(dataDir, 'error.log');
    actFile = path.join(dataDir, 'activity.log');
  } catch {
    logFile = null;
    actFile = null;
  }
}

// 采集/下载活动日志：排查“后台一夜没动/早上点几下才变快”这类没有报错的问题
function logActivity(scope, detail) {
  if (!actFile) return;
  const line = `[${new Date().toISOString()}] [${scope}] ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`;
  try {
    if (fs.existsSync(actFile) && fs.statSync(actFile).size > MAX_SIZE) {
      const old = actFile + '.1';
      try { fs.rmSync(old, { force: true }); } catch { }
      try { fs.renameSync(actFile, old); } catch { }
    }
    fs.appendFileSync(actFile, line);
  } catch { }
}

function logError(scope, err) {
  if (!logFile) return null;
  const detail = err && err.stack ? err.stack : String(err);
  const line = `[${new Date().toISOString()}] [${scope}] ${detail}\n`;
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_SIZE) {
      // 只保留最近一份轮转，再老的直接覆盖，避免磁盘无限增长
      const old = logFile + '.1';
      try { fs.rmSync(old, { force: true }); } catch { }
      try { fs.renameSync(logFile, old); } catch { }
    }
    fs.appendFileSync(logFile, line);
  } catch { /* 日志本身失败就放弃，避免递归 */ }
  return null;
}

function logFiles() {
  if (!logFile) return [];
  const out = [];
  for (let i = ROTATED; i >= 1; i--) out.push(logFile + '.' + i);
  out.push(logFile);
  return out.filter((f) => { try { return fs.existsSync(f); } catch { return false; } });
}

// 轮转文件在前、当前文件在后，拼起来就是时间正序
function readRecent(limit = 60) {
  const lines = [];
  for (const f of logFiles()) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      for (const line of text.split(/\r?\n/)) if (line.trim()) lines.push(line);
    } catch { }
  }
  return lines.slice(-Math.max(1, limit));
}

function stats() {
  let bytes = 0, files = 0;
  for (const f of logFiles()) {
    files++;
    try { bytes += fs.statSync(f).size; } catch { }
  }
  return { files, bytes, path: logFile || '' };
}

function clear() {
  for (const f of logFiles()) { try { fs.rmSync(f, { force: true }); } catch { } }
  return true;
}

module.exports = { init, logError, logActivity, readRecent, logFiles, stats, clear, path: () => logFile };
