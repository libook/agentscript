// 统一观测信封（议题 #18 / P1.1）：meta + catalog 清单 + 按需选读详情。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObservationLog, createObservation, OBSERVATION_KIND, OBSERVATION_VERSION, SECTIONS } from '../src/envelope.js';

test('信封：kind/version/meta/catalog 三类清单，清单项不夹带详情', () => {
  const obs = createObservation({
    browser: 'chrome',
    origin: 'https://shop.example.com',
    layers: ['l0', 'l1'],
    coverage: ['webRequest'],
    gaps: ['serviceWorker'],
  });
  const pageId = obs.addPage({
    phase: 'initial',
    url: 'https://shop.example.com/orders',
    title: '订单列表',
    readyState: 'complete',
    html: '<html>rendered</html>',
  });
  const reqId = obs.addRequest({
    method: 'POST',
    url: 'https://shop.example.com/api/orders/SO2026-001/ship',
    urlTemplate: 'https://shop.example.com/api/orders/{orderId}/ship',
    sameOrigin: true,
    status: 200,
    durationMs: 142,
    resourceType: 'fetch',
    trigger: { selector: 'button.btn-ship', action: 'click' },
    shapeSource: 'main-world',
  }, {
    requestHeaders: { referer: 'https://shop.example.com/orders' },
    requestBody: { contentType: 'application/json', kind: 'json', shape: { type: 'object', fields: {} } },
    responseBody: { contentType: 'application/json', kind: 'json', shape: { type: 'object', fields: {} } },
  });
  const errId = obs.addRuntime('error', { summary: 'run 阶段失败', phase: 'run' }, { name: 'Error', message: 'boom', line: 42 });
  const logId = obs.addRuntime('console', { summary: 'console.error', level: 'error' }, { level: 'error', text: 'boom' });
  const err2Id = obs.addRuntime('error', { summary: '第二次失败' }, { message: 'again' });

  assert.equal(pageId, 'page:1');
  assert.equal(reqId, 'req:1');
  assert.equal(errId, 'runtime:error:1');
  assert.equal(logId, 'runtime:console:1');
  assert.equal(err2Id, 'runtime:error:2');

  obs.finish('2026-12-26T12:00:20.000Z');
  const env = obs.envelope();
  assert.equal(env.kind, OBSERVATION_KIND);
  assert.equal(env.version, OBSERVATION_VERSION);
  assert.deepEqual(SECTIONS, ['page', 'request', 'runtime']);
  assert.deepEqual(env.meta, {
    browser: 'chrome',
    origin: 'https://shop.example.com',
    startedAt: env.meta.startedAt,
    endedAt: '2026-12-26T12:00:20.000Z',
    layers: ['l0', 'l1'],
    coverage: ['webRequest'],
    gaps: ['serviceWorker'],
  });

  assert.equal(env.catalog.page.length, 1);
  assert.equal(env.catalog.page[0].id, 'page:1');
  assert.equal(env.catalog.page[0].phase, 'initial');
  assert.equal(env.catalog.page[0].url, 'https://shop.example.com/orders');
  assert.equal(env.catalog.page[0].title, '订单列表');
  assert.equal(env.catalog.page[0].summary, 'rendered HTML');
  assert.equal(env.catalog.page[0].html, undefined, '清单不夹带 HTML 详情');

  assert.equal(env.catalog.request.length, 1);
  const req = env.catalog.request[0];
  assert.equal(req.id, 'req:1');
  assert.equal(req.seq, 1);
  assert.equal(req.method, 'POST');
  assert.equal(req.status, 200);
  assert.equal(req.hasRequestShape, true);
  assert.equal(req.hasResponseShape, true);
  assert.equal(req.shapeSource, 'main-world');
  assert.deepEqual(req.trigger, { selector: 'button.btn-ship', action: 'click' });
  assert.equal(req.requestHeaders, undefined, '清单不夹带请求头/体详情');

  assert.equal(env.catalog.runtime.length, 3);
  assert.equal(env.catalog.runtime[0].id, 'runtime:error:1');
  assert.equal(env.catalog.runtime[0].kind, 'error');
  assert.equal(env.catalog.runtime[0].summary, 'run 阶段失败');
  assert.equal(env.catalog.runtime[0].phase, 'run');
  assert.equal(env.catalog.runtime[0].message, undefined, '清单不夹带错误详情');
});

test('选读详情：按 section、按 ids（多 id，含缺失）、不指定时返回全部', () => {
  const obs = new ObservationLog({ browser: 'firefox' });
  obs.addPage({ phase: 'final', url: 'https://a.example/', title: 'A', html: '<p>A</p>' });
  const reqId = obs.addRequest({ method: 'GET', url: 'https://a.example/api', status: 200 }, { responseBody: { kind: 'json' } });
  obs.addRuntime('stage', { summary: 'open' }, { stage: 'open', durationMs: 12 });

  const page = obs.selectDetails({ section: 'page' });
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].html, '<p>A</p>');
  assert.deepEqual(page.missing, []);

  const byIds = obs.selectDetails({ ids: [reqId, 'page:1', 'nope:9'] });
  assert.deepEqual(byIds.entries.map((e) => e.id), [reqId, 'page:1']);
  assert.deepEqual(byIds.missing, ['nope:9']);
  assert.equal(byIds.entries[0].status, 200);

  const scoped = obs.selectDetails({ section: 'page', ids: [reqId] });
  assert.deepEqual(scoped.entries, [], '指定 section 时只在类别内查 id');
  assert.deepEqual(scoped.missing, [reqId]);

  const all = obs.selectDetails();
  assert.equal(all.entries.length, 3);
  assert.ok(all.entries.some((e) => e.kind === 'stage' && e.stage === 'open'));
  assert.throws(() => obs.selectDetails({ section: 'network' }), /unknown section/);
});

test('清单与 meta 返回副本：外部修改返回值不影响内部状态', () => {
  const obs = new ObservationLog({ layers: ['l0'] });
  obs.addPage({ url: 'https://a.example/', html: '<p>x</p>' });
  const env = obs.envelope();
  env.meta.layers.push('l2');
  env.catalog.page[0].url = 'https://evil.example/';
  const again = obs.envelope();
  assert.deepEqual(again.meta.layers, ['l0']);
  assert.equal(again.catalog.page[0].url, 'https://a.example/');
  assert.equal(again.meta.endedAt, null);
});
