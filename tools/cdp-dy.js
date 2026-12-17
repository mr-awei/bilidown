const http = require('node:http');
function getJson(url) { return new Promise((res, rej) => { http.get(url, (r) => { let b = ''; r.on('data', (d) => b += d); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }
(async () => {
  const targets = await getJson('http://127.0.0.1:9222/json');
  const page = targets.find((t) => t.type === 'page' && /douyin\.com/.test(t.url));
  if (!page) { console.log('no douyin page'); return; }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await new Promise((r) => ws.onopen = r);
  await send('Runtime.enable');
  const expr = process.argv[2];
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  console.log(JSON.stringify(r.result?.result?.value ?? r.result, null, 2));
  if (r.result?.exceptionDetails) console.log(JSON.stringify(r.result.exceptionDetails, null, 2));
  process.exit(0);
})();
