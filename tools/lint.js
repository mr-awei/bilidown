'use strict';

// 轻量 lint：对所有 JS 做语法检查，避免改动后直接崩在运行期
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const roots = ['src', 'tools', 'test'];
const files = new Set();
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) files.add(p);
  }
};
roots.forEach((d) => walk(path.join(__dirname, '..', d)));

let bad = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    bad++;
    console.error('语法错误：' + path.relative(process.cwd(), f));
    console.error(String(e.stderr || e.message).slice(0, 600));
  }
}
// 渲染层脚本清单：renderer 下所有 js（含 js/ 子目录），路径相对 src/
function rendererScripts() {
  const base = path.join(__dirname, '..', 'src');
  const dir = path.join(base, 'renderer');
  const out = [];
  const walkJs = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkJs(p);
      else if (e.name.endsWith('.js')) out.push(path.relative(base, p).replace(/\\/g, '/'));
    }
  };
  walkJs(dir);
  return out.sort();
}

// ---------- 契约检查 ----------
// 语法过了不代表能跑：preload 少暴露一个方法、主进程没注册某个通道，
// 都只会在用户点到那个按钮时才炸。这里在提交前就把两边对一遍。
function checkContract() {
  const src = path.join(__dirname, '..', 'src');
  const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
  const problems = [];

  const bridges = [
    { preload: 'preload.js', clients: ['renderer/index.html', ...rendererScripts()] },
    { preload: 'mini-preload.js', clients: ['renderer/mini.html'] },
  ];
  for (const b of bridges) {
    const exposed = new Set([...read(b.preload).matchAll(/^\s{2}([A-Za-z_$][\w$]*):/gm)].map((m) => m[1]));
    const used = new Map();
    for (const f of b.clients) {
      for (const m of read(f).matchAll(/window\.idy\.([A-Za-z_$][\w$]*)/g)) if (!used.has(m[1])) used.set(m[1], f);
    }
    for (const k of used.keys()) {
      if (!exposed.has(k)) problems.push(`${used.get(k)} 调用了 window.idy.${k}，但 ${b.preload} 没暴露`);
    }
  }

  const registered = new Set([...read('main/main.js').matchAll(/^\s*rpc\('([^']+)'/gm)].map((m) => m[1]));
  const invoked = new Set([...read('preload.js').matchAll(/invoke\('([^']+)'/g)].map((m) => m[1]));
  for (const ch of invoked) {
    if (!registered.has(ch)) problems.push(`preload 调用了未注册的 IPC 通道：${ch}`);
  }
  return { problems, channels: registered.size };
}

// ---------- 渲染层拆分检查 ----------
// 拆成多个普通脚本后必须成立两件事：index.html 按顺序加载了全部脚本；
// 顶层声明不跨文件重名（否则后加载的文件直接 SyntaxError，页面白屏）。
function checkRendererSplit() {
  const dir = path.join(__dirname, '..', 'src/renderer');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const loaded = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  const scripts = rendererScripts().map((p) => p.replace(/^renderer\//, ''));
  const problems = [];

  for (const s of scripts) if (!loaded.includes(s)) problems.push(`index.html 没有加载 renderer/${s}`);
  for (const s of loaded) if (!fs.existsSync(path.join(dir, s))) problems.push(`index.html 加载了不存在的脚本 renderer/${s}`);

  // 按 index.html 的加载顺序扫描：顶层声明不能重名，
  // 顶层"立即执行"的语句不能调用后面文件里才声明的函数（脚本内提升不出文件）。
  const KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'await', 'function', 'else', 'do', 'try']);
  const owner = new Map();
  const topCalls = [];
  loaded.forEach((s, idx) => {
    if (!fs.existsSync(path.join(dir, s))) return;
    const lines = fs.readFileSync(path.join(dir, s), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!line || /^\s/.test(line) || /^(?:\/\/|\/\*|\*|\}|\{|\)|'use strict')/.test(line)) return;
      const d = line.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/);
      if (d) {
        const name = d[1] || d[2];
        if (owner.has(name) && owner.get(name).file !== s) problems.push(`顶层声明 ${name} 在 ${owner.get(name).file} 与 ${s} 重复`);
        else owner.set(name, { file: s, idx });
        return;
      }
      const names = [...line.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]).filter((n) => !KW.has(n));
      if (names.length) topCalls.push({ file: s, line: i + 1, names, idx });
    });
  });
  for (const t of topCalls) {
    for (const n of t.names) {
      const d = owner.get(n);
      if (d && d.idx > t.idx) problems.push(`${t.file}:${t.line} 顶层调用 ${n}()，但它声明在后面的 ${d.file}`);
    }
  }
  return problems;
}

const contract = checkContract();
if (contract.problems.length) {
  bad += contract.problems.length;
  for (const p of contract.problems) console.error('契约不一致：' + p);
}

const split = checkRendererSplit();
if (split.length) {
  bad += split.length;
  for (const p of split) console.error('渲染层结构问题：' + p);
}
console.log(`已检查 ${files.size} 个文件 / ${contract.channels} 个 IPC 通道 / ${rendererScripts().length} 个渲染层脚本，${bad ? bad + ' 个问题' : '全部通过'}`);
process.exitCode = bad ? 1 : 0;
