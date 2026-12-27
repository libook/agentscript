// 构建：esbuild 打包 background/options/pair-listener，复制 manifest 与 html。
// 产物 dist/chrome 与 dist/firefox（manifest 差异：userScripts 权限位置、background 形态）。
import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(root, 'src');

// 图标：由 src/icons/ 下的 SVG 重新栅格化各尺寸 PNG（16/32px 用简化版 icon-small.svg，
// 48px 及以上用完整版 icon.svg；manifest 只接受 PNG，图标源是 SVG）。
// 这样改了 SVG 之后直接 build 就是一致的，不会出现 PNG 还是旧的。
execFileSync(process.execPath, [path.join(root, 'scripts', 'make-icons.mjs')], { stdio: 'inherit' });

for (const target of ['chrome', 'firefox']) {
  const out = path.join(root, 'dist', target);
  fs.mkdirSync(out, { recursive: true });
  await esbuild.build({
    entryPoints: ['options.js', 'popup.js', 'pair-listener.js'].map((f) => path.join(src, f)),
    outdir: out,
    bundle: true,
    minify: true, // 编辑器（CodeMirror）让 options 体积上到 ~300KB，压缩后仍是可读的单文件字节码
    format: 'esm',
    target: target === 'firefox' ? 'firefox136' : 'chrome135',
    logLevel: 'info',
  });
  // MV3 service worker 对 ESM 支持不一（Firefox 后台脚本用 import 需 type:module，
  // Chrome SW 支持 module 但打包成 iife 最稳）：background 统一 iife 单文件。
  await esbuild.build({
    entryPoints: [path.join(src, 'background.js')],
    outdir: out,
    bundle: true,
    format: 'iife',
    target: target === 'firefox' ? 'firefox136' : 'chrome135',
    logLevel: 'info',
  });
  fs.copyFileSync(path.join(src, `manifest.${target}.json`), path.join(out, 'manifest.json'));
  fs.copyFileSync(path.join(src, 'options.html'), path.join(out, 'options.html'));
  fs.copyFileSync(path.join(src, 'popup.html'), path.join(out, 'popup.html'));
  fs.cpSync(path.join(src, 'icons'), path.join(out, 'icons'), { recursive: true });
  // _locales 是原生位置：manifest 的 __MSG_*__ 与商店本地化都认它，缺了扩展直接装不上。
  // 选项页与后台自己也 fetch 同一批文件（设置页要能覆盖浏览器语言）。
  fs.cpSync(path.join(src, '_locales'), path.join(out, '_locales'), { recursive: true });
}
console.log('built dist/chrome and dist/firefox');