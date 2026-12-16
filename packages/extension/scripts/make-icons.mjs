// 生成扩展图标（无第三方依赖，纯 zlib 手写 PNG）。
// 源文件：src/icons/icon.svg（48px 及以上的完整图形）与 src/icons/icon-small.svg
// （16/32px 光学简化版：去掉左半内孔，只留粗实剪影）。颜色、白描边、画布裁切与铺满
// 方式都在这两个 SVG 里定死，这里只做「按 SVG 定义逐个尺寸各自栅格化」：
// 16/32/48/96/128 每个尺寸独立采样（不是先画大图再缩小），并带超采样抗锯齿。
// 改了 SVG 再 build 即可重出 PNG。
//
// 支持的 SVG 子集：viewBox、preserveAspectRatio（none / meet / slice）、
// <clipPath> + clip-path（url(#id) 或 url(#id) 于 <g> 上）、路径的
// fill / fill-rule / stroke / stroke-width、<defs> 内路径不绘制。
// 路径命令只支持绝对坐标 M/H/V/L/A/Z（本图标用到的子集），不引第三方栅格化依赖；
// 遇到不支持的写法（相对命令、transform、渐变等）直接报错，避免悄悄画错。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'src', 'icons');
const svgPath = path.join(outDir, 'icon.svg');
const smallSvgPath = path.join(outDir, 'icon-small.svg');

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

// —— 最小 SVG path 解析：M/H/V/L/A/Z，绝对坐标 ——

function flattenPath(d) {
  const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
  const polygons = [];
  let poly = null;
  let i = 0;
  let cmd = null;
  let cur = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  const num = () => Number(tokens[i++]);
  const push = (x, y) => poly.push([x, y]);

  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    switch (cmd) {
      case 'M': {
        const x = num(); const y = num();
        cur = { x, y };
        start = { x, y };
        poly = [[x, y]];
        polygons.push(poly);
        cmd = 'L'; // 后续隐式坐标按 L 处理
        break;
      }
      case 'H': {
        cur = { x: num(), y: cur.y };
        push(cur.x, cur.y);
        break;
      }
      case 'V': {
        cur = { x: cur.x, y: num() };
        push(cur.x, cur.y);
        break;
      }
      case 'L': {
        cur = { x: num(), y: num() };
        push(cur.x, cur.y);
        break;
      }
      case 'A': {
        const rx = num(); const ry = num(); const rot = num();
        const large = num(); const sweep = num();
        const x = num(); const y = num();
        appendArc(poly, cur, { x, y }, rx, ry, rot, large, sweep);
        cur = { x, y };
        break;
      }
      case 'Z':
      case 'z': {
        if (poly) {
          const first = poly[0];
          const last = poly[poly.length - 1];
          if (first[0] !== last[0] || first[1] !== last[1]) poly.push([first[0], first[1]]);
        }
        cur = { x: start.x, y: start.y };
        break;
      }
      default:
        throw new Error(`icon.svg 使用了不支持的路径命令 ${cmd}（仅支持绝对坐标 M/H/V/L/A/Z）`);
    }
  }
  return polygons;
}

// SVG 椭圆弧（端点参数化）展开成折线（F.6.5）。
function appendArc(poly, from, to, rx, ry, rotDeg, largeArc, sweep) {
  if (rx === 0 || ry === 0 || (from.x === to.x && from.y === to.y)) {
    poly.push([to.x, to.y]);
    return;
  }
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi); const sin = Math.sin(phi);
  const dx = (from.x - to.x) / 2; const dy = (from.y - to.y) / 2;
  const x1p = cos * dx + sin * dy;
  const y1p = -sin * dx + cos * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
  const rx2 = rx * rx; const ry2 = ry * ry;
  const num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
  const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (from.x + to.x) / 2;
  const cy = sin * cxp + cos * cyp + (from.y + to.y) / 2;
  const angle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const a = Math.acos(Math.min(1, Math.max(-1, dot / len)));
    return ux * vy - uy * vx < 0 ? -a : a;
  };
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dtheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI;
  if (sweep && dtheta < 0) dtheta += 2 * Math.PI;
  const steps = Math.max(8, Math.ceil(Math.abs(dtheta) / (Math.PI / 24)));
  for (let s = 1; s <= steps; s++) {
    const a = theta1 + (dtheta * s) / steps;
    const px = cos * rx * Math.cos(a) - sin * ry * Math.sin(a) + cx;
    const py = sin * rx * Math.cos(a) + cos * ry * Math.sin(a) + cy;
    poly.push([px, py]);
  }
}

// —— SVG 解析：得到「画布映射 + 一组带绘制属性的路径」——

const parseAttrs = (s) => {
  const out = {};
  for (const m of s.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
};

const NAMED = {
  black: [0, 0, 0], white: [255, 255, 255], currentcolor: [0, 0, 0],
};

function parseColor(value) {
  const v = value.trim().toLowerCase();
  if (v === 'none' || v === 'transparent') return null;
  if (NAMED[v]) return NAMED[v];
  if (v[0] === '#') {
    const h = v.slice(1);
    if (h.length === 3) return [0, 1, 2].map((i) => parseInt(h[i] + h[i], 16));
    if (h.length === 6) return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  }
  const rgb = v.match(/^rgb\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/);
  if (rgb) return rgb.slice(1, 4).map(Number);
  throw new Error(`icon.svg 颜色 ${value} 不支持（用 #rrggbb / #rgb / rgb() / none）`);
}

const clipPathId = (value) => {
  const m = value.match(/^url\(#([^)]+)\)$/);
  if (!m) throw new Error(`icon.svg 的 clip-path 只支持 url(#id)，收到 ${value}`);
  return m[1];
};

function readSvg(text) {
  if (/<(linearGradient|radialGradient|pattern|filter|mask|image)\b/.test(text)) {
    throw new Error('icon.svg 使用了栅格化脚本不支持的渐变/滤镜/图片');
  }
  const svgTag = text.match(/<svg\b([^>]*)>/);
  if (!svgTag) throw new Error('icon.svg 缺少 <svg> 根元素');
  const svgAttrs = parseAttrs(svgTag[1]);
  const vb = (svgAttrs.viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  if (vb.length !== 4 || vb.some((n) => !Number.isFinite(n)) || vb[2] <= 0 || vb[3] <= 0) {
    throw new Error('icon.svg 必须有 4 个数的 viewBox="minX minY W H"');
  }
  const par = (svgAttrs.preserveAspectRatio ?? 'xMidYMid meet').trim().replace(/\s+/g, ' ');

  const clips = new Map(); // id -> [{ polys, rule }]
  const paints = []; // 绘制顺序：后出现的覆盖先出现的
  const stack = [];
  const tagRe = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  const inDefs = () => stack.some((e) => e.name === 'defs');
  const inherited = () => {
    const props = {};
    for (const e of stack) {
      if (e.name === 'defs' || e.name === 'clippath' || e.name === 'svg') continue;
      for (const k of ['fill', 'stroke', 'stroke-width', 'fill-rule', 'clip-path', 'clip-rule']) {
        if (e.attrs[k] !== undefined) props[k] = e.attrs[k];
      }
    }
    return props;
  };
  const activeClipIds = () => {
    const ids = [];
    for (const e of stack) {
      if (e.attrs['clip-path'] !== undefined) ids.push(clipPathId(e.attrs['clip-path']));
    }
    return ids;
  };

  let m;
  while ((m = tagRe.exec(text))) {
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    const attrs = parseAttrs(m[3]);
    const selfClose = m[4] === '/';
    if (name === 'svg' || name === 'defs' || name === 'clippath' || name === 'g') {
      if (closing) {
        const top = stack.pop();
        if (!top || top.name !== name) throw new Error(`icon.svg 标签 <${name}> 未正确闭合`);
        if (name === 'clippath') {
          if (!clips.has(top.attrs.id)) clips.set(top.attrs.id, []);
          clips.get(top.attrs.id).push(...top.children);
        }
      } else if (!selfClose) {
        if (attrs.transform !== undefined) throw new Error('icon.svg 不支持 transform 属性');
        stack.push({ name, attrs, children: [] });
      }
      continue;
    }
    if (name !== 'path') continue;
    if (attrs.transform !== undefined) throw new Error('icon.svg 不支持 transform 属性');

    const dm = attrs.d !== undefined ? attrs.d : null;
    if (!dm) continue;
    const polys = flattenPath(dm);
    const clipEl = stack.find((e) => e.name === 'clippath');
    if (clipEl) {
      // clipPath 的裁剪规则用 clip-rule（SVG 规范），默认 nonzero
      const rule = (attrs['clip-rule'] ?? inherited()['clip-rule'] ?? 'nonzero').trim();
      if (rule !== 'evenodd' && rule !== 'nonzero') throw new Error(`icon.svg 不支持的 clip-rule ${rule}`);
      clipEl.children.push({ polys, rule });
      continue;
    }
    if (inDefs()) continue;

    const props = { ...inherited(), ...attrs };
    const fill = parseColor(props.fill ?? '#000000');
    const stroke = props.stroke !== undefined ? parseColor(props.stroke) : null;
    const strokeWidth = Number(props['stroke-width'] ?? 1);
    if (!Number.isFinite(strokeWidth) || strokeWidth < 0) {
      throw new Error(`icon.svg 的 stroke-width 无效：${props['stroke-width']}`);
    }
    const fillRule = (props['fill-rule'] ?? 'nonzero').trim();
    if (fillRule !== 'evenodd' && fillRule !== 'nonzero') {
      throw new Error(`icon.svg 不支持的 fill-rule ${fillRule}`);
    }
    if (!fill && !(stroke && strokeWidth > 0)) continue;

    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const poly of polys) {
      for (const [x, y] of poly) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    const pad = stroke && strokeWidth > 0 ? strokeWidth / 2 : 0;
    paints.push({
      polys, fill, stroke,
      strokeWidth: stroke ? strokeWidth : 0,
      fillRule,
      clipIds: [...activeClipIds(), ...(props['clip-path'] !== undefined ? [clipPathId(props['clip-path'])] : [])],
      minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad,
    });
  }
  if (!paints.length) throw new Error('icon.svg 里没有可绘制的 <path>');
  for (const children of clips.values()) {
    for (const child of children) child.segs = flattenSegs(child.polys);
  }
  for (const p of paints) p.segs = flattenSegs(p.polys);
  return { vb, par, clips, paints };
}

// 把多边形子路径展开成平铺线段数组 [ax, ay, bx, by, ...]（含闭合边）。
function flattenSegs(polys) {
  let n = 0;
  for (const poly of polys) n += poly.length;
  const segs = new Float64Array(n * 4);
  let k = 0;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j]; const b = poly[i];
      segs[k++] = a[0]; segs[k++] = a[1]; segs[k++] = b[0]; segs[k++] = b[1];
    }
  }
  return segs;
}

// 一次遍历同时判定两件事，返回位掩码：1 = 位于填充内（按 fill-rule），
// 2 = 落在描边带内（到路径边界距离 ≤ limit，仅 wantStroke 时计算）。
function probe(segs, evenodd, x, y, limit, wantFill, wantStroke) {
  let parity = false;
  let wn = 0;
  let near = false;
  const l2 = limit * limit;
  for (let e = 0; e < segs.length; e += 4) {
    const ax = segs[e]; const ay = segs[e + 1]; const bx = segs[e + 2]; const by = segs[e + 3];
    if (wantFill) {
      if (evenodd) {
        if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) parity = !parity;
      } else {
        const cross = (bx - ax) * (y - ay) - (x - ax) * (by - ay);
        if (ay <= y) { if (by > y && cross > 0) wn++; }
        else if (by <= y && cross < 0) wn--;
      }
    }
    if (wantStroke && !near) {
      const dx = bx - ax; const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + t * dx - x; const ey = ay + t * dy - y;
      if (ex * ex + ey * ey <= l2) near = true;
    }
  }
  return (wantFill && (evenodd ? parity : wn !== 0) ? 1 : 0) | (wantStroke && near ? 2 : 0);
}

// 视口映射：画布像素坐标 → viewBox 用户坐标（按 preserveAspectRatio）。
// x / y 两个方向各自只依赖单轴，返回两个一维函数，供逐像素预计算采样点。
function makeMapper(vb, par, size) {
  if (par === 'none') {
    const kx = vb[2] / size; const ky = vb[3] / size;
    return { mapX: (px) => vb[0] + px * kx, mapY: (py) => vb[1] + py * ky };
  }
  const [align = 'xMidYMid', mode = 'meet'] = par.split(' ');
  const ax = align.includes('xMin') ? 'min' : align.includes('xMax') ? 'max' : 'mid';
  const ay = align.includes('YMin') ? 'min' : align.includes('YMax') ? 'max' : 'mid';
  if (!align.startsWith('x') || !align.includes('Y') || !['meet', 'slice'].includes(mode)) {
    throw new Error(`icon.svg 不支持的 preserveAspectRatio：${par}`);
  }
  const s = mode === 'slice'
    ? Math.max(size / vb[2], size / vb[3])
    : Math.min(size / vb[2], size / vb[3]);
  const w = vb[2] * s; const h = vb[3] * s;
  const ox = ax === 'min' ? 0 : ax === 'max' ? size - w : (size - w) / 2;
  const oy = ay === 'min' ? 0 : ay === 'max' ? size - h : (size - h) / 2;
  return { mapX: (px) => vb[0] + (px - ox) / s, mapY: (py) => vb[1] + (py - oy) / s };
}

function renderIcon(icon, size) {
  const { vb, par, clips, paints } = icon;
  const { mapX, mapY } = makeMapper(vb, par, size);
  const clipCache = paints.map((p) => p.clipIds.map((id) => {
    const children = clips.get(id);
    if (!children) throw new Error(`icon.svg 引用了不存在的 clipPath #${id}`);
    return children;
  }));

  const rgba = Buffer.alloc(size * size * 4);
  // 每个尺寸独立超采样抗锯齿：小尺寸多采几份，让极细白边也能落在正确的覆盖率上。
  const ss = size <= 32 ? 8 : 4;
  const total = ss * ss;
  const xs = new Float64Array(ss);
  const ys = new Float64Array(ss);
  for (let y = 0; y < size; y++) {
    for (let sy = 0; sy < ss; sy++) ys[sy] = mapY(y + (sy + 0.5) / ss);
    for (let x = 0; x < size; x++) {
      for (let sx = 0; sx < ss; sx++) xs[sx] = mapX(x + (sx + 0.5) / ss);
      let r = 0; let g = 0; let b = 0; let covered = 0;
      for (let sy = 0; sy < ss; sy++) {
        const uy = ys[sy];
        for (let sx = 0; sx < ss; sx++) {
          const ux = xs[sx];
          // 后出现的路径覆盖先出现的（与 SVG 绘制顺序一致），逐条找最上层命中。
          let color = null;
          for (let k = paints.length - 1; k >= 0 && !color; k--) {
            const p = paints[k];
            if (ux < p.minX || ux > p.maxX || uy < p.minY || uy > p.maxY) continue;
            let clipped = false;
            for (const children of clipCache[k]) {
              let inClip = false;
              for (const c of children) {
                if (probe(c.segs, c.rule === 'evenodd', ux, uy, 0, true, false) & 1) { inClip = true; break; }
              }
              if (!inClip) { clipped = true; break; }
            }
            if (clipped) continue;
            const hasStroke = !!(p.stroke && p.strokeWidth > 0);
            const mask = probe(p.segs, p.fillRule === 'evenodd', ux, uy, p.strokeWidth / 2, !!p.fill, hasStroke);
            if ((mask & 2) && hasStroke) color = p.stroke;
            else if ((mask & 1) && p.fill) color = p.fill;
          }
          if (!color) continue;
          r += color[0]; g += color[1]; b += color[2]; covered++;
        }
      }
      if (!covered) continue;
      const i = (y * size + x) * 4;
      rgba[i] = Math.round(r / covered);
      rgba[i + 1] = Math.round(g / covered);
      rgba[i + 2] = Math.round(b / covered);
      rgba[i + 3] = Math.round((covered * 255) / total);
    }
  }
  return rgba;
}

// 尺寸 → 源 SVG。原图左半的壁厚与内孔在小尺寸下只有约 2.3px（16px）/4.6px（32px），
// 会被抗锯齿和白边糊掉；而且高 DPI 缩放下浏览器工具栏会去取 32px 资源（例如 Windows
// 175% 缩放请求约 28px，命中 32px），所以 16/32px 都用去掉左半内孔的简化版。
// 48px 及以上细节放得下，继续用完整图形。
const SOURCES = [
  { size: 16, svg: smallSvgPath },
  { size: 32, svg: smallSvgPath },
  { size: 48, svg: svgPath },
  { size: 96, svg: svgPath },
  { size: 128, svg: svgPath },
];
fs.mkdirSync(outDir, { recursive: true });
const parsed = new Map(); // 同一个 SVG 只解析一次
for (const { size, svg } of SOURCES) {
  if (!parsed.has(svg)) parsed.set(svg, readSvg(fs.readFileSync(svg, 'utf8')));
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, toPng(size, renderIcon(parsed.get(svg), size)));
  console.log('wrote', path.relative(process.cwd(), file));
}
