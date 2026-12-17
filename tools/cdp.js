'use strict';
const http = require('node:http');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(JSON.parse(b)));
    }).on('error', reject);
  });
}

(async () => {
  const targets = await getJson(`http://127.0.0.1:${process.env.CDP_PORT || 9222}/json`);
  const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url))
    || targets.find((t) => t.type === 'page' && !/^https?:/.test(t.url));
  if (!page) throw new Error('no page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === 'Runtime.consoleAPICalled') events.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    else if (msg.method === 'Runtime.exceptionThrown') events.push('EXC ' + JSON.stringify(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  await new Promise((r) => (ws.onopen = r));
  await send('Runtime.enable');
  await send('Page.bringToFront');
  const expr = process.argv[2] || 'document.title';
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) console.log('ERROR', JSON.stringify(r.result.exceptionDetails, null, 2));
  else console.log(JSON.stringify(r.result?.result?.value ?? r.result, null, 2));
  if (events.length) console.log('CONSOLE:', events.slice(-20).join('\n'));
  if (process.argv[3] === 'shot') {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    require('node:fs').writeFileSync(process.argv[4] || 'E:\\bilidown\\data\\cdp.png', Buffer.from(s.result.data, 'base64'));
    console.log('shot saved');
  }
  ws.close();
  setTimeout(() => process.exit(0), 200);
})().catch((e) => { console.error(e); process.exit(1); });
