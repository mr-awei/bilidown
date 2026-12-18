'use strict';
// 探测：主地址 vs 各 upos 镜像站 vs http 协议，谁真的有数据
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const ROOT = path.join(__dirname, '..');
const ck = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/bili-cookies.json'), 'utf8')).map((c) => `${c.name}=${c.value}`).join('; ');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: 'GET', headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com', Cookie: ck, ...headers } }, (res) => {
      let n = 0; const chunks = [];
      res.on('data', (c) => { n += c.length; if (chunks.length < 200) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, n, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => reject(e));
      setTimeout(() => { try { req.destroy(new Error('timeout')); } catch { } }, 25000);
    });
    req.on('error', reject); req.setTimeout(20000, () => req.destroy(new Error('timeout'))); req.end();
  });
}
(async () => {
  const BV = process.argv[2] || 'BV1ZZJ26mEmH';
  const view = await get(`https://api.bilibili.com/x/web-interface/view?bvid=${BV}`);
  const v = JSON.parse(view.text || '{}').data || {};
  const cid = v.cid; const owner = v.owner && v.owner.mid;
  console.log('view', BV, 'cid', cid, 'owner', owner, 'staff', (v.staff || []).map((s) => s.mid).join(','));
  const pu = await get(`https://api.bilibili.com/x/player/playurl?bvid=${BV}&cid=${cid}&qn=80&fnval=4048&fourk=1`);
  const j = JSON.parse(pu.text || '{}');
  const dash = (j.data && j.data.dash) || {};
  const vv = (dash.video || []).sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (!vv) { console.log('no dash', pu.status, pu.text.slice(0, 200)); return; }
  const orig = (vv.baseUrl || vv.base_url).replace(/^http:/, 'https:');
  const backup = (vv.backupUrl || vv.backup_url || []).map((u) => u.replace(/^http:/, 'https:'));
  console.log('orig host', new URL(orig).hostname, 'backups', backup.map((u) => new URL(u).hostname).join(','));
  const hosts = ['upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com', 'upos-sz-mirrorhw.bilivideo.com', 'upos-sz-mirror08c.bilivideo.com', 'upos-sz-mirror08h.bilivideo.com', 'upos-sz-mirroraliov.bilivideo.com', 'upos-sz-mirrorcosov.bilivideo.com', 'upos-hz-mirrorakam.akamaized.net', 'upos-sz-mirrorali.bilivideo.cn'];
  const urls = [{ name: 'orig', u: orig }];
  for (const u of backup) urls.push({ name: 'backup ' + new URL(u).hostname, u });
  for (const h of hosts) { const u = new URL(orig); u.hostname = h; urls.push({ name: 'mirror ' + h, u: u.href }); }
  const h = new URL(orig); h.protocol = 'http:'; urls.push({ name: 'orig http', u: h.href });
  for (const x of urls) {
    const t0 = Date.now();
    try {
      const r = await get(x.u, { Range: 'bytes=0-262143' });
      console.log(`${String(x.name).padEnd(48)} status=${r.status} bytes=${r.n} ${Date.now() - t0}ms`);
    } catch (e) { console.log(`${String(x.name).padEnd(48)} ERR ${e.message}`); }
  }
})();