// 观测脱敏矩阵（议题 #18 / P1.1）：认证头、Cookie/Set-Cookie、URL、HTML、文本、关联与 originHint。
// 断言重点：脱敏后的输出里不得出现原始敏感值；普通业务值/非敏感头/页面结构必须保留。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Redactor, redactHeaders, redactCookies, redactUrl, redactText, redactHtml,
  isSensitiveFieldName, isSensitiveQueryParam, looksLikeCredential, REDACTED,
} from '../src/redact.js';

const TAG_RE = /<redacted:secret#\d+>/;
const noRaw = (obj, raws) => {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  for (const raw of raws) assert.ok(!text.includes(raw), `输出里仍含原始敏感值：${raw}`);
};

test('认证头：Bearer/Basic/X-Api-Key/X-CSRF-Token/X-XSRF-Token 值脱敏并附来源提示；普通头保留', () => {
  const redactor = new Redactor();
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature';
  const out = redactHeaders({
    Authorization: `Bearer ${jwt}`,
    'Proxy-Authorization': 'Basic dXNlcjpwYXNzd29yZA==',
    'X-Api-Key': 'sk_live_abc123',
    'X-CSRF-Token': 'csrf-raw-value',
    'X-XSRF-Token': 'xsrf-raw-value',
    Referer: 'https://shop.example.com/orders?status=shipped&page=1',
    Origin: 'https://shop.example.com',
    'Content-Type': 'application/json',
    'X-Trace-Id': 'trace-001',
  }, redactor);

  assert.match(out.authorization.value, TAG_RE);
  assert.deepEqual(out.authorization.originHint, { source: 'header', name: 'authorization' });
  assert.match(out['proxy-authorization'].value, TAG_RE);
  assert.match(out['x-api-key'].value, TAG_RE);
  assert.match(out['x-csrf-token'].value, TAG_RE);
  assert.deepEqual(out['x-csrf-token'].originHint, { source: 'header', name: 'x-csrf-token' });
  assert.match(out['x-xsrf-token'].value, TAG_RE);
  assert.equal(out.referer, 'https://shop.example.com/orders?status=shipped&page=1');
  assert.equal(out.origin, 'https://shop.example.com');
  assert.equal(out['content-type'], 'application/json');
  assert.equal(out['x-trace-id'], 'trace-001');
  noRaw(out, [jwt, 'dXNlcjpwYXNzd29yZA==', 'sk_live_abc123', 'csrf-raw-value', 'xsrf-raw-value']);
});

test('Cookie 请求头与 Set-Cookie：名称与属性保留、值换标签，同一值同标签', () => {
  const redactor = new Redactor();
  const req = redactHeaders({ Cookie: 'sid=abc123; theme=dark' }, redactor);
  assert.match(req.cookie, /^sid=<redacted:secret#1>; theme=<redacted:secret#2>$/);
  noRaw(req.cookie, ['abc123', 'dark']);

  const res = redactHeaders({
    'Set-Cookie': 'sid=abc123; Path=/; HttpOnly; Secure; SameSite=Lax',
  }, redactor);
  assert.equal(res['set-cookie'], 'sid=<redacted:secret#1>; Path=/; HttpOnly; Secure; SameSite=Lax', '同值复用标签，属性原样保留');
  noRaw(res['set-cookie'], ['abc123']);

  const cookies = redactCookies([{ name: 'sid', value: 'abc123', httpOnly: true, secure: true, sameSite: 'Lax' }], redactor);
  assert.equal(cookies[0].name, 'sid');
  assert.equal(cookies[0].value, '<redacted:secret#1>', '跨请求头/结构化 Cookie 共享同一标签');
  assert.equal(cookies[0].httpOnly, true);
  assert.equal(cookies[0].secure, true);
  assert.equal(cookies[0].sameSite, 'Lax');
  assert.deepEqual(cookies[0].originHint, { source: 'cookie', name: 'sid' }, '来源提示保留首次命中');
  noRaw(cookies, ['abc123']);

  const fresh = redactCookies([{ name: 'sid', value: 'fresh-value', httpOnly: true, secure: true, sameSite: 'Lax' }], new Redactor());
  assert.deepEqual(fresh[0].originHint, { source: 'cookie', name: 'sid', httpOnly: true, secure: true, sameSite: 'Lax' });
});

test('URL：普通路径与 query 保留；token/signature/sig/key/X-Amz-* 与高熵路径段局部替换', () => {
  const redactor = new Redactor();
  const plain = 'https://shop.example.com/orders/SO2026-001?status=shipped&page=1';
  assert.equal(redactUrl(plain, redactor), plain, '普通业务值原样保留');

  const signed = 'https://cdn.example.com/file?token=tok-secret&signature=sig-secret&sig=s-secret&key=k-secret&X-Amz-Signature=aws-secret&X-Amz-Credential=cred-secret&uid=42';
  const out = redactUrl(signed, redactor);
  assert.ok(out.startsWith('https://cdn.example.com/file?'));
  assert.match(out, /uid=42$/, '非敏感参数保留');
  assert.doesNotMatch(out, /tok-secret|sig-secret|s-secret|k-secret|aws-secret|cred-secret/);
  assert.equal((out.match(/<redacted:secret#\d+>/g) ?? []).length, 6, '每个敏感参数各自换标签');
  assert.match(out, /token=<redacted:secret#\d+>/);

  const htf = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  const pathOut = redactUrl(`https://files.example.com/files/${htf}/report.pdf`, redactor);
  assert.ok(pathOut.endsWith('/report.pdf'));
  noRaw(pathOut, [htf]);

  const piiUrl = 'https://shop.example.com/orders?email=zhang.san@example.com&note=keep';
  const piiOut = redactUrl(piiUrl, redactor);
  assert.ok(piiOut.includes('note=keep'));
  assert.ok(piiOut.includes('@example.com'));
  noRaw(piiOut, ['zhang.san@example.com']);
});

test('Referer/Location 含敏感参数时只局部替换，其余保留', () => {
  const redactor = new Redactor();
  const out = redactHeaders({
    Location: 'https://shop.example.com/callback?token=raw-token&next=/orders',
    Referer: 'https://shop.example.com/orders?signature=raw-sign&status=paid',
  }, redactor);
  assert.match(out.location, /^https:\/\/shop\.example\.com\/callback\?token=<redacted:secret#\d+>&next=\/orders$/);
  assert.match(out.referer, /^https:\/\/shop\.example\.com\/orders\?signature=<redacted:secret#\d+>&status=paid$/);
  noRaw(out, ['raw-token', 'raw-sign']);
});

test('页面 HTML：CSRF meta、敏感 input value、内联令牌与 PII 局部脱敏，结构与可见文案保留', () => {
  const redactor = new Redactor();
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2ln';
  const html = [
    '<!doctype html><html><head>',
    '<meta name="csrf-token" content="csrf-meta-secret">',
    '<meta name="viewport" content="width=device-width">',
    '</head><body>',
    '<input type="hidden" name="csrf_token" value="hidden-csrf-secret">',
    '<input type="password" name="pw" value="hunter2">',
    '<input name="note" value="keep-me">',
    '<p>订单 SO2026-001 请联系 zhang.san@example.com 或 13812345678</p>',
    `<script>window.__token = "${jwt}";</script>`,
    '</body></html>',
  ].join('');
  const out = redactHtml(html, redactor);

  assert.match(out, /<meta name="csrf-token" content="<redacted:secret#\d+>">/);
  assert.match(out, /<meta name="viewport" content="width=device-width">/);
  assert.doesNotMatch(out, /hidden-csrf-secret/);
  assert.match(out, /name="csrf_token" value="<redacted:secret#\d+>"/);
  assert.doesNotMatch(out, /hunter2/);
  assert.match(out, /name="pw" value="<redacted:secret#\d+>"/);
  assert.match(out, /<input name="note" value="keep-me">/, '非敏感输入值保留');
  assert.ok(out.includes('订单 SO2026-001'), '可见业务文案保留');
  assert.ok(out.includes('z***@example.com'));
  assert.ok(!out.includes('13812345678'));
  assert.match(out, /138\*\*\*\*5678/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9/);
  noRaw(out, ['csrf-meta-secret', 'hidden-csrf-secret', 'hunter2', jwt]);
});

test('console/错误文本：JWT、Bearer 凭据、高熵随机串与 PII 局部脱敏', () => {
  const redactor = new Redactor();
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2ln';
  const opaque = 'aB3dE5fG7hI9jK1lM2nO3pQ4rS5tU6vW';
  const text = `请求失败 user=zhang.san@example.com phone=+86 13812345678 jwt=${jwt} key=${opaque}`;
  const out = redactText(text, redactor);
  assert.ok(out.includes('z***@example.com'));
  assert.ok(out.includes('+86 138****5678'));
  assert.match(out, /jwt=<redacted:secret#\d+>/);
  assert.match(out, /key=<redacted:secret#\d+>/);
  noRaw(out, ['zhang.san@example.com', '13812345678', jwt, opaque]);

  const bearer = redactText('Authorization: Bearer abcdef1234567890', redactor);
  assert.match(bearer, /^Authorization: Bearer <redacted:secret#\d+>$/);
});

test('会话内关联：同一敏感值跨来源共享标签，不同值不同标签；新会话重置；不含哈希', () => {
  const r1 = new Redactor();
  const a = r1.tagFor('same-secret', { source: 'header', name: 'x-csrf-token' });
  const b = r1.tagFor('same-secret', { source: 'dom', selector: 'meta[name=csrf-token]' });
  const c = r1.tagFor('other-secret', { source: 'cookie', name: 'sid' });
  assert.equal(a, b, '同值同标签');
  assert.notEqual(a, c, '不同值不同标签');
  assert.equal(r1.hintFor('same-secret').source, 'header', '保留首次命中的来源提示');
  assert.equal(r1.secret('never-seen').originHint.source, 'unknown', '没有来源信息时为 unknown');
  assert.match(r1.secret('x', null).value, /^<redacted:secret#\d+>$/);

  const r2 = new Redactor();
  assert.equal(r2.tagFor('same-secret'), '<redacted:secret#1>', '新会话重新编号，不复用旧标签');
  assert.match(a, /^<redacted:secret#\d+>$/);
  noRaw(a, ['same-secret']);
});

test('字段名与查询参数判定：敏感项命中、相似非敏感项不误伤', () => {
  for (const name of ['password', 'passCode', 'accessToken', 'refresh_token', 'x-api-key', 'csrfToken', 'clientSecret', 'cvv', 'cardNumber', 'expiryMonth', '验证码']) {
    assert.equal(isSensitiveFieldName(name), true, `${name} 应判定为敏感字段`);
  }
  for (const name of ['orderId', 'sku', 'status', 'note', 'tokenCount', 'design', 'username', 'sessionTitle']) {
    assert.equal(isSensitiveFieldName(name), false, `${name} 不应被误判为敏感字段`);
  }
  assert.equal(isSensitiveQueryParam('X-Amz-Signature'), true);
  assert.equal(isSensitiveQueryParam('sig'), true);
  assert.equal(isSensitiveQueryParam('status'), false);
  assert.equal(looksLikeCredential('aB3dE5fG7hI9jK1lM2nO3pQ4rS5tU6vW'), true);
  assert.equal(looksLikeCredential('SO2026-001'), false);
  assert.equal(looksLikeCredential('123e4567-e89b-12d3-a456-426614174000'), false, 'UUID 作为业务标识保留');
  assert.equal(REDACTED, '<redacted>');
});
