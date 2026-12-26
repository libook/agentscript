// 调试网络摘要（P1.3，议题 #21 / #18）：脚本世界采集描述 → 请求条目（脱敏 + 形状 + 覆盖）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../src/redact.js';
import {
  buildRequestObservation,
  deriveUrlTemplate,
  describeCapturedRequestBody,
  describeCapturedResponseBody,
  NETWORK_GAPS,
  SHAPE_SOURCE,
} from '../src/net-summary.js';

const noRaw = (obj, raws) => {
  const text = JSON.stringify(obj);
  for (const raw of raws) assert.ok(!text.includes(raw), `输出里仍含原始敏感值：${raw}`);
};
const TAG_RE = /<redacted:secret#\d+>/;

test('deriveUrlTemplate：动态段替换为 {id}，静态段保留，丢弃 query/hash', () => {
  assert.equal(deriveUrlTemplate('https://shop.example.com/api/orders/SO2026-001/ship?x=1#h'), 'https://shop.example.com/api/orders/{id}/ship');
  assert.equal(deriveUrlTemplate('https://shop.example.com/api/items/12345'), 'https://shop.example.com/api/items/{id}');
  assert.equal(deriveUrlTemplate('https://shop.example.com/api/u/550e8400-e29b-41d4-a716-446655440000'), 'https://shop.example.com/api/u/{id}');
  assert.equal(deriveUrlTemplate('https://shop.example.com/api/orders?status=shipped'), 'https://shop.example.com/api/orders');
  assert.equal(deriveUrlTemplate('not a url'), null);
});

test('请求条目：认证头/敏感 query 脱敏并带 originHint，URL 模板与同源判定，业务值保留', () => {
  const redactor = new Redactor();
  const { timeline, detail } = buildRequestObservation({
    api: 'fetch',
    method: 'post',
    url: 'https://shop.example.com/api/orders/SO2026-001?status=shipped&token=secret-token-1234567890&sig=abcdef123456',
    sameOrigin: true,
    status: 201,
    durationMs: 87.6,
    requestHeaders: {
      'content-type': 'application/json',
      'authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature',
      'x-csrf-token': 'csrf-raw-value',
      'x-trace-id': 'trace-001',
    },
    responseHeaders: {
      'content-type': 'application/json',
      'x-request-id': 'req-abc',
    },
    requestBody: {
      kind: 'text',
      text: JSON.stringify({ orderId: 'SO2026-001', password: 'hunter2', note: 'leave at door' }),
    },
    responseBody: {
      kind: 'response-text',
      contentType: 'application/json',
      text: JSON.stringify({ ok: true, orderId: 'SO2026-001', email: 'alice@example.com', total: '¥6.50' }),
    },
  }, { redactor });

  assert.equal(timeline.method, 'POST');
  assert.equal(timeline.resourceType, 'fetch');
  assert.equal(timeline.sameOrigin, true);
  assert.equal(timeline.status, 201);
  assert.equal(timeline.durationMs, 88);
  assert.equal(timeline.redirects, 0);
  assert.equal(timeline.shapeSource, SHAPE_SOURCE);
  assert.equal(timeline.url, 'https://shop.example.com/api/orders/SO2026-001?status=shipped&token=<redacted:secret#1>&sig=<redacted:secret#2>');
  assert.equal(timeline.urlTemplate, 'https://shop.example.com/api/orders/{id}');
  assert.deepEqual(timeline.coverage, { scope: 'script-initiated', requestBody: 'shape', responseBody: 'shape' });

  // 认证头：对象形态带 value 标签与 originHint；普通头原样保留
  assert.match(detail.requestHeaders.authorization.value, TAG_RE);
  assert.deepEqual(detail.requestHeaders.authorization.originHint, { source: 'header', name: 'authorization' });
  assert.match(detail.requestHeaders['x-csrf-token'].value, TAG_RE);
  assert.deepEqual(detail.requestHeaders['x-csrf-token'].originHint, { source: 'header', name: 'x-csrf-token' });
  assert.equal(detail.requestHeaders['content-type'], 'application/json');
  assert.equal(detail.requestHeaders['x-trace-id'], 'trace-001');
  assert.equal(detail.responseHeaders['x-request-id'], 'req-abc');
  assert.deepEqual(timeline.authHints.map((h) => h.name).sort(), ['authorization', 'x-csrf-token']);
  assert.deepEqual(detail.cookies, []);

  // 请求体形状：业务字段保留样例，敏感字段换标签
  assert.equal(detail.requestBody.kind, 'json');
  assert.equal(detail.requestBody.shape.fields.orderId.sample, 'SO2026-001');
  assert.equal(detail.requestBody.shape.fields.note.sample, 'leave at door');
  assert.equal(detail.requestBody.shape.fields.password.redacted, true);
  assert.match(detail.requestBody.shape.fields.password.sample, TAG_RE);

  // 响应体形状：PII 局部遮罩，业务值保留
  assert.equal(detail.responseBody.kind, 'json');
  assert.equal(detail.responseBody.error, false);
  assert.equal(detail.responseBody.shape.fields.ok.sample, true);
  assert.equal(detail.responseBody.shape.fields.total.sample, '¥6.50');
  assert.equal(detail.responseBody.shape.fields.email.sample, 'a***@example.com');
  assert.equal(detail.responseBody.shape.fields.email.redacted, true);

  noRaw({ timeline, detail }, [
    'secret-token-1234567890', 'abcdef123456', 'csrf-raw-value', 'hunter2', 'alice@example.com',
    'eyJhbGciOiJIUzI1NiJ9', 'Bearer eyJ',
  ]);
});

test('跨来源同一敏感值复用同一标签：页面 HTML 的 CSRF 与请求头标签一致', async () => {
  const { redactHtml } = await import('../src/redact.js');
  const redactor = new Redactor();
  const html = redactHtml('<html><head><meta name="csrf-token" content="csrf-shared-value"></head></html>', redactor);
  const domTag = /<redacted:secret#\d+>/.exec(html)[0];
  const { detail } = buildRequestObservation({
    api: 'fetch',
    method: 'GET',
    url: 'https://shop.example.com/api/me',
    requestHeaders: { 'x-csrf-token': 'csrf-shared-value' },
  }, { redactor });
  assert.equal(detail.requestHeaders['x-csrf-token'].value, domTag, '同值同标签，且保留首次命中的 dom 来源提示');
  assert.deepEqual(detail.requestHeaders['x-csrf-token'].originHint, { source: 'dom', selector: 'meta[name=csrf-token]' });
});

test('multipart / FormData 请求体：文件只给大小与类型（不露文件名与内容），字段名保留', () => {
  const redactor = new Redactor();
  const out = describeCapturedRequestBody({
    kind: 'form-data',
    entries: [
      ['title', 'hello'],
      ['access_token', 'tok-raw-secret'],
      ['avatar', { __file: true, size: 2048, type: 'image/png' }],
    ],
  }, { contentType: 'multipart/form-data; boundary=x', redactor });
  assert.equal(out.kind, 'form-data');
  assert.equal(out.shape.fields.title.sample, 'hello');
  assert.equal(out.shape.fields.access_token.redacted, true);
  assert.match(out.shape.fields.access_token.sample, TAG_RE);
  assert.deepEqual(out.shape.fields.avatar, { type: 'file', filename: '<redacted>', size: 2048, contentType: 'image/png' });
  noRaw(out, ['tok-raw-secret']);
});

test('请求体边界：urlencoded 敏感字段、二进制、超大、stream 与空体', () => {
  const redactor = new Redactor();
  const form = describeCapturedRequestBody({ kind: 'text', text: 'username=bob&password=pw-raw&sku=9787' }, {
    contentType: 'application/x-www-form-urlencoded', redactor,
  });
  assert.equal(form.kind, 'form');
  assert.equal(form.shape.fields.username.sample, 'bob');
  assert.equal(form.shape.fields.sku.sample, '9787');
  assert.equal(form.shape.fields.password.redacted, true);
  noRaw(form, ['pw-raw']);

  assert.equal(describeCapturedRequestBody({ kind: 'text', text: 'hello', contentType: 'text/plain' }, { redactor }).kind, 'text');
  assert.equal(describeCapturedRequestBody({ kind: 'text', text: 'x'.repeat(20) }, { contentType: 'application/json', redactor, maxBytes: 5 }).kind, 'too-large');
  assert.deepEqual(describeCapturedRequestBody({ kind: 'binary', bytes: 1234, contentType: 'application/octet-stream' }, { redactor }).kind, 'binary');
  assert.equal(describeCapturedRequestBody({ kind: 'too-large', bytes: 999999 }, { contentType: 'application/json', redactor }).truncated, true);
  assert.equal(describeCapturedRequestBody({ kind: 'stream' }, { redactor }), null);
  assert.equal(describeCapturedRequestBody(null, { redactor }), null);
});

test('响应体边界：HTML/文本只给摘要不展开正文、204 空响应、错误状态、超大与不可读', () => {
  const redactor = new Redactor();
  const html = describeCapturedResponseBody({ kind: 'response-summary', contentType: 'text/html; charset=utf-8', bytes: 4321 }, { status: 200, redactor });
  assert.deepEqual(html, { contentType: 'text/html', kind: 'html', bytes: 4321, summary: 'text/html · 4321 bytes', error: false });
  assert.equal(Object.prototype.hasOwnProperty.call(html, 'text'), false);

  const err = describeCapturedResponseBody({ kind: 'response-summary', contentType: 'text/plain', bytes: 12 }, { status: 502, redactor });
  assert.equal(err.kind, 'text');
  assert.equal(err.error, true);

  assert.equal(describeCapturedResponseBody({ kind: 'response-text', contentType: 'application/json', text: '' }, { status: 204, redactor }).kind, 'empty');
  assert.equal(describeCapturedResponseBody({ kind: 'response-summary', contentType: 'application/json', bytes: 0 }, { status: 200, redactor }).kind, 'binary');

  const tooLarge = describeCapturedResponseBody({ kind: 'too-large', contentType: 'application/json', bytes: 999999 }, { status: 200, redactor });
  assert.equal(tooLarge.kind, 'too-large');
  assert.equal(tooLarge.truncated, true);
  assert.equal(tooLarge.error, false);

  const binary = describeCapturedResponseBody({ kind: 'binary', contentType: 'image/png', bytes: 512 }, { status: 200, redactor });
  assert.equal(binary.kind, 'binary');
  assert.equal(binary.summary, 'image/png · 512 bytes');

  const badJson = describeCapturedResponseBody({ kind: 'response-text', contentType: 'application/json', text: '{oops' }, { status: 500, redactor });
  assert.equal(badJson.kind, 'text');
  assert.equal(badJson.error, true);

  assert.equal(describeCapturedResponseBody({ kind: 'opaque' }, { status: 0, redactor }), null);
  assert.equal(describeCapturedResponseBody(null, { status: 200, redactor }), null);
});

test('流式与失败请求：WebSocket/EventSource 只保留元数据与 stream 覆盖；fetch 失败记录脱敏错误；缺省 sameOrigin 回退到 defaultOrigin', () => {
  const redactor = new Redactor();
  const ws = buildRequestObservation({
    api: 'websocket',
    method: 'GET',
    url: 'wss://shop.example.com/ws?token=ws-secret-token-123456',
    sameOrigin: null,
    status: null,
    durationMs: null,
    coverage: { requestBody: 'none', responseBody: 'stream' },
  }, { redactor, defaultOrigin: 'https://shop.example.com' });
  assert.equal(ws.timeline.resourceType, 'websocket');
  assert.equal(ws.timeline.sameOrigin, false, 'wss 与 https 不同源（URL.origin 比较）');
  assert.equal(ws.timeline.urlTemplate, 'wss://shop.example.com/ws');
  assert.equal(ws.timeline.coverage.responseBody, 'stream');
  assert.equal(ws.detail.requestBody, undefined);
  assert.equal(ws.detail.responseBody, undefined);
  assert.equal(ws.detail.stream, true);
  assert.match(ws.timeline.url, /token=<redacted:secret#\d+>/);
  noRaw(ws, ['ws-secret-token-123456']);

  const failed = buildRequestObservation({
    api: 'fetch',
    method: 'GET',
    url: '/api/rel',
    sameOrigin: null,
    status: null,
    durationMs: 12,
    coverage: { responseBody: 'error' },
    error: { name: 'TypeError', message: 'Failed to fetch alice@example.com Bearer secret-token-abcdef123456' },
  }, { redactor, defaultOrigin: 'https://shop.example.com' });
  assert.equal(failed.timeline.sameOrigin, true);
  assert.equal(failed.timeline.url, 'https://shop.example.com/api/rel', '相对 URL 按 defaultOrigin 补全');
  assert.equal(failed.timeline.coverage.responseBody, 'error');
  assert.equal(failed.detail.error.name, 'TypeError');
  assert.equal(failed.detail.error.message.includes('alice@example.com'), false);
  assert.match(failed.detail.error.message, /a\*\*\*@example\.com/);
  assert.match(failed.detail.error.message, /<redacted:secret#\d+>/);

  // 重定向：finalUrl 脱敏
  const redirected = buildRequestObservation({
    api: 'fetch', method: 'GET', url: 'https://shop.example.com/api/old', sameOrigin: true, status: 200,
    redirected: true, finalUrl: 'https://shop.example.com/api/new?token=redir-secret-123456',
  }, { redactor });
  assert.equal(redirected.timeline.redirects, 1);
  assert.ok(!redirected.detail.finalUrl.includes('redir-secret-123456'));
  assert.ok(redirected.detail.finalUrl.includes('token=<redacted:secret#'));

  // 缺口清单包含脚本世界网络采集的已知边界
  for (const gap of ['request.page-initiated', 'request.cookies', 'request.browser-managed-headers', 'request.streams', 'request.other-apis']) {
    assert.ok(NETWORK_GAPS.includes(gap), `缺少覆盖缺口 ${gap}`);
  }
});
