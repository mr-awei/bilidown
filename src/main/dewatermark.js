// 下载时自动擦除 B 站服务端烧录的角落水印（UP 主开启「原创水印」后，B 站会把水印直接烧进所有流里）。
// 做法：抽几帧缩到 ~480-960 宽，找左上/右上角里“每一帧都接近纯白”的连通块 → 合并成水印框；合并时用 ffmpeg delogo 抹掉并重编码。
const { execFile } = require('node:child_process');

function grabFrame(ffmpeg, file, t, sw) {
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `scale=${sw}:-2`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { timeout: 30000, windowsHide: true, encoding: 'buffer', maxBuffer: 160 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

const isWhite = (buf, i) => {
  const r = buf[i], g = buf[i + 1], b = buf[i + 2];
  const mx = Math.max(r, g, b), spread = mx - Math.min(r, g, b);
  return mx >= 160 && spread <= 60;
};

// 返回需要擦除的矩形（原始分辨率坐标），没检测到返回 []
async function detectWatermarkBoxes(ffmpeg, file, width, height, durationMs) {
  const W = Number(width) || 0, H = Number(height) || 0;
  if (!ffmpeg || !file || W <= 0 || H <= 0) return [];
  const sw = Math.min(960, Math.max(480, Math.round(W)));
  const dur = (Number(durationMs) || 0) / 1000;
  const times = dur > 1.2 ? [0.12, 0.32, 0.52, 0.72, 0.9].map((f) => Math.max(0, dur * f - 0.1)) : [0, 0.4, 0.8];
  const frames = [];
  let sh = 0;
  for (const t of times) {
    const buf = await grabFrame(ffmpeg, file, t, sw);
    if (!buf || !buf.length || buf.length % (sw * 3)) continue;
    const h = buf.length / (sw * 3);
    if (!sh) sh = h; else if (h !== sh) continue;
    frames.push(buf);
    if (frames.length >= 5) break;
  }
  if (frames.length < 2 || sh < 100) return [];
  const clean = new Uint8Array(sw * sh);
  for (let p = 0; p < sw * sh; p++) {
    const i = p * 3;
    let ok = 1;
    for (let f = 0; f < frames.length; f++) if (!isWhite(frames[f], i)) { ok = 0; break; }
    clean[p] = ok;
  }
  // 3x3 去噪：孤立白点不算
  const solid = new Uint8Array(sw * sh);
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const p = y * sw + x;
      if (!clean[p]) continue;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) n += clean[p + dy * sw + dx];
      if (n >= 4) solid[p] = 1;
    }
  }
  const total = sw * sh;
  const topH = Math.floor(sh * 0.11);
  const zones = [[0, Math.floor(sw * 0.5)], [Math.floor(sw * 0.5), sw]];
  const boxes = [];
  const seen = new Uint8Array(sw * sh);
  const padX = Math.max(8, Math.round(sw * 0.025));
  const padY = Math.max(4, Math.round(sw * 0.012));
  for (const [zx0, zx1] of zones) {
    let minX = sw, maxX = -1, minY = sh, maxY = -1, count = 0;
    for (let y = 1; y < topH; y++) {
      for (let x = Math.max(1, zx0); x < Math.min(sw - 1, zx1); x++) {
        const p = y * sw + x;
        if (!solid[p] || seen[p]) continue;
        // 连通块：太小的噪点、太大的整片白背景都丢弃
        const stack = [p]; seen[p] = 1;
        const pts = [];
        let cx0 = x, cx1 = x, cy0 = y, cy1 = y;
        while (stack.length) {
          const q = stack.pop(); pts.push(q);
          const qx = q % sw, qy = (q / sw) | 0;
          if (qx < cx0) cx0 = qx; if (qx > cx1) cx1 = qx; if (qy < cy0) cy0 = qy; if (qy > cy1) cy1 = qy;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = qx + dx, ny = qy + dy;
            if (nx < zx0 || nx >= zx1 || ny < 1 || ny >= topH) continue;
            const np = ny * sw + nx;
            if (solid[np] && !seen[np]) { seen[np] = 1; stack.push(np); }
          }
        }
        if (pts.length < 5) continue;
        const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1;
        if (pts.length > total * 0.004) continue;
        if (ch > sh * 0.09 || cw > sw * 0.35) continue;
        count += pts.length;
        if (cx0 < minX) minX = cx0; if (cx1 > maxX) maxX = cx1;
        if (cy0 < minY) minY = cy0; if (cy1 > maxY) maxY = cy1;
      }
    }
    if (count < Math.max(50, total * 0.0004)) continue;
    let bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (bw < sw * 0.06 || bw > sw * 0.5) continue;
    if (bh < sh * 0.010 || bh > sh * 0.11) continue;
    if (bw / bh < 3.0) continue;
    // 把同一行两侧被过滤掉的细小笔画（如开头的 “-”）并回来
    let bx0 = minX, bx1 = maxX;
    const bandY0 = Math.max(1, minY - padY), bandY1 = Math.min(topH - 1, maxY + padY);
    for (let iter = 0; iter < 3; iter++) {
      let nx0 = bx0, nx1 = bx1;
      const lx0 = Math.max(zx0, bx0 - bh - padX), lx1 = Math.min(zx1 - 1, bx1 + bh + padX);
      for (let y = bandY0; y <= bandY1; y++) {
        for (let x = lx0; x <= lx1; x++) {
          if (!solid[y * sw + x]) continue;
          if (x < nx0) nx0 = x; if (x > nx1) nx1 = x;
        }
      }
      if (nx0 === bx0 && nx1 === bx1) break;
      bx0 = nx0; bx1 = nx1;
    }
    minX = bx0; maxX = bx1; bw = maxX - minX + 1;
    if (bw > sw * 0.5 || bw / bh < 3.0) continue;
    // 回到原始分辨率，四周留一点余量再夹到画面内
    const sx = W / sw, sy = H / sh;
    const x0 = Math.max(0, Math.floor((minX - padX) * sx));
    const y0 = Math.max(0, Math.floor((minY - padY) * sy));
    const x1 = Math.min(W, Math.ceil((maxX + padX + 1) * sx));
    const y1 = Math.min(H, Math.ceil((maxY + padY + 1) * sy));
    let x = Math.max(2, x0), y = Math.max(2, y0), w = x1 - x, h = y1 - y;
    if (x + w > W - 2) w = W - 2 - x;
    if (y + h > H - 2) h = H - 2 - y;
    if (w < 8 || h < 6) continue;
    boxes.push({ x, y, w, h });
  }
  return boxes;
}

function delogoFilters(boxes) {
  return (boxes || []).map((b) => `delogo=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}`).join(',');
}

module.exports = { detectWatermarkBoxes, delogoFilters };