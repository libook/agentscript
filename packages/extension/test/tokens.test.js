// 设计令牌护栏（ADR-0011）。
//
// 颜色永不是唯一编码（状态另有文字），但"颜色本身要看得清"这件事没有第二道防线：
// 有人调浅一个灰、换深色底下的强调色，肉眼在深浅两套里各看一遍很累，漏看是必然的。
// 这里把"前景/背景"组合列全，逐对算 WCAG 对比度，低于 4.5:1 就红。
//
// 令牌从 options.html 的 CSS 里解析出来而不是抄一份——抄的会漂移，测试就不再护栏了。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BANNER_PALETTE } from '../src/banner-palette.js';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const html = fs.readFileSync(path.join(src, 'options.html'), 'utf8');

const THRESHOLD = 4.5; // WCAG AA 正文

function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// 取 :root 块里的 --name: #hex。深色块是 @media (prefers-color-scheme: dark) 里的第二个 :root。
function tokenBlocks() {
  const blocks = [...html.matchAll(/:root\s*\{([\s\S]*?)\}/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 2, `只解析到 ${blocks.length} 个 :root 块，解析方式可能失效了`);
  return blocks;
}

function tokensOf(block) {
  const out = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}

// 前景/背景组合：按"界面上真的会这么配"列，而不是把全部笛卡尔积都算一遍——
// 算得出来的组合里有一大半从不出现，红了也只是噪音。
const PAIRS = [
  ['text', 'bg'], ['text', 'surface'], ['text', 'surface-2'],
  ['text', 'accent-weak'], ['text', 'ok-weak'], ['text', 'danger-weak'], ['text', 'unknown-weak'], ['text', 'warn-weak'],
  ['text-muted', 'bg'], ['text-muted', 'surface'], ['text-muted', 'surface-2'],
  ['text-faint', 'bg'], ['text-faint', 'surface'], ['text-faint', 'surface-2'],
  ['text-faint', 'ok-weak'], ['text-faint', 'danger-weak'], // diff 行号落在增/删底色上
  ['accent-text', 'accent'],
  ['ok', 'ok-weak'], ['ok', 'surface'], ['ok', 'bg'],
  ['danger', 'danger-weak'], ['danger', 'surface'], ['danger', 'bg'],
  ['unknown', 'unknown-weak'], ['unknown', 'surface'],
  ['warn', 'warn-weak'], ['warn', 'surface'],
];

const [lightBlock, darkBlock] = tokenBlocks();

for (const [name, block] of [['浅色', lightBlock], ['深色', darkBlock]]) {
  test(`${name}：正文与底色的对比度 ≥ ${THRESHOLD}:1`, () => {
    const tokens = tokensOf(block);
    for (const [fg, bg] of PAIRS) {
      assert.ok(tokens[fg], `缺少令牌 --${fg}`);
      assert.ok(tokens[bg], `缺少令牌 --${bg}`);
      const ratio = contrast(tokens[fg], tokens[bg]);
      assert.ok(
        ratio >= THRESHOLD,
        `${name} --${fg}(${tokens[fg]}) on --${bg}(${tokens[bg]}) = ${ratio.toFixed(2)}:1，低于 ${THRESHOLD}:1`,
      );
    }
  });
}

test('深浅两套令牌的键集合一致（漏一个就是深色下某个元素没颜色）', () => {
  const light = Object.keys(tokensOf(lightBlock)).sort();
  const dark = Object.keys(tokensOf(darkBlock)).sort();
  assert.deepEqual(dark, light);
});

test('语义色在两套里都有：颜色不能只靠色相区分语义', () => {
  const tokens = tokensOf(lightBlock);
  for (const name of ['ok', 'danger', 'unknown', 'warn']) {
    assert.ok(tokens[name], `缺少语义色 --${name}`);
    assert.ok(tokens[`${name}-weak`], `缺少语义底色 --${name}-weak`);
  }
});

test('注入网页的安装横幅配色同样达标（它拿不到扩展的 CSS 变量）', () => {
  const p = BANNER_PALETTE;
  for (const [fg, bg] of [
    [p.surfaceText, p.surface], [p.warnText, p.warn],
    [p.actionText, p.action], [p.dismiss, p.surface], [p.dismiss, p.warn],
  ]) {
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= THRESHOLD, `横幅 ${fg} on ${bg} = ${ratio.toFixed(2)}:1，低于 ${THRESHOLD}:1`);
  }
});

test('尊重系统的减少动效偏好', () => {
  assert.match(html, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, '缺了 reduced-motion 兜底');
});

// 规格要求四组令牌：颜色、间距、字号行高、圆角阴影。字号最容易悄悄退回裸值——
// 加一个 font-size 只需要写一行，没人会想到去改令牌表，于是两套主题之间、
// 新旧代码之间的字号就慢慢漂开了。
test('字号走令牌，不写裸 rem', () => {
  const raw = [...html.matchAll(/font-size:\s*(\d*\.?\d+)(rem|px|em)/g)].map((m) => m[0]);
  assert.deepEqual(raw, [], `这些字号应当改成 var(--fs-*)：${raw.join(', ')}`);
  const declared = [...html.matchAll(/--fs-[a-z]+:/g)].map((m) => m[0]);
  assert.ok(declared.length >= 4, `字号令牌只有 ${declared.length} 档，规格要求是一组可复用的档位`);
});

test('间距、圆角、阴影也走令牌', () => {
  for (const name of ['--space-2', '--radius', '--radius-sm', '--shadow', '--dur']) {
    assert.match(html, new RegExp(`${name}:`), `缺少令牌 ${name}`);
  }
  // padding/margin 里不该再有裸 rem（.25rem 这类微调用 var(--space-1) 表达）
  const rawSpacing = [...html.matchAll(/(?:padding|margin|gap):\s*[^;]*?(\d+\.?\d*rem)/g)].map((m) => m[0]);
  assert.deepEqual(rawSpacing, [], `这些间距应当改成 var(--space-*)：${rawSpacing.join(', ')}`);
});
