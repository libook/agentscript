// 生成扩展图标（无第三方依赖，纯 zlib 手写 PNG）。
// 图案：圆角蓝底 + 三条白色胶囊线（脚本/终端意象），按尺寸分别渲染并 4x4 超采样抗锯齿。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'icons');
const BLUE = [37, 99, 235];
const WHITE = [255, 255, 255];
const SS = 4; // 每像素 4x4 采样

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function toPng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
};

// 胶囊线段：[y0, y1, x0, x1]，坐标是 0..1 的相对值
function inLines(x, y, lines) {
  for (const [y0, y1, x0, x1] of lines) {
    const cy = (y0 + y1) / 2;
    const h = (y1 - y0) / 2;
    const cx = Math.min(Math.max(x, x0 + h), x1 - h);
    if (Math.hypot(x - cx, y - cy) <= h) return true;
  }
  return false;
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.055;
  const r = size * 0.235;
  // 小尺寸下线条更粗更少，否则糊成一团
  const lines = size >= 32
    ? [[0.285, 0.365, 0.24, 0.50], [0.46, 0.54, 0.24, 0.76], [0.635, 0.715, 0.24, 0.62]]
    : [[0.30, 0.44, 0.23, 0.60], [0.57, 0.71, 0.23, 0.77]];
  const samples = SS * SS;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let inside = 0;
      let ink = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (!inRoundRect(px, py, pad, pad, size - pad, size - pad, r)) continue;
          inside++;
          if (inLines(px / size, py / size, lines)) ink++;
        }
      }
      const i = (y * size + x) * 4;
      const cover = inside ? ink / inside : 0;
      rgba[i] = Math.round(BLUE[0] + (WHITE[0] - BLUE[0]) * cover);
      rgba[i + 1] = Math.round(BLUE[1] + (WHITE[1] - BLUE[1]) * cover);
      rgba[i + 2] = Math.round(BLUE[2] + (WHITE[2] - BLUE[2]) * cover);
      rgba[i + 3] = Math.round((inside / samples) * 255);
    }
  }
  return rgba;
}

fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 96, 128]) {
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, toPng(size, render(size)));
  console.log('wrote', path.relative(process.cwd(), file));
}
