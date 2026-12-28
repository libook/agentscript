// scripts/store-submit.mjs 的单元测试：Chrome/AMO 预查跳过、上传→轮询→提交、
// 源码包 multipart、警告与超时、dry-run 只读、凭据不落输出、git archive 源码包。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AMO_ADDON_ID,
  CHROME_ITEM_ID,
  CHROME_SCOPE,
  defaultSourceArchive,
  formatSummary,
  parseArgs,
  runStoreSubmit,
  submitChrome,
  submitFirefox,
  verifyReleaseAssets,
} from './store-submit.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeAssets(tag, version, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agentscript-store-${tag}-`));
  const chromeZip = path.join(dir, `agentscript-extension-chrome-${version}.zip`);
  const firefoxXpi = path.join(dir, `agentscript-extension-firefox-${version}.xpi`);
  fs.writeFileSync(chromeZip, files.chrome ?? Buffer.from('PK-chrome'));
  fs.writeFileSync(firefoxXpi, files.firefox ?? Buffer.from('PK-firefox'));
  const sums = [chromeZip, firefoxXpi]
    .map((file) => `${sha256(fs.readFileSync(file))}  ${path.basename(file)}`)
    .join('\n');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sums}\n`);
  return { dir, chromeZip, firefoxXpi };
}

let cachedServiceAccount;
function serviceAccount() {
  if (!cachedServiceAccount) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    cachedServiceAccount = JSON.stringify({
      type: 'service_account',
      client_email: 'ci@example.iam.gserviceaccount.com',
      private_key: pem,
    });
  }
  return cachedServiceAccount;
}

async function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const record = {
        method: req.method,
        path: `${url.pathname}${url.search}`,
        pathname: url.pathname,
        headers: req.headers,
        body,
      };
      requests.push(record);
      let out;
      try {
        out = handler(record);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err) } }));
        return;
      }
      if (out === undefined) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('parseArgs 支持 --dry-run 布尔开关并拒绝未知参数或缺值', () => {
  assert.deepEqual(parseArgs(['--version', '0.7.5', '--dry-run']), { dryRun: true, version: '0.7.5' });
  assert.throws(() => parseArgs(['--version']), /缺少值/);
  assert.throws(() => parseArgs(['foo']), /不认识的参数/);
});

test('verifyReleaseAssets 核对 SHA256SUMS 并拒绝缺失或不一致的资产', () => {
  const version = '0.7.5';
  const assets = makeAssets('verify', version);
  const verified = verifyReleaseAssets(assets.dir, version);
  assert.equal(verified.chromeZip, assets.chromeZip);
  assert.equal(verified.firefoxXpi, assets.firefoxXpi);

  fs.writeFileSync(assets.firefoxXpi, 'tampered');
  assert.throws(() => verifyReleaseAssets(assets.dir, version), /SHA-256 与 SHA256SUMS 不一致/);

  const other = makeAssets('missing', version);
  fs.rmSync(other.chromeZip);
  assert.throws(() => verifyReleaseAssets(other.dir, version), /找不到扩展发布资产/);

  const noSums = makeAssets('nosums', version);
  fs.writeFileSync(path.join(noSums.dir, 'SHA256SUMS'), '');
  assert.throws(() => verifyReleaseAssets(noSums.dir, version), /SHA256SUMS 缺少/);
});

test('submitChrome 预查发现目标版本已提交时跳过且不上传', async () => {
  const version = '0.7.5';
  const mock = await startMock(({ method, pathname }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'test-token' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) {
      return {
        body: { submittedItemRevisionStatus: { distributionChannels: [{ crxVersion: version }] } },
      };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('chrome-skip', version);
    const result = await submitChrome({
      version,
      zipPath: assets.chromeZip,
      publisherId: 'pub-1',
      itemId: CHROME_ITEM_ID,
      serviceAccount: serviceAccount(),
      apiBase: mock.url,
      uploadBase: mock.url,
      tokenUrl: `${mock.url}/token`,
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.detail, /已有版本 0\.7\.5（审核中\/已提交）/);
    assert.equal(mock.requests.some((r) => r.pathname.includes(':upload') || r.pathname.includes(':publish')), false);

    const tokenReq = mock.requests.find((r) => r.pathname === '/token');
    const params = new URLSearchParams(tokenReq.body.toString('utf8'));
    assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [, claimsPart] = params.get('assertion').split('.');
    const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'));
    assert.equal(claims.iss, 'ci@example.iam.gserviceaccount.com');
    assert.equal(claims.scope, CHROME_SCOPE);
    assert.equal(claims.aud, `${mock.url}/token`);
  } finally {
    await mock.close();
  }
});

test('submitChrome 提供 CHROME_ACCESS_TOKEN（WIF）时直接调用 API，优先于服务账号且不换取 token', async () => {
  const version = '0.7.5';
  const mock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) {
      return {
        body: { publishedItemRevisionStatus: { distributionChannels: [{ crxVersion: version }] } },
      };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('chrome-wif', version);
    const result = await submitChrome({
      version,
      zipPath: assets.chromeZip,
      publisherId: 'pub-1',
      itemId: CHROME_ITEM_ID,
      accessToken: '  wif-access-token  ',
      serviceAccount: serviceAccount(),
      apiBase: mock.url,
      tokenUrl: `${mock.url}/token`,
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.detail, /已有版本 0\.7\.5（已发布）/);
    assert.equal(mock.requests.some((r) => r.pathname === '/token'), false);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].headers.authorization, 'Bearer wif-access-token');
  } finally {
    await mock.close();
  }
});

test('submitChrome 上传→轮询→提交审核并记录 warnings', async () => {
  const version = '0.7.5';
  let statusCalls = 0;
  const mock = await startMock(({ method, pathname, body }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'test-token' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) {
      statusCalls += 1;
      if (statusCalls === 1) {
        return { body: { publishedItemRevisionStatus: { distributionChannels: [{ crxVersion: '0.7.4' }] } } };
      }
      return { body: { lastAsyncUploadState: 'SUCCEEDED' } };
    }
    if (method === 'POST' && pathname.endsWith(':upload')) {
      assert.equal(body.toString('utf8'), 'PK-chrome');
      return { body: { uploadState: 'IN_PROGRESS', itemId: CHROME_ITEM_ID } };
    }
    if (method === 'POST' && pathname.endsWith(':publish')) {
      assert.deepEqual(JSON.parse(body.toString('utf8')), {
        publishType: 'DEFAULT_PUBLISH',
        skipReview: false,
        blockOnWarnings: false,
      });
      return {
        body: {
          state: 'PENDING_REVIEW',
          warningInfo: { warnings: [{ reason: 'manifest_warning', description: '示例警告' }] },
        },
      };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('chrome-flow', version);
    const result = await submitChrome({
      version,
      zipPath: assets.chromeZip,
      publisherId: 'pub-1',
      itemId: CHROME_ITEM_ID,
      serviceAccount: serviceAccount(),
      apiBase: mock.url,
      uploadBase: mock.url,
      tokenUrl: `${mock.url}/token`,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(result.status, 'submitted');
    assert.equal(result.state, 'PENDING_REVIEW');
    assert.deepEqual(result.warnings, [{ reason: 'manifest_warning', description: '示例警告' }]);
    assert.equal(statusCalls, 2);
    for (const r of mock.requests.filter((x) => x.pathname !== '/token')) {
      assert.equal(r.headers.authorization, 'Bearer test-token');
    }
  } finally {
    await mock.close();
  }
});

test('submitChrome 处理上传失败、轮询超时与 dry-run', async () => {
  const version = '0.7.5';
  const assets = makeAssets('chrome-errors', version);

  const failedMock = await startMock(({ method, pathname }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'test-token' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) return { body: {} };
    if (method === 'POST' && pathname.endsWith(':upload')) return { body: { uploadState: 'FAILED' } };
    return undefined;
  });
  try {
    await assert.rejects(
      submitChrome({
        version,
        zipPath: assets.chromeZip,
        publisherId: 'pub-1',
        serviceAccount: serviceAccount(),
        apiBase: failedMock.url,
        tokenUrl: `${failedMock.url}/token`,
      }),
      /上传失败（uploadState=FAILED）/
    );
  } finally {
    await failedMock.close();
  }

  const timeoutMock = await startMock(({ method, pathname }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'test-token' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) {
      return { body: { lastAsyncUploadState: 'IN_PROGRESS' } };
    }
    if (method === 'POST' && pathname.endsWith(':upload')) {
      return { body: { uploadState: 'UPLOAD_IN_PROGRESS' } };
    }
    return undefined;
  });
  try {
    await assert.rejects(
      submitChrome({
        version,
        zipPath: assets.chromeZip,
        publisherId: 'pub-1',
        serviceAccount: serviceAccount(),
        apiBase: timeoutMock.url,
        tokenUrl: `${timeoutMock.url}/token`,
        uploadTimeoutMs: 20,
        pollIntervalMs: 5,
      }),
      /轮询超时/
    );
  } finally {
    await timeoutMock.close();
  }

  const dryMock = await startMock(({ method, pathname }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'test-token' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) return { body: {} };
    return undefined;
  });
  try {
    const result = await submitChrome({
      version,
      zipPath: assets.chromeZip,
      publisherId: 'pub-1',
      serviceAccount: serviceAccount(),
      apiBase: dryMock.url,
      tokenUrl: `${dryMock.url}/token`,
      dryRun: true,
    });
    assert.equal(result.status, 'dry-run');
    assert.equal(
      dryMock.requests.some((r) => r.pathname.includes(':upload') || r.pathname.includes(':publish')),
      false
    );
  } finally {
    await dryMock.close();
  }

  const noCreds = await submitChrome({
    version,
    zipPath: assets.chromeZip,
    publisherId: '',
    accessToken: '',
    serviceAccount: '',
    dryRun: true,
  });
  assert.equal(noCreds.status, 'dry-run');
  assert.match(noCreds.detail, /跳过商店预查/);

  await assert.rejects(
    submitChrome({
      version,
      zipPath: assets.chromeZip,
      publisherId: 'pub-1',
      accessToken: '',
      serviceAccount: '',
    }),
    /CHROME_ACCESS_TOKEN/
  );
});

test('submitFirefox 预查发现目标版本时跳过且不上传', async () => {
  const version = '0.7.5';
  const mock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [{ version: '0.7.4' }, { version }], next: null } };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('amo-skip', version);
    const result = await submitFirefox({
      version,
      xpiPath: assets.firefoxXpi,
      apiKey: 'amo-key',
      apiSecret: 'amo-secret',
      apiBase: `${mock.url}/api/v5`,
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.detail, /已有版本 0\.7\.5/);
    assert.equal(mock.requests.some((r) => r.pathname.includes('/addons/upload/')), false);
    assert.match(mock.requests[0].headers.authorization, /^JWT /);
  } finally {
    await mock.close();
  }
});

test('submitFirefox 上传 XPI→轮询校验→附源码包创建版本', async () => {
  const version = '0.7.5';
  let detailCalls = 0;
  const mock = await startMock(({ method, pathname, body }) => {
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [{ version: '0.7.4' }], next: null } };
    }
    if (method === 'POST' && pathname === '/api/v5/addons/upload/') {
      const raw = body.toString('utf8');
      assert.ok(raw.includes('name="upload"'));
      assert.ok(raw.includes('filename="agentscript-extension-firefox-0.7.5.xpi"'));
      assert.ok(raw.includes('name="channel"'));
      assert.ok(raw.includes('listed'));
      return { body: { uuid: 'uuid-1', valid: null, processed: false } };
    }
    if (method === 'GET' && pathname === '/api/v5/addons/upload/uuid-1/') {
      detailCalls += 1;
      return { body: detailCalls === 1 ? { processed: false, valid: null } : { processed: true, valid: true } };
    }
    if (method === 'POST' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      const raw = body.toString('utf8');
      assert.ok(raw.includes('name="upload"'));
      assert.ok(raw.includes('uuid-1'));
      assert.ok(raw.includes('name="source"'));
      assert.ok(raw.includes('filename="agentscript-0.7.5-source.zip"'));
      return {
        body: {
          version,
          edit_url: 'https://addons.mozilla.org/en-US/developers/addon/agentscript/versions/1',
        },
      };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('amo-flow', version);
    const result = await submitFirefox({
      version,
      tag: `v${version}`,
      xpiPath: assets.firefoxXpi,
      apiKey: 'amo-key',
      apiSecret: 'amo-secret',
      apiBase: `${mock.url}/api/v5`,
      pollIntervalMs: 1,
      sleep: async () => {},
      sourceArchive: { filename: `agentscript-${version}-source.zip`, data: Buffer.from('PK-source') },
    });
    assert.equal(result.status, 'submitted');
    assert.match(result.detail, /源码包 agentscript-0\.7\.5-source\.zip/);
    assert.equal(result.link, 'https://addons.mozilla.org/en-US/developers/addon/agentscript/versions/1');
    assert.equal(detailCalls, 2);

    const jwt = mock.requests[0].headers.authorization.replace(/^JWT /, '');
    const [headerPart, claimsPart, sigPart] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')), {
      alg: 'HS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'));
    assert.equal(claims.iss, 'amo-key');
    assert.ok(claims.exp - claims.iat <= 60);
    const expected = crypto
      .createHmac('sha256', 'amo-secret')
      .update(`${headerPart}.${claimsPart}`)
      .digest('base64url');
    assert.equal(sigPart, expected);
  } finally {
    await mock.close();
  }
});

test('submitFirefox 处理校验失败、轮询超时与 dry-run', async () => {
  const version = '0.7.5';
  const assets = makeAssets('amo-errors', version);

  const invalidMock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [], next: null } };
    }
    if (method === 'POST' && pathname === '/api/v5/addons/upload/') {
      return {
        body: {
          uuid: 'uuid-bad',
          processed: true,
          valid: false,
          validation: { errors: [{ message: 'manifest.json is invalid' }], warnings: [] },
        },
      };
    }
    return undefined;
  });
  try {
    await assert.rejects(
      submitFirefox({
        version,
        xpiPath: assets.firefoxXpi,
        apiKey: 'k',
        apiSecret: 's',
        apiBase: `${invalidMock.url}/api/v5`,
        sleep: async () => {},
      }),
      /AMO 校验未通过：manifest\.json is invalid/
    );
  } finally {
    await invalidMock.close();
  }

  const timeoutMock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [], next: null } };
    }
    if (method === 'POST' && pathname === '/api/v5/addons/upload/') {
      return { body: { uuid: 'uuid-slow', processed: false } };
    }
    if (method === 'GET' && pathname === '/api/v5/addons/upload/uuid-slow/') {
      return { body: { processed: false } };
    }
    return undefined;
  });
  try {
    await assert.rejects(
      submitFirefox({
        version,
        xpiPath: assets.firefoxXpi,
        apiKey: 'k',
        apiSecret: 's',
        apiBase: `${timeoutMock.url}/api/v5`,
        validationTimeoutMs: 20,
        pollIntervalMs: 5,
      }),
      /校验轮询超时/
    );
  } finally {
    await timeoutMock.close();
  }

  const noCreds = await submitFirefox({
    version,
    xpiPath: assets.firefoxXpi,
    apiKey: '',
    apiSecret: '',
    dryRun: true,
  });
  assert.equal(noCreds.status, 'dry-run');
  assert.match(noCreds.detail, /跳过商店预查/);

  const dryMock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [], next: null } };
    }
    return undefined;
  });
  try {
    const result = await submitFirefox({
      version,
      xpiPath: assets.firefoxXpi,
      apiKey: 'k',
      apiSecret: 's',
      apiBase: `${dryMock.url}/api/v5`,
      dryRun: true,
    });
    assert.equal(result.status, 'dry-run');
    assert.equal(dryMock.requests.some((r) => r.method === 'POST'), false);
  } finally {
    await dryMock.close();
  }
});

test('runStoreSubmit 两家都尝试、汇总失败与成功，且输出不含凭据', async () => {
  const version = repoVersion;
  const mock = await startMock(({ method, pathname }) => {
    if (method === 'POST' && pathname === '/token') return { body: { access_token: 'secret-token-123' } };
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) return { body: {} };
    if (method === 'POST' && pathname.endsWith(':upload')) {
      return { status: 500, body: { error: { message: 'upload exploded' } } };
    }
    if (method === 'GET' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return { body: { results: [], next: null } };
    }
    if (method === 'POST' && pathname === '/api/v5/addons/upload/') {
      return { body: { uuid: 'uuid-ok', processed: true, valid: true } };
    }
    if (method === 'POST' && pathname === `/api/v5/addons/addon/${AMO_ADDON_ID}/versions/`) {
      return {
        body: {
          version,
          edit_url: 'https://addons.mozilla.org/developers/addon/agentscript/versions/9',
        },
      };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('run', version);
    const logs = [];
    const outcome = await runStoreSubmit({
      version,
      tag: `v${version}`,
      dir: assets.dir,
      store: 'both',
      env: {
        CHROME_PUBLISHER_ID: 'pub-1',
        CHROME_SERVICE_ACCOUNT_JSON: serviceAccount(),
        CHROME_API_BASE: mock.url,
        GOOGLE_TOKEN_URL: `${mock.url}/token`,
        AMO_API_KEY: 'amo-key',
        AMO_API_SECRET: 'amo-secret-value',
        AMO_API_BASE: `${mock.url}/api/v5`,
      },
      log: (m) => logs.push(m),
      sourceArchive: { filename: `agentscript-${version}-source.zip`, data: Buffer.from('PK-source') },
    });
    assert.equal(outcome.ok, false);
    assert.deepEqual(
      outcome.results.map((r) => [r.store, r.status]),
      [
        ['chrome', 'failed'],
        ['firefox', 'submitted'],
      ]
    );
    assert.match(outcome.results[0].error, /upload exploded/);
    const summary = formatSummary(outcome.results, { version, tag: `v${version}` });
    assert.match(summary, /Chrome Web Store \| 失败/);
    assert.match(summary, /Firefox Add-ons \| 已提交审核/);
    assert.match(summary, /审核\/管理入口/);
    const combined = `${logs.join('\n')}\n${summary}`;
    for (const secret of ['secret-token-123', 'amo-secret-value', 'PRIVATE KEY']) {
      assert.equal(combined.includes(secret), false, `输出不应包含 ${secret}`);
    }
  } finally {
    await mock.close();
  }
});

test('runStoreSubmit 通过 CHROME_ACCESS_TOKEN 提交，日志与 summary 不含 token', async () => {
  const version = repoVersion;
  const mock = await startMock(({ method, pathname }) => {
    if (method === 'GET' && pathname.endsWith(':fetchStatus')) return { body: {} };
    if (method === 'POST' && pathname.endsWith(':upload')) return { body: { uploadState: 'SUCCEEDED' } };
    if (method === 'POST' && pathname.endsWith(':publish')) {
      return { body: { state: 'PENDING_REVIEW' } };
    }
    return undefined;
  });
  try {
    const assets = makeAssets('run-wif', version);
    const logs = [];
    const outcome = await runStoreSubmit({
      version,
      tag: `v${version}`,
      dir: assets.dir,
      store: 'chrome',
      env: {
        CHROME_PUBLISHER_ID: 'pub-1',
        CHROME_ACCESS_TOKEN: 'wif-access-token-xyz',
        CHROME_API_BASE: mock.url,
        GOOGLE_TOKEN_URL: `${mock.url}/token`,
      },
      log: (m) => logs.push(m),
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.results[0].status, 'submitted');
    assert.equal(mock.requests.some((r) => r.pathname === '/token'), false);
    for (const r of mock.requests) {
      assert.equal(r.headers.authorization, 'Bearer wif-access-token-xyz');
    }
    const summary = formatSummary(outcome.results, { version, tag: `v${version}` });
    assert.equal(`${logs.join('\n')}\n${summary}`.includes('wif-access-token-xyz'), false);
  } finally {
    await mock.close();
  }
});

test('defaultSourceArchive 用 git archive 打包 tag 并带顶层目录前缀', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-src-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'AMO-SOURCE.md'), '# source\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# readme\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  execFileSync('git', ['tag', 'v9.9.9'], { cwd: repo });

  const archive = defaultSourceArchive({ version: '9.9.9', tag: 'v9.9.9', cwd: repo });
  assert.equal(archive.filename, 'agentscript-9.9.9-source.zip');
  assert.equal(archive.data.subarray(0, 2).toString('latin1'), 'PK');
  const raw = archive.data.toString('latin1');
  assert.ok(raw.includes('agentscript-9.9.9/AMO-SOURCE.md'));
  assert.ok(raw.includes('agentscript-9.9.9/README.md'));

  assert.throws(() => defaultSourceArchive({ version: '9.9.9', tag: 'v0.0.0', cwd: repo }), /生成 AMO 源码包失败/);
});

test('formatSummary 转义表格分隔符并列出警告', () => {
  const summary = formatSummary(
    [{ store: 'chrome', status: 'submitted', detail: 'a|b', warnings: [{ reason: 'r', description: 'd' }] }],
    { version: '0.7.5', tag: 'v0.7.5' }
  );
  assert.match(summary, /a\\\|b/);
  assert.match(summary, /\*\*警告\*\*/);
  assert.match(summary, /Chrome Web Store：r — d/);
});
