'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { components: DEFAULT_COMPONENTS } = require('./components-config');

const pExecFile = promisify(execFile);

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(file);
    input.on('error', reject);
    input.on('data', (buf) => hash.update(buf));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

async function downloadFile(url, dest, onProgress) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  let res;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'bilidown-Component-Installer' },
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);

  const total = Number(res.headers.get('content-length')) || 0;
  let received = 0;
  let lastEmit = 0;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(dest);
  const hash = crypto.createHash('sha256');
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    received += chunk.length;
    hash.update(chunk);
    const now = Date.now();
    if (onProgress && (now - lastEmit > 250 || received === total)) {
      lastEmit = now;
      onProgress({ received, total, percent: total ? Math.min(99, Math.round(received * 100 / total)) : 0 });
    }
  });
  try {
    await pipeline(body, out);
  } catch (e) {
    try { await fsp.rm(dest, { force: true }); } catch { }
    throw e;
  }
  return { sha256: hash.digest('hex'), size: received };
}

async function extractZip(archive, extractDir, member) {
  await fsp.rm(extractDir, { recursive: true, force: true });
  await fsp.mkdir(extractDir, { recursive: true });
  try {
    // Windows 10+ 自带 bsdtar，可只解压清单中的单个文件。
    await pExecFile('tar.exe', ['-xf', archive, '-C', extractDir, member], { windowsHide: true, timeout: 120000 });
  } catch {
    await pExecFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force', archive, extractDir],
      { windowsHide: true, timeout: 300000 }
    );
  }
}

async function findExtractedFile(root, fileName) {
  const direct = path.join(root, fileName);
  if (fs.existsSync(direct)) return direct;
  const entries = await fsp.readdir(root, { withFileTypes: true });
  for (const ent of entries) {
    const p = path.join(root, ent.name);
    if (ent.isFile() && ent.name.toLowerCase() === fileName.toLowerCase()) return p;
    if (ent.isDirectory()) {
      const hit = await findExtractedFile(p, fileName).catch(() => '');
      if (hit) return hit;
    }
  }
  return '';
}

class ComponentManager extends EventEmitter {
  constructor(opt = {}) {
    super();
    this.dataDir = opt.dataDir;
    this.resourcesPath = opt.resourcesPath || '';
    this.appRoot = opt.appRoot || path.join(__dirname, '..', '..');
    this.log = opt.log || (() => { });
    this.components = opt.components || DEFAULT_COMPONENTS;
    this.dir = path.join(this.dataDir, 'components');
    this.installedFile = path.join(this.dir, 'installed.json');
    this.installed = this.readJson(this.installedFile, {});
    this.installed = this.readJson(this.installedFile, {});
    this.busy = new Map();
    this.lastResults = new Map();
  }

  readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback; } catch { return fallback; }
  }

  writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    if (fs.statSync(tmp).size <= 0) throw new Error('组件状态写入为空');
    fs.renameSync(tmp, file);
  }

  paths(comp) {
    const out = [];
    const envKey = `BILIDOWN_${String(comp.id).toUpperCase()}_EXE`;
    if (process.env[envKey]) out.push(process.env[envKey]);
    out.push(path.join(this.dir, comp.id, comp.file));
    if (this.resourcesPath && comp.resourceDir) {
      out.push(path.join(this.resourcesPath, comp.resourceDir, comp.file));
    }
    if (comp.devDir) out.push(path.join(this.appRoot, ...comp.devDir, comp.file));
    return out;
  }

  async verifyFile(comp, file) {
    if (!file || !fs.existsSync(file)) return { status: 'missing', file: file || '' };
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < (comp.minSize || 1)) {
      return { status: 'corrupt', file, size: stat.size, reason: '文件体积异常' };
    }
    const hash = await sha256File(file);
    const pinned = (comp.sha256 || []).map((x) => String(x).toLowerCase());
    const trusted = String(this.installed[comp.id]?.sha256 || '').toLowerCase();
    if ((pinned.length && pinned.includes(hash)) || (trusted && trusted === hash)) {
      return { status: 'ok', file, size: stat.size, sha256: hash };
    }
    return { status: 'corrupt', file, size: stat.size, sha256: hash, reason: 'SHA256 不匹配' };
  }

  async check(comp) {
    let first = null;
    for (const file of this.paths(comp)) {
      const r = await this.verifyFile(comp, file).catch((e) => ({
        status: 'corrupt', file, reason: e.message,
      }));
      if (!first) first = r;
      if (r.status === 'ok') {
        const result = { id: comp.id, name: comp.name, ...r, candidates: this.paths(comp) };
        this.lastResults.set(comp.id, result);
        return result;
      }
    }
    // 系统 PATH 里的版本不由 bilidown 管理，存在即可用，不强行替换用户环境。
    const system = await this.findSystem(comp.file).catch(() => '');
    if (system) {
      const result = { id: comp.id, name: comp.name, status: 'external', file: system };
      this.lastResults.set(comp.id, result);
      return result;
    }
    const result = { id: comp.id, name: comp.name, ...(first || { status: 'missing' }) };
    this.lastResults.set(comp.id, result);
    return result;
  }

  findSystem(fileName) {
    return new Promise((resolve) => {
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
      execFile(cmd, [fileName], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        if (err) return resolve('');
        resolve(String(stdout).split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '');
      });
    });
  }

  async checkAll(opt = {}) {
    const results = [];
    for (const comp of this.components) {
      let r = await this.check(comp);
      if (opt.autoFix && (r.status === 'missing' || r.status === 'corrupt') && comp.archive) {
        try {
          r = await this.repair(comp.id);
        } catch (e) {
          r = { ...r, repairError: e.message };
          this.log?.('componentRepair', e);
        }
      }
      results.push(r);
      this.emit('state', { checking: false, current: '', results });
    }
    return results;
  }

  status() {
    return {
      dir: this.dir,
      installed: this.installed,
      busy: [...this.busy.keys()],
      results: this.components.map((c) => this.lastResults.get(c.id) || {
        id: c.id, name: c.name, status: 'unknown',
      }),
    };
  }

  repair(id) {
    if (this.busy.has(id)) return this.busy.get(id);
    const comp = this.components.find((x) => x.id === id);
    if (!comp) return Promise.reject(new Error('未知组件：' + id));
    if (!comp.archive) return Promise.reject(new Error('该组件没有可用下载源'));
    const p = this.downloadAndInstall(comp);
    this.busy.set(id, p);
    p.finally(() => this.busy.delete(id)).catch(() => { });
    return p;
  }

  emitProgress(compId, patch) {
    const payload = { id: compId, at: Date.now(), ...patch };
    this.emit('progress', payload);
  }

  async downloadAndInstall(comp) {
    const archive = comp.archive;
    const workDir = path.join(this.dir, comp.id, '.tmp');
    const archiveFile = path.join(workDir, `download-${Date.now()}.zip`);
    const extractDir = path.join(workDir, 'extract');
    const target = path.join(this.dir, comp.id, comp.file);
    const urls = this.downloadUrls(comp);
    let downloaded = null;
    let lastError = null;

    this.emitProgress(comp.id, { phase: 'download', percent: 0, message: '正在连接国内镜像…' });
    for (let i = 0; i < urls.length; i++) {
      try {
        downloaded = await downloadFile(urls[i], archiveFile, (p) => {
          this.emitProgress(comp.id, { phase: 'download', urlIndex: i, ...p, message: `下载 ${comp.name} ${p.percent || 0}%` });
        });
        break;
      } catch (e) {
        lastError = e;
        this.emitProgress(comp.id, { phase: 'mirror-fail', urlIndex: i, message: `镜像 ${i + 1} 失败：${e.message}` });
        try { await fsp.rm(archiveFile, { force: true }); } catch { }
      }
    }
    if (!downloaded) throw new Error('所有下载源均失败：' + (lastError?.message || '网络错误'));

    const archiveHash = downloaded.sha256;
    if (archive.sha256 && archiveHash !== archive.sha256.toLowerCase()) {
      await fsp.rm(archiveFile, { force: true });
      throw new Error('安装包 SHA256 校验失败，已拒绝安装');
    }

    this.emitProgress(comp.id, { phase: 'extract', percent: 100, message: '正在解压组件…' });
    await extractZip(archiveFile, extractDir, archive.member || comp.file);
    const extracted = await findExtractedFile(extractDir, comp.file);
    if (!extracted) throw new Error('压缩包中未找到 ' + comp.file);

    const fileHash = await sha256File(extracted);
    const accepted = (comp.sha256 || []).map((x) => x.toLowerCase());
    if (accepted.length && !accepted.includes(fileHash)) {
      throw new Error('解压文件 SHA256 不在允许列表，已拒绝安装');
    }
    if (comp.versionArgs?.length) {
      await pExecFile(extracted, comp.versionArgs, { windowsHide: true, timeout: 8000 });
    }

    this.emitProgress(comp.id, { phase: 'install', message: '正在安装到用户组件目录…' });
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.copyFile(extracted, target);
    const targetHash = await sha256File(target);
    if (targetHash !== fileHash) throw new Error('安装后文件校验失败');

    this.installed[comp.id] = {
      sha256: targetHash,
      archiveSha256: archiveHash,
      source: urls[0],
      version: '',
      installedAt: new Date().toISOString(),
    };
    this.writeJson(this.installedFile, this.installed);
    try { await fsp.rm(workDir, { recursive: true, force: true }); } catch { }

    const result = {
      id: comp.id, name: comp.name, status: 'ok', file: target,
      size: (await fsp.stat(target)).size, sha256: targetHash, repaired: true,
    };
    this.lastResults.set(comp.id, result);
    this.emitProgress(comp.id, { phase: 'done', percent: 100, message: `${comp.name} 修复完成` });
    this.emit('state', { checking: false, current: '', results: [...this.lastResults.values()] });
    return result;
  }

  downloadUrls(comp) {
    const envKey = `BILIDOWN_${String(comp.id).toUpperCase()}_URLS`;
    const extra = String(process.env[envKey] || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
    return [...extra, ...(comp.archive?.urls || [])];
  }
}

module.exports = { ComponentManager, sha256File };
