const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
// 用确定性的栅格绘制生成 81x81 原生 tabBar 图标，无额外图片依赖。
const size = 81;
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}
function draw(name, rgb) {
  const pixels = Buffer.alloc(size * size * 4);
  function line(x1, y1, x2, y2, width = 4) {
    const len = Math.hypot(x2 - x1, y2 - y1);
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
      const t = Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / (len * len)));
      const d = Math.hypot(x - x1 - t * (x2 - x1), y - y1 - t * (y2 - y1));
      const alpha = Math.max(0, Math.min(1, width / 2 + .5 - d));
      if (!alpha) continue;
      const i = (y * size + x) * 4;
      rgb.forEach((value, j) => { pixels[i + j] = value; });
      pixels[i + 3] = Math.max(pixels[i + 3], Math.round(alpha * 255));
    }
  }
  function arc(cx, cy, radius, from, to) {
    for (let angle = from; angle < to; angle += .025) {
      line(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius,
        cx + Math.cos(angle + .025) * radius, cy + Math.sin(angle + .025) * radius);
    }
  }
  if (name === 'convert') {
    line(18, 20, 51, 20); line(51, 20, 61, 30); line(61, 30, 61, 60);
    line(61, 60, 18, 60); line(18, 60, 18, 20);
    line(28, 34, 49, 34); line(43, 28, 49, 34); line(43, 40, 49, 34);
    line(49, 48, 28, 48); line(34, 42, 28, 48); line(34, 54, 28, 48);
  } else if (name === 'history') {
    arc(41, 41, 23, -.6, Math.PI * 1.6);
    line(18, 23, 18, 36); line(18, 36, 30, 36);
    line(41, 27, 41, 42); line(41, 42, 51, 48);
  } else {
    arc(40, 40, 24, 0, Math.PI * 2);
    arc(40, 33, 8, Math.PI, Math.PI * 2.65);
    line(40, 41, 40, 45); line(40, 53, 40, 54, 5);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  const scan = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row += 1) pixels.copy(scan, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}
const dir = path.join(__dirname, '../miniprogram/assets');
fs.mkdirSync(dir, { recursive: true });
for (const name of ['convert', 'history', 'help']) {
  fs.writeFileSync(path.join(dir, `${name}.png`), draw(name, [102, 114, 123]));
  fs.writeFileSync(path.join(dir, `${name}-active.png`), draw(name, [8, 127, 131]));
}
console.log('Generated six 81x81 PNG tab icons.');
