// 向 Chrome Web Store 与 Firefox Add-ons（AMO）提交已发布的扩展包（ADR-0029）。
//
// 输入是 GitHub Release 已发布的扩展预构建产物（构建一次、多处分发）：
//   - agentscript-extension-chrome-X.Y.Z.zip
//   - agentscript-extension-firefox-X.Y.Z.xpi
//   - SHA256SUMS（上传前核对）
//
// Chrome 认证优先用 CHROME_ACCESS_TOKEN（工作流经 Workload Identity Federation 换取的
// 短期 access token），也可回退到 CHROME_SERVICE_ACCOUNT_JSON（服务账号 JSON key）。
// 两家商店都先做只读预查：目标版本已在审核中或已发布则跳过（部分失败重跑安全）。
// 凭据只从环境变量读取，日志与 job summary 不输出 token、私钥或 Authorization。
//
// 用法：node scripts/store-submit.mjs --version 0.7.5 --tag v0.7.5 --dir dist/release --store both [--dry-run]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const CHROME_ITEM_ID = 'hmaolijboalhgmjojebajfmgehmnlllj';
export const AMO_ADDON_ID = 'agentscript';
export const CHROME_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';

export const DEFAULTS = {
  chromeApiBase: 'https://chromewebstore.googleapis.com',
  googleTokenUrl: 'https://oauth2.googleapis.com/token',
  amoApiBase: 'https://addons.mozilla.org/api/v5',
  pollIntervalMs: 5000,
  chromeUploadTimeoutMs: 300_000,
  amoValidationTimeoutMs: 600_000,
};

export const STORE_LINKS = {
  chrome: 'https://chrome.google.com/webstore/devconsole/',
  firefox: 'https://addons.mozilla.org/developers/addon/agentscript/versions/',
};

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function nowSeconds(now) {
  return Math.floor((now ?? Date.now()) / 1000);
}

function redactErrorText(text, limit = 300) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// Chrome Web Store（API v2，服务账号 JWT）
// ---------------------------------------------------------------------------

function parseServiceAccount(input) {
  let sa;
  try {
    sa = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    throw new Error('CHROME_SERVICE_ACCOUNT_JSON 不是合法 JSON（应为服务账号 JSON key 全文）');
  }
  if (!sa?.client_email || !sa?.private_key) {
    throw new Error('CHROME_SERVICE_ACCOUNT_JSON 缺少 client_email 或 private_key');
  }
  return sa;
}

export function makeChromeJwt({ clientEmail, privateKey, tokenUrl = DEFAULTS.googleTokenUrl, now } = {}) {
  const iat = nowSeconds(now);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({ iss: clientEmail, scope: CHROME_SCOPE, aud: tokenUrl, iat, exp: iat + 3600 })
  );
  const input = `${header}.${claims}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${signature}`;
}

export async function getChromeAccessToken({
  serviceAccount,
  tokenUrl = DEFAULTS.googleTokenUrl,
  fetchImpl = fetch,
  now,
} = {}) {
  const sa = parseServiceAccount(serviceAccount);
  const assertion = makeChromeJwt({
    clientEmail: sa.client_email,
    privateKey: sa.private_key,
    tokenUrl,
    now,
  });
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 错误体按文本截断展示
  }
  if (!res.ok) {
    const detail = data?.error_description || data?.error || redactErrorText(text);
    throw new Error(`Google OAuth 换取 access token 失败（HTTP ${res.status}）：${detail}`);
  }
  if (!data?.access_token) throw new Error('Google OAuth 响应缺少 access_token');
  return data.access_token;
}

async function chromeJson(fetchImpl, url, { token, method = 'GET', body, headers = {} } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 错误体按文本截断展示
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || redactErrorText(text);
    const status = data?.error?.status ? ` ${data.error.status}` : '';
    throw new Error(
      `Chrome Web Store API ${method} ${new URL(url).pathname} 失败（HTTP ${res.status}${status}）：${msg}`
    );
  }
  return data ?? {};
}

export function chromeVersionsIn(status) {
  const found = [];
  const sources = [
    ['publishedItemRevisionStatus', 'published'],
    ['submittedItemRevisionStatus', 'submitted'],
  ];
  for (const [key, kind] of sources) {
    for (const channel of status?.[key]?.distributionChannels ?? []) {
      if (channel?.crxVersion) found.push({ kind, version: channel.crxVersion });
    }
  }
  return found;
}

export async function submitChrome({
  version,
  zipPath,
  publisherId = process.env.CHROME_PUBLISHER_ID,
  itemId = process.env.CHROME_ITEM_ID || CHROME_ITEM_ID,
  accessToken = process.env.CHROME_ACCESS_TOKEN,
  serviceAccount = process.env.CHROME_SERVICE_ACCOUNT_JSON,
  apiBase = process.env.CHROME_API_BASE || DEFAULTS.chromeApiBase,
  uploadBase = process.env.CHROME_UPLOAD_BASE || apiBase,
  tokenUrl = process.env.GOOGLE_TOKEN_URL || DEFAULTS.googleTokenUrl,
  dryRun = false,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = DEFAULTS.pollIntervalMs,
  uploadTimeoutMs = DEFAULTS.chromeUploadTimeoutMs,
} = {}) {
  const providedToken = typeof accessToken === 'string' ? accessToken.trim() : '';
  if (!publisherId || (!providedToken && !serviceAccount)) {
    if (dryRun) {
      return {
        store: 'chrome',
        status: 'dry-run',
        detail:
          '未设置 CHROME_PUBLISHER_ID 与 Chrome 凭据（CHROME_ACCESS_TOKEN / CHROME_SERVICE_ACCOUNT_JSON），跳过商店预查',
      };
    }
    throw new Error(
      '缺少 CHROME_PUBLISHER_ID 或 Chrome 凭据（CHROME_ACCESS_TOKEN 或 CHROME_SERVICE_ACCOUNT_JSON，来自 GitHub Environment variable/secret）'
    );
  }
  const token = providedToken
    ? providedToken
    : await getChromeAccessToken({ serviceAccount, tokenUrl, fetchImpl });
  const base = `${apiBase}/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}`;
  const status = await chromeJson(fetchImpl, `${base}:fetchStatus`, { token });
  const hit = chromeVersionsIn(status).find((item) => item.version === version);
  if (hit) {
    return {
      store: 'chrome',
      status: 'skipped',
      detail: `Chrome Web Store 已有版本 ${version}（${hit.kind === 'published' ? '已发布' : '审核中/已提交'}）`,
      state: hit.kind,
      link: STORE_LINKS.chrome,
    };
  }
  const notes = [];
  if (status.takenDown) notes.push('商店状态：已下架（takenDown）');
  if (status.warned) notes.push('商店状态：已警告（warned）');
  if (dryRun) {
    return {
      store: 'chrome',
      status: 'dry-run',
      detail: `将通过 upload → publish 提交版本 ${version} 审核（DEFAULT_PUBLISH）`,
      notes,
    };
  }
  const zip = fs.readFileSync(zipPath);
  const upload = await chromeJson(
    fetchImpl,
    `${uploadBase}/upload/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}:upload`,
    {
      token,
      method: 'POST',
      body: zip,
      headers: { 'Content-Type': 'application/zip' },
    }
  );
  let uploadState = upload.uploadState || '';
  if (uploadState === 'IN_PROGRESS' || uploadState === 'UPLOAD_IN_PROGRESS') {
    const deadline = Date.now() + uploadTimeoutMs;
    for (;;) {
      if (Date.now() >= deadline) {
        throw new Error(`Chrome Web Store 上传轮询超时（${Math.round(uploadTimeoutMs / 1000)} 秒）`);
      }
      await sleep(pollIntervalMs);
      const latest = await chromeJson(fetchImpl, `${base}:fetchStatus`, { token });
      uploadState = latest.lastAsyncUploadState || '';
      if (uploadState === 'SUCCEEDED') break;
      if (uploadState === 'FAILED') throw new Error('Chrome Web Store 上传失败（uploadState=FAILED）');
    }
  } else if (uploadState === 'FAILED') {
    throw new Error('Chrome Web Store 上传失败（uploadState=FAILED）');
  } else if (uploadState && uploadState !== 'SUCCEEDED' && uploadState !== 'UPLOAD_STATE_UNSPECIFIED') {
    throw new Error(`Chrome Web Store 上传返回意外状态：${uploadState}`);
  }

  const published = await chromeJson(fetchImpl, `${base}:publish`, {
    token,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH', skipReview: false, blockOnWarnings: false }),
  });
  const warnings = (published.warningInfo?.warnings ?? []).map((w) => ({
    reason: w.reason || 'warning',
    description: w.description || '',
  }));
  return {
    store: 'chrome',
    status: 'submitted',
    detail: `已上传版本 ${version} 并提交审核（state=${published.state || 'UNKNOWN'}）`,
    state: published.state || '',
    warnings,
    notes,
    link: STORE_LINKS.chrome,
  };
}

// ---------------------------------------------------------------------------
// Firefox Add-ons / AMO（API v5，API key + secret 的 HS256 JWT）
// ---------------------------------------------------------------------------

export function makeAmoJwt({ apiKey, apiSecret, now, jti = crypto.randomUUID() } = {}) {
  if (!apiKey || !apiSecret) throw new Error('缺少 AMO_API_KEY / AMO_API_SECRET');
  const iat = nowSeconds(now);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: apiKey, jti, iat, exp: iat + 60 }));
  const input = `${header}.${claims}`;
  const signature = crypto.createHmac('sha256', apiSecret).update(input).digest('base64url');
  return `${input}.${signature}`;
}

function formatAmoError(data, text) {
  if (!data || typeof data !== 'object') return redactErrorText(text);
  if (typeof data.detail === 'string' && data.detail) return data.detail;
  const parts = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === 'detail') continue;
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      if (typeof item === 'string') parts.push(`${key}: ${item}`);
    }
  }
  return parts.length ? redactErrorText(parts.join('；'), 500) : redactErrorText(JSON.stringify(data), 500);
}

function formatAmoValidation(validation) {
  const errors = (validation?.errors ?? [])
    .map((e) => e?.message || e?.description)
    .filter(Boolean);
  const warnings = (validation?.warnings ?? [])
    .map((w) => w?.message || w?.description)
    .filter(Boolean);
  let out = errors.length ? errors.join('；') : '无错误详情';
  if (warnings.length) out += `（警告：${warnings.join('；')}）`;
  return redactErrorText(out, 600);
}

async function amoRequest(fetchImpl, url, { apiKey, apiSecret, method = 'GET', body, headers = {} } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `JWT ${makeAmoJwt({ apiKey, apiSecret })}`, ...headers },
    body,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 错误体按文本截断展示
  }
  if (!res.ok) {
    throw new Error(
      `AMO API ${method} ${new URL(url).pathname} 失败（HTTP ${res.status}）：${formatAmoError(data, text)}`
    );
  }
  return data ?? {};
}

async function amoVersionExists({ apiBase, addonId, version, auth, fetchImpl }) {
  let url = `${apiBase}/addons/addon/${encodeURIComponent(addonId)}/versions/?page_size=50`;
  for (let page = 0; page < 10 && url; page += 1) {
    const data = await amoRequest(fetchImpl, url, auth);
    for (const item of data.results ?? []) {
      if (item?.version === version) return true;
    }
    url = data.next || null;
  }
  return false;
}

export function defaultSourceArchive({ version, tag, cwd = root } = {}) {
  const prefix = `agentscript-${version}/`;
  let data;
  try {
    data = execFileSync('git', ['archive', '--format=zip', `--prefix=${prefix}`, tag], {
      cwd,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`生成 AMO 源码包失败（git archive ${tag}）：${redactErrorText(stderr)}`);
  }
  return { filename: `agentscript-${version}-source.zip`, data };
}

export async function submitFirefox({
  version,
  tag = `v${version}`,
  xpiPath,
  apiKey = process.env.AMO_API_KEY,
  apiSecret = process.env.AMO_API_SECRET,
  addonId = process.env.AMO_ADDON_ID || AMO_ADDON_ID,
  apiBase = process.env.AMO_API_BASE || DEFAULTS.amoApiBase,
  dryRun = false,
  sourceArchive,
  buildSourceArchive = defaultSourceArchive,
  cwd = root,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollIntervalMs = DEFAULTS.pollIntervalMs,
  validationTimeoutMs = DEFAULTS.amoValidationTimeoutMs,
} = {}) {
  if (!apiKey || !apiSecret) {
    if (dryRun) {
      return {
        store: 'firefox',
        status: 'dry-run',
        detail: '未设置 AMO_API_KEY / AMO_API_SECRET，跳过商店预查',
      };
    }
    throw new Error('缺少 AMO_API_KEY 或 AMO_API_SECRET（GitHub Environment secrets）');
  }
  const auth = { apiKey, apiSecret };
  if (await amoVersionExists({ apiBase, addonId, version, auth, fetchImpl })) {
    return {
      store: 'firefox',
      status: 'skipped',
      detail: `Firefox Add-ons 已有版本 ${version}（已提交或已发布）`,
      link: STORE_LINKS.firefox,
    };
  }
  if (dryRun) {
    return {
      store: 'firefox',
      status: 'dry-run',
      detail: `将上传 XPI 与源码包，创建版本 ${version} 并提交审核`,
    };
  }

  const xpi = fs.readFileSync(xpiPath);
  const uploadForm = new FormData();
  uploadForm.append('upload', new Blob([xpi], { type: 'application/x-xpinstall' }), path.basename(xpiPath));
  uploadForm.append('channel', 'listed');
  const uploaded = await amoRequest(fetchImpl, `${apiBase}/addons/upload/`, {
    ...auth,
    method: 'POST',
    body: uploadForm,
  });
  const uuid = uploaded.uuid;
  if (!uuid) throw new Error('AMO 上传响应缺少 uuid');

  let detail = uploaded;
  const deadline = Date.now() + validationTimeoutMs;
  while (detail.processed !== true) {
    if (Date.now() >= deadline) {
      throw new Error(`AMO 校验轮询超时（${Math.round(validationTimeoutMs / 1000)} 秒）`);
    }
    await sleep(pollIntervalMs);
    detail = await amoRequest(fetchImpl, `${apiBase}/addons/upload/${encodeURIComponent(uuid)}/`, auth);
  }
  if (detail.valid !== true) {
    throw new Error(`AMO 校验未通过：${formatAmoValidation(detail.validation)}`);
  }

  const source = sourceArchive ?? buildSourceArchive({ version, tag, cwd });
  const versionForm = new FormData();
  versionForm.append('upload', uuid);
  versionForm.append('source', new Blob([source.data], { type: 'application/zip' }), source.filename);
  const created = await amoRequest(
    fetchImpl,
    `${apiBase}/addons/addon/${encodeURIComponent(addonId)}/versions/`,
    { ...auth, method: 'POST', body: versionForm }
  );
  return {
    store: 'firefox',
    status: 'submitted',
    detail: `已上传 XPI、附源码包 ${source.filename} 并创建版本 ${created.version || version} 提交审核`,
    link: created.edit_url || STORE_LINKS.firefox,
  };
}

// ---------------------------------------------------------------------------
// 本地校验、汇总与 CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      out.dryRun = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`不认识的参数：${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
    out[arg.slice(2)] = value;
    i += 1;
  }
  return out;
}

export function resolveStores(store) {
  if (store === 'both') return ['chrome', 'firefox'];
  if (store === 'chrome' || store === 'firefox') return [store];
  throw new Error(`--store 必须是 chrome、firefox 或 both，实际：${store ?? '(缺失)'}`);
}

export function verifyReleaseAssets(dir, version) {
  const chromeZip = path.join(dir, `agentscript-extension-chrome-${version}.zip`);
  const firefoxXpi = path.join(dir, `agentscript-extension-firefox-${version}.xpi`);
  for (const file of [chromeZip, firefoxXpi]) {
    if (!fs.existsSync(file)) throw new Error(`找不到扩展发布资产：${file}`);
  }
  const sumsPath = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath)) throw new Error(`找不到 ${sumsPath}`);
  const sums = new Map();
  for (const line of fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match) sums.set(match[2].trim(), match[1]);
  }
  for (const file of [chromeZip, firefoxXpi]) {
    const name = path.basename(file);
    const expected = sums.get(name);
    if (!expected) throw new Error(`SHA256SUMS 缺少 ${name}`);
    if (sha256File(file) !== expected) throw new Error(`${name} 的 SHA-256 与 SHA256SUMS 不一致`);
  }
  return { chromeZip, firefoxXpi };
}

function escapeCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ');
}

export function formatSummary(results, { version, tag } = {}) {
  const labels = { chrome: 'Chrome Web Store', firefox: 'Firefox Add-ons' };
  const statusLabels = {
    submitted: '已提交审核',
    skipped: '跳过（已有该版本）',
    'dry-run': 'dry-run',
    failed: '失败',
  };
  const lines = [`## 扩展商店提交 ${tag ?? ''}`.trim(), '', '| 商店 | 结果 | 详情 |', '| --- | --- | --- |'];
  for (const r of results) {
    const detail =
      r.status === 'failed' ? r.error : [r.detail, ...(r.notes ?? [])].filter(Boolean).join('；');
    lines.push(`| ${labels[r.store] ?? r.store} | ${statusLabels[r.status] ?? r.status} | ${escapeCell(detail)} |`);
  }
  const warnings = results.flatMap((r) => (r.warnings ?? []).map((w) => ({ store: r.store, ...w })));
  if (warnings.length) {
    lines.push('', '**警告**：');
    for (const w of warnings) lines.push(`- ${labels[w.store] ?? w.store}：${w.reason} — ${w.description}`);
  }
  const links = results.filter((r) => r.link).map((r) => `${labels[r.store] ?? r.store}：${r.link}`);
  if (links.length) lines.push('', `审核/管理入口：${links.join(' · ')}`);
  return `${lines.join('\n')}\n`;
}

export async function runStoreSubmit({
  version,
  tag,
  dir = path.join(root, 'dist', 'release'),
  store = 'both',
  dryRun = false,
  env = process.env,
  log = (m) => console.log(m),
  ...overrides
} = {}) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`--version 必须是三段式 X.Y.Z，实际：${version ?? '(缺失)'}`);
  }
  const resolvedTag = tag ?? `v${version}`;
  if (resolvedTag !== `v${version}`) {
    throw new Error(`--tag 必须等于 v${version}，实际：${resolvedTag}`);
  }
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (rootPkg.version !== version) {
    throw new Error(`根 package.json 版本 ${rootPkg.version} 与 --version ${version} 不一致`);
  }
  const stores = resolveStores(store);
  const absDir = path.isAbsolute(dir) ? dir : path.join(root, dir);
  const { chromeZip, firefoxXpi } = verifyReleaseAssets(absDir, version);

  const results = [];
  for (const name of stores) {
    try {
      if (name === 'chrome') {
        results.push(
          await submitChrome({
            version,
            zipPath: chromeZip,
            publisherId: env.CHROME_PUBLISHER_ID,
            itemId: env.CHROME_ITEM_ID || CHROME_ITEM_ID,
            accessToken: env.CHROME_ACCESS_TOKEN,
            serviceAccount: env.CHROME_SERVICE_ACCOUNT_JSON,
            apiBase: env.CHROME_API_BASE || DEFAULTS.chromeApiBase,
            uploadBase: env.CHROME_UPLOAD_BASE || env.CHROME_API_BASE || DEFAULTS.chromeApiBase,
            tokenUrl: env.GOOGLE_TOKEN_URL || DEFAULTS.googleTokenUrl,
            dryRun,
            ...overrides,
          })
        );
      } else {
        results.push(
          await submitFirefox({
            version,
            tag: resolvedTag,
            xpiPath: firefoxXpi,
            apiKey: env.AMO_API_KEY,
            apiSecret: env.AMO_API_SECRET,
            addonId: env.AMO_ADDON_ID || AMO_ADDON_ID,
            apiBase: env.AMO_API_BASE || DEFAULTS.amoApiBase,
            dryRun,
            ...overrides,
          })
        );
      }
    } catch (err) {
      results.push({ store: name, status: 'failed', error: redactErrorText(err?.message || String(err), 600) });
    }
  }
  for (const r of results) {
    const line =
      r.status === 'failed'
        ? `${r.store}: failed — ${r.error}`
        : `${r.store}: ${r.status} — ${r.detail}`;
    log(line);
    for (const w of r.warnings ?? []) log(`  warning: ${w.reason} — ${w.description}`);
  }
  return { ok: results.every((r) => r.status !== 'failed'), results };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const tag = args.tag ?? (args.version ? `v${args.version}` : undefined);
    const outcome = await runStoreSubmit({
      version: args.version,
      tag,
      dir: args.dir ?? 'dist/release',
      store: args.store ?? 'both',
      dryRun: args.dryRun,
    });
    const summary = formatSummary(outcome.results, { version: args.version, tag });
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (!outcome.ok) process.exit(1);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
