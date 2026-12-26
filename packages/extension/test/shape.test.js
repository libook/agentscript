// 形状推断与请求/响应体描述（议题 #18 / P1.1）：类型/嵌套/样例值、可选性合并、联合类型、
// 请求体脱敏形状、响应体摘要与非敏感业务值保留。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../src/redact.js';
import { inferShape, mergeShapes, describeRequestBody, describeResponseBody } from '../src/shape.js';

const noRaw = (obj, raws) => {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  for (const raw of raws) assert.ok(!text.includes(raw), `输出里仍含原始敏感值：${raw}`);
};

test('inferShape：基础类型、嵌套对象、数组元素形状与空数组', () => {
  const shape = inferShape({
    id: 12,
    active: true,
    missing: null,
    note: 'hello',
    user: { name: 'alice' },
    tags: ['a', 'b'],
    empty: [],
  }, { redactor: new Redactor() });
  assert.equal(shape.type, 'object');
  assert.deepEqual(shape.fields.id, { type: 'number', sample: 12 });
  assert.deepEqual(shape.fields.active, { type: 'boolean', sample: true });
  assert.deepEqual(shape.fields.missing, { type: 'null' });
  assert.deepEqual(shape.fields.note, { type: 'string', sample: 'hello' });
  assert.equal(shape.fields.user.type, 'object');
  assert.deepEqual(shape.fields.user.fields.name, { type: 'string', sample: 'alice' });
  assert.deepEqual(shape.fields.tags, { type: 'array', items: { type: 'string', sample: 'a' } });
  assert.deepEqual(shape.fields.empty, { type: 'array', items: null });
});

test('inferShape：敏感字段名换成 secret 标签，PII 遮蔽，非敏感业务字段值保留', () => {
  const redactor = new Redactor();
  const shape = inferShape({
    password: 'hunter2',
    accessToken: 'tok-raw-123',
    tokenCount: 3,
    email: 'a.b@example.com',
    phone: '13812345678',
    orderId: 'SO2026-001',
  }, { redactor });
  assert.equal(shape.fields.password.sample, '<redacted:secret#1>');
  assert.equal(shape.fields.password.redacted, true);
  assert.equal(shape.fields.accessToken.sample, '<redacted:secret#2>');
  assert.deepEqual(shape.fields.tokenCount, { type: 'number', sample: 3 }, 'tokenCount 不应被误判为敏感字段');
  assert.equal(shape.fields.email.sample, 'a***@example.com');
  assert.equal(shape.fields.email.redacted, true);
  assert.equal(shape.fields.phone.sample, '138****5678');
  assert.deepEqual(shape.fields.orderId, { type: 'string', sample: 'SO2026-001' });
  noRaw(shape, ['hunter2', 'tok-raw-123', 'a.b@example.com', '13812345678']);
});

test('mergeShapes：字段并集、缺失标 optional、类型联合、嵌套与数组元素合并', () => {
  const redactor = new Redactor();
  const a = inferShape({
    id: 1,
    user: { name: 'alice', email: 'alice@example.com' },
    tags: ['x'],
    note: 'hi',
  }, { redactor });
  const b = inferShape({
    id: '1',
    user: { name: 'bob', phone: '13812345678' },
    tags: ['y', 'z'],
    extra: true,
  }, { redactor });
  const merged = mergeShapes(a, b);
  assert.equal(merged.type, 'object');
  assert.deepEqual(merged.fields.id.type, ['number', 'string'], '同字段出现不同类型给联合类型');
  assert.equal(merged.fields.id.sample, 1);
  assert.equal(merged.fields.user.type, 'object');
  assert.deepEqual(merged.fields.user.fields.name, { type: 'string', sample: 'alice' });
  assert.equal(merged.fields.user.fields.email.optional, true);
  assert.equal(merged.fields.user.fields.phone.optional, true);
  assert.equal(merged.fields.note.optional, true);
  assert.equal(merged.fields.extra.optional, true);
  assert.equal(merged.fields.tags.type, 'array');
  assert.deepEqual(merged.fields.tags.items, { type: 'string', sample: 'x' });

  const withNull = mergeShapes(inferShape({ a: 1 }, { redactor }), inferShape(null, { redactor }));
  assert.deepEqual(withNull.type, ['object', 'null']);
  assert.equal(withNull.fields.a.optional, true, '只在部分样本出现的字段标 optional');
  assert.equal(merged.fields.user.fields.email.sample, 'a***@example.com', '合并保留脱敏后样例');
});

test('inferShape：数组元素合并、长数组截断与嵌套深度截断', () => {
  const shape = inferShape([{ a: 1 }, { a: 2, b: 3 }], { redactor: new Redactor() });
  assert.equal(shape.type, 'array');
  assert.equal(shape.items.type, 'object');
  assert.equal(shape.items.fields.a.type, 'number');
  assert.equal(shape.items.fields.b.optional, true);

  const many = inferShape(Array.from({ length: 25 }, (_, i) => i), { redactor: new Redactor() });
  assert.equal(many.type, 'array');
  assert.equal(many.truncated, true, '超过采样条数的数组标注截断');

  const deep = inferShape({ a: { b: { c: 1 } } }, { redactor: new Redactor(), maxDepth: 1 });
  assert.deepEqual(deep.fields.a, { type: 'object', truncated: true });
});

test('请求体（JSON）：敏感字段脱敏、业务字段保留、无原始值', () => {
  const redactor = new Redactor();
  const raw = {
    password: 'hunter2',
    otp: '123456',
    cardNumber: '4111111111111111',
    cvv: '123',
    orderId: 'SO2026-001',
    sku: 'SKU-1',
    status: 'paid',
    note: 'deliver before 6pm',
    email: 'zhang.san@example.com',
    phone: '13812345678',
  };
  const body = describeRequestBody(JSON.stringify(raw), { contentType: 'application/json; charset=utf-8', redactor });
  assert.equal(body.kind, 'json');
  assert.equal(body.contentType, 'application/json');
  const f = body.shape.fields;
  assert.equal(f.password.sample, '<redacted:secret#1>');
  assert.equal(f.password.redacted, true);
  assert.match(f.otp.sample, /^<redacted:secret#\d+>$/);
  assert.match(f.cardNumber.sample, /^<redacted:secret#\d+>$/);
  assert.match(f.cvv.sample, /^<redacted:secret#\d+>$/);
  assert.deepEqual(f.orderId, { type: 'string', sample: 'SO2026-001' });
  assert.deepEqual(f.sku, { type: 'string', sample: 'SKU-1' });
  assert.deepEqual(f.status, { type: 'string', sample: 'paid' });
  assert.deepEqual(f.note, { type: 'string', sample: 'deliver before 6pm' });
  assert.equal(f.email.sample, 'z***@example.com');
  assert.equal(f.phone.sample, '138****5678');
  noRaw(body, ['hunter2', '123456', '4111111111111111', 'zhang.san@example.com', '13812345678']);
});

test('请求体（表单/multipart/FormData）：敏感字段与文件上传脱敏，业务字段保留', () => {
  const redactor = new Redactor();
  const form = describeRequestBody('username=alice&password=hunter2&note=hello+world', {
    contentType: 'application/x-www-form-urlencoded',
    redactor,
  });
  assert.equal(form.kind, 'form');
  assert.deepEqual(form.shape.fields.username, { type: 'string', sample: 'alice' });
  assert.deepEqual(form.shape.fields.password.sample, '<redacted:secret#1>');
  assert.deepEqual(form.shape.fields.note, { type: 'string', sample: 'hello world' });
  noRaw(form, ['hunter2']);

  const boundary = '----testboundary';
  const multipartBody = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="note"',
    '',
    'hello',
    `--${boundary}`,
    'Content-Disposition: form-data; name="token"',
    '',
    'csrf-secret',
    `--${boundary}`,
    'Content-Disposition: form-data; name="attachment"; filename="secret-report.pdf"',
    'Content-Type: application/pdf',
    '',
    '%PDF-secret-content',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  const multipart = describeRequestBody(multipartBody, {
    contentType: `multipart/form-data; boundary=${boundary}`,
    redactor,
  });
  assert.equal(multipart.kind, 'multipart');
  assert.equal(multipart.contentType, 'multipart/form-data');
  assert.deepEqual(multipart.shape.fields.note, { type: 'string', sample: 'hello' });
  assert.match(multipart.shape.fields.token.sample, /^<redacted:secret#\d+>$/);
  assert.deepEqual(multipart.shape.fields.attachment, {
    type: 'file',
    filename: '<redacted>',
    size: Buffer.byteLength('%PDF-secret-content', 'utf8'),
    contentType: 'application/pdf',
  });
  noRaw(multipart, ['csrf-secret', 'secret-report.pdf', '%PDF-secret-content']);

  const fakeFormData = {
    entries: () => [
      ['nick', 'bob'],
      ['avatar', { size: 42, type: 'image/png', arrayBuffer: async () => new ArrayBuffer(0) }],
    ],
  };
  const fd = describeRequestBody(fakeFormData, { redactor });
  assert.equal(fd.kind, 'form-data');
  assert.deepEqual(fd.shape.fields.nick, { type: 'string', sample: 'bob' });
  assert.deepEqual(fd.shape.fields.avatar, {
    type: 'file',
    filename: '<redacted>',
    size: 42,
    contentType: 'image/png',
  });
});

test('响应体：JSON 形状与 PII 遮蔽，非敏感业务值保留', () => {
  const redactor = new Redactor();
  const raw = {
    ok: true,
    orderId: 'SO2026-001',
    customer: {
      email: 'li.si@example.com',
      phone: '13912345678',
      idCard: '110101199003071234',
    },
    card: '4111 1111 1111 1111',
  };
  const res = describeResponseBody(JSON.stringify(raw), { contentType: 'application/json', status: 200, redactor });
  assert.equal(res.kind, 'json');
  assert.equal(res.error, false);
  const f = res.shape.fields;
  assert.deepEqual(f.ok, { type: 'boolean', sample: true });
  assert.deepEqual(f.orderId, { type: 'string', sample: 'SO2026-001' });
  assert.equal(f.customer.fields.email.sample, 'l***@example.com');
  assert.equal(f.customer.fields.email.redacted, true);
  assert.equal(f.customer.fields.phone.sample, '139****5678');
  assert.equal(f.customer.fields.idCard.sample, '110***********1234');
  assert.equal(f.card.sample, '**** **** **** 1111');
  noRaw(res, ['li.si@example.com', '13912345678', '110101199003071234', '4111 1111 1111 1111']);
});

test('响应体边界：空响应、HTML/文本/二进制只给摘要、错误响应、非法 JSON、超大响应', () => {
  const redactor = new Redactor();
  assert.deepEqual(
    describeResponseBody('', { contentType: 'application/json', status: 204, redactor }),
    { contentType: 'application/json', kind: 'empty', error: false },
  );

  const html = describeResponseBody('<html><body>secret page</body></html>', { contentType: 'text/html; charset=utf-8', status: 200, redactor });
  assert.equal(html.contentType, 'text/html');
  assert.equal(html.kind, 'html');
  assert.equal(html.error, false);
  assert.match(html.summary, /^text\/html · \d+ bytes$/);
  noRaw(html, ['secret page', '<html>']);

  const errText = describeResponseBody('Bad Gateway', { contentType: 'text/plain', status: 502, redactor });
  assert.equal(errText.kind, 'text');
  assert.equal(errText.error, true);
  noRaw(errText, ['Bad Gateway']);

  const errJson = describeResponseBody('{"error":"invalid"}', { contentType: 'application/json', status: 400, redactor });
  assert.equal(errJson.kind, 'json');
  assert.equal(errJson.error, true);
  assert.deepEqual(errJson.shape.fields.error, { type: 'string', sample: 'invalid' });

  const badJson = describeResponseBody('{not json', { contentType: 'application/json', status: 200, redactor });
  assert.equal(badJson.kind, 'text');
  assert.match(badJson.summary, /^application\/json · \d+ bytes$/);

  const big = describeResponseBody('x'.repeat(100), { contentType: 'application/json', status: 200, maxBytes: 10, redactor });
  assert.equal(big.kind, 'too-large');
  assert.equal(big.truncated, true);
  assert.equal(big.bytes, 100);
  noRaw(big, ['xxxxxxxxxx']);

  const bin = describeResponseBody('plain-bytes', { contentType: 'application/octet-stream', status: 200, redactor });
  assert.equal(bin.kind, 'binary');
  noRaw(bin, ['plain-bytes']);
});
