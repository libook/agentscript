// 工具栏弹窗纯逻辑（ADR-0031）：当前页脚本匹配、自动重连状态集合、开发会话折叠规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POPUP_MATCH_LIMIT, RECONNECT_STATES, isWebUrl, shouldAutoReconnect, devSectionView, matchPageScripts,
} from '../src/popup-model.js';

test('isWebUrl 只接受 http/https', () => {
  assert.equal(isWebUrl('https://example.com/a'), true);
  assert.equal(isWebUrl('http://localhost:8080/'), true);
  assert.equal(isWebUrl('chrome://extensions'), false);
  assert.equal(isWebUrl('file:///tmp/a'), false);
  assert.equal(isWebUrl(''), false);
  assert.equal(isWebUrl(null), false);
});

test('shouldAutoReconnect 只覆盖 idle/offline_wait/host_stopped', () => {
  assert.deepEqual([...RECONNECT_STATES], ['idle', 'offline_wait', 'host_stopped']);
  for (const s of ['idle', 'offline_wait', 'host_stopped']) assert.equal(shouldAutoReconnect(s), true, s);
  for (const s of ['online', 'connecting', 'needs_pairing', 'rejected', 'incompatible', 'background_unavailable', 'unknown']) {
    assert.equal(shouldAutoReconnect(s), false, s);
  }
});

test('devSectionView：活跃会话或冻结队列非空时强制展开，空闲时按手动展开', () => {
  assert.deepEqual(devSectionView({ session: null, frozenCount: 0, manualOpen: false }), { mustExpand: false, expanded: false });
  assert.deepEqual(devSectionView({ session: null, frozenCount: 0, manualOpen: true }), { mustExpand: false, expanded: true });
  assert.deepEqual(devSectionView({ session: { id: 's' }, frozenCount: 0, manualOpen: false }), { mustExpand: true, expanded: true });
  assert.deepEqual(devSectionView({ session: null, frozenCount: 2, manualOpen: false }), { mustExpand: true, expanded: true });
  assert.deepEqual(devSectionView({ session: { id: 's' }, frozenCount: 1, manualOpen: false }), { mustExpand: true, expanded: true });
});

test('matchPageScripts：非 http(s) 不适用；按 @match 命中并尊重 @excludes；区分启用/禁用', () => {
  const scripts = [
    { id: 'a/b', name: 'beta', matches: ['https://example.com/*'], excludes: [], enabled: true },
    { id: 'a/a', name: 'alpha', matches: ['https://example.com/app/*'], enabled: true },
    { id: 'a/prv', name: 'private', matches: ['https://example.com/*'], excludes: ['https://example.com/private/*'], enabled: true },
    { id: 'a/off', name: 'disabled', matches: ['https://example.com/*'], enabled: false },
    { id: 'a/other', name: 'other', matches: ['https://other.example/*'], enabled: true },
  ];
  const hit = matchPageScripts(scripts, 'https://example.com/app/home');
  assert.equal(hit.applicable, true);
  assert.deepEqual(hit.enabled.map((s) => s.name), ['alpha', 'beta', 'private']);
  assert.equal(hit.disabledCount, 1);
  const excluded = matchPageScripts(scripts, 'https://example.com/private/x');
  assert.deepEqual(excluded.enabled.map((s) => s.name), ['beta']);
  assert.equal(excluded.disabledCount, 1);
  const none = matchPageScripts(scripts, 'https://unknown.example/');
  assert.deepEqual(none.enabled, []);
  assert.equal(none.disabledCount, 0);
  const nonWeb = matchPageScripts(scripts, 'chrome://extensions');
  assert.deepEqual(nonWeb, { applicable: false, enabled: [], disabledCount: 0 });
  assert.equal(POPUP_MATCH_LIMIT, 5);
});
