// 生成 THIRD_PARTY_NOTICES.md（ADR-0025 许可决定）。
//
// 覆盖随发行产物分发的第三方代码：
//   1. 宿主 Rust 二进制的运行时依赖：从 `cargo metadata --locked` 的依赖图取 normal 依赖
//      （含全部目标平台的 target-specific 依赖，因为宿主会为多个平台发版），许可证文本取自
//      Cargo 注册表包目录里的 LICENSE/COPYING/UNLICENSE 文件。
//   2. 扩展打包产物里的 JavaScript 依赖：从 package-lock.json 追踪扩展的生产依赖，排除一方
//      包 @agentscript/core（本仓库 MIT 代码）和仅测试用的 ws；文本取自 node_modules 包目录。
//
// 相同许可证文本按内容去重（统一换行后计算哈希），只输出一次并列出适用包。
// 输出按包名排序、行尾固定 LF，保证不同机器生成的差异稳定；依赖变化或发版前运行
// `npm run notices` 并提交结果（见 docs/agents/releasing.md）。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outFile = path.join(root, 'THIRD_PARTY_NOTICES.md');

// 仅测试使用、不进入扩展打包产物的依赖（扩展 package.json 里列在 dependencies 以便测试加载）。
const JS_NOT_BUNDLED = new Set(['ws']);
// 本仓库一方包，按项目自身 LICENSE 分发，不列入第三方声明；仍沿它的依赖继续追踪。
const JS_FIRST_PARTY = new Set(['@agentscript/core']);

const normalize = (text) => text.replace(/\r\n?/g, '\n').replace(/\s+$/, '') + '\n';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sortBy = (items, key) => [...items].sort((a, b) => key(a).localeCompare(key(b), 'en'));

function readText(file) {
  return normalize(fs.readFileSync(file, 'utf8'));
}

function isLicenseFile(name) {
  return /^(licen[cs]e|copying|unlicense|notice)/i.test(name);
}

// ---------- 宿主 Rust 依赖 ----------

function rustDependencies() {
  let raw;
  try {
    raw = execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(
      `无法运行 cargo metadata（需要 Rust 工具链并已获取依赖）：${err.message}\n` +
        '先执行 cargo fetch 或 cargo build 后再运行 npm run notices。',
    );
  }
  const meta = JSON.parse(raw);
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const host = meta.packages.find(
    (p) => p.name === 'agentscript' && p.manifest_path.replaceAll('\\', '/').includes('/crates/host/'),
  );
  if (!host) throw new Error('在 cargo metadata 中找不到宿主包 crates/host 的 agentscript');

  // 只要 normal 依赖（cargo metadata 中常规依赖的 dep_kinds.kind 为 null）；
  // 不区分 target，保证所有发布平台用到的依赖都被收录。
  const seen = new Set();
  const queue = [host.id];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = nodes.get(id);
    if (!node) throw new Error(`cargo metadata 的 resolve 缺少节点 ${id}`);
    for (const dep of node.deps) {
      if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
    }
  }

  const packages = [];
  for (const id of seen) {
    if (id === host.id) continue;
    const pkg = byId.get(id);
    if (!pkg) throw new Error(`cargo metadata 缺少包 ${id}`);
    const dir = path.dirname(pkg.manifest_path);
    const files = fs.readdirSync(dir).filter(isLicenseFile).sort();
    const texts = files.map((file) => ({ file, text: readText(path.join(dir, file)) })).filter((t) => t.text.trim());
    packages.push({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license || '未声明',
      repository: pkg.repository || pkg.homepage || '',
      files,
      texts,
    });
  }
  return sortBy(packages, (p) => `${p.name}@${p.version}`);
}

// ---------- 扩展 JavaScript 依赖 ----------

function jsDependencies() {
  const lockFile = path.join(root, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  const entries = lock.packages || {};
  const ext = entries['packages/extension'];
  if (!ext) throw new Error('package-lock.json 缺少 packages/extension 条目（先运行 npm install）');

  const entryFor = (name) =>
    name === '@agentscript/core' ? entries['packages/core'] : entries[`node_modules/${name}`];

  const listed = new Map();
  const seen = new Set();
  const walk = (name) => {
    if (JS_NOT_BUNDLED.has(name) || seen.has(name)) return;
    seen.add(name);
    const entry = entryFor(name);
    if (!entry) throw new Error(`package-lock.json 缺少依赖 ${name} 的条目（先运行 npm install）`);
    const fullPath = name === '@agentscript/core' ? path.join(root, 'packages/core') : path.join(root, 'node_modules', name);
    if (!JS_FIRST_PARTY.has(name)) {
      const pkgFile = path.join(fullPath, 'package.json');
      if (!fs.existsSync(pkgFile)) throw new Error(`找不到已安装的依赖 ${name}（先运行 npm install）`);
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      const files = fs.readdirSync(fullPath).filter(isLicenseFile).sort();
      const texts = files
        .map((file) => {
          const filePath = path.join(fullPath, file);
          return fs.statSync(filePath).isFile()
            ? { file, text: readText(filePath) }
            : null;
        })
        .filter((t) => t && t.text.trim());
      const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || pkg.homepage || '';
      listed.set(name, {
        name,
        version: entry.version,
        license: pkg.license || (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type).join(' OR ') : '未声明'),
        repository: repo,
        author: typeof pkg.author === 'string' ? pkg.author : pkg.author?.name || '',
        files,
        texts,
      });
    }
    for (const dep of Object.keys(entry.dependencies || {})) walk(dep);
  };
  for (const dep of Object.keys(ext.dependencies || {})) walk(dep);
  return sortBy([...listed.values()], (p) => `${p.name}@${p.version}`);
}

// ---------- 汇总许可证文本 ----------

function collectTexts(packages, kind) {
  const byHash = new Map();
  for (const pkg of packages) {
    for (const { file, text } of pkg.texts) {
      const key = sha256(text);
      let entry = byHash.get(key);
      if (!entry) {
        entry = { text, license: pkg.license, packages: [], kind };
        byHash.set(key, entry);
      }
      entry.packages.push(`${pkg.name}@${pkg.version}（${file}）`);
    }
  }
  return [...byHash.values()];
}

function renderTable(packages) {
  const rows = ['| 包 | 版本 | 许可 | 源码仓库 |', '| --- | --- | --- | --- |'];
  for (const pkg of packages) {
    const repo = pkg.repository ? pkg.repository.replace(/\|/g, '\\|') : '—';
    rows.push(`| \`${pkg.name}\` | ${pkg.version} | ${pkg.license.replace(/\|/g, '\\|')} | ${repo} |`);
  }
  return rows.join('\n');
}

function renderMissing(packages) {
  const missing = packages.filter((p) => p.texts.length === 0);
  if (!missing.length) return '';
  const lines = [
    '## 缺少独立许可证文件的依赖',
    '',
    '以下包的发布内容中没有 LICENSE/COPYING 文件；许可信息取自其 package.json / Cargo 元数据，未附全文。',
    '',
    '| 包 | 版本 | 声明许可 | 作者 | 源码仓库 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const pkg of missing) {
    lines.push(
      `| \`${pkg.name}\` | ${pkg.version} | ${pkg.license} | ${pkg.author || '—'} | ${pkg.repository || '—'} |`,
    );
  }
  return lines.join('\n') + '\n';
}

function main() {
  const rust = rustDependencies();
  const js = jsDependencies();
  const texts = [...collectTexts(rust, 'Rust'), ...collectTexts(js, 'JavaScript')];
  texts.sort((a, b) => {
    const la = a.license.localeCompare(b.license, 'en');
    if (la !== 0) return la;
    return a.packages[0].localeCompare(b.packages[0], 'en');
  });

  const lines = [];
  lines.push('# 第三方软件声明');
  lines.push('');
  lines.push(
    '本文件由 `npm run notices`（`scripts/third-party-notices.mjs`）根据依赖清单自动生成，请勿手工编辑。',
  );
  lines.push('');
  lines.push(
    '范围：宿主 `agentscript` 二进制随附的 Rust 运行时依赖（含各目标平台依赖）与浏览器扩展构建产物中打包的 JavaScript 依赖。测试、构建工具与一方包 `@agentscript/core` 不在此列；`@agentscript/core` 与扩展、宿主同为本仓库代码，按根目录 `LICENSE`（MIT）分发。',
  );
  lines.push('');
  lines.push(`生成依据：\`Cargo.lock\` / \`cargo metadata --locked\` 与 \`package-lock.json\`。`);
  lines.push('');
  lines.push(`## 宿主（Rust）依赖（${rust.length} 个）`);
  lines.push('');
  lines.push(renderTable(rust));
  lines.push('');
  lines.push(`## 扩展（JavaScript）依赖（${js.length} 个）`);
  lines.push('');
  lines.push(renderTable(js));
  lines.push('');
  const missing = renderMissing([...rust, ...js]);
  if (missing) {
    lines.push(missing);
  }
  lines.push('## 许可证文本');
  lines.push('');
  lines.push(`以下按文本内容去重，共 ${texts.length} 份；同一份文本适用多个包时只列一次。`);
  lines.push('');
  for (const entry of texts) {
    lines.push(`### ${entry.license}`);
    lines.push('');
    lines.push(`适用包：${entry.packages.join('、')}`);
    lines.push('');
    lines.push('````text');
    lines.push(entry.text.replace(/\n$/, ''));
    lines.push('````');
    lines.push('');
  }

  const content = lines.join('\n').replace(/\n+$/, '\n');
  const checkMode = process.argv.includes('--check');
  const previous = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
  // 跨平台比较时忽略行尾差异（Windows 检出可能是 CRLF，生成结果固定 LF）
  const same = previous !== null && previous.replace(/\r\n?/g, '\n') === content;
  if (same) {
    console.log(`THIRD_PARTY_NOTICES.md 无变化（Rust ${rust.length} 个依赖，JS ${js.length} 个依赖）`);
    return;
  }
  if (checkMode) {
    console.error('THIRD_PARTY_NOTICES.md 与当前依赖清单不一致；请运行 npm run notices 并提交生成结果。');
    process.exit(1);
  }
  fs.writeFileSync(outFile, content);
  console.log(`已更新 THIRD_PARTY_NOTICES.md（Rust ${rust.length} 个依赖，JS ${js.length} 个依赖，文本 ${texts.length} 份）`);
}

main();
