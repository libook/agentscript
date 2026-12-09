// 数字、日期、时长的本地化（ADR-0012）：全部走 Intl，跟随界面语言。
// 时长与字节用固定单位——"112 ms" 在任何语言里都好读，做复数本地化是过度工程。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bcp47, fmtTime, fmtDateTime, fmtDate, fmtRelative, fmtDuration, fmtBytes, fmtNumber, localDayKey,
} from '../src/format.js';

const TS = Date.UTC(2026, 11, 9, 6, 30, 15); // 2026-12-09 06:30:15 UTC

test('语言码映射：_locales 的下划线写法转成 Intl 认的 BCP 47', () => {
  assert.equal(bcp47('zh_CN'), 'zh-CN');
  assert.equal(bcp47('en'), 'en');
  assert.equal(bcp47('未知'), 'zh-CN', '不认识就退回默认');
});

test('时间列：本地时区、24 小时制、带秒', () => {
  for (const lang of ['zh_CN', 'en']) {
    const text = fmtTime(TS, lang);
    assert.match(text, /\d{2}:\d{2}:\d{2}/, `${lang}: ${text}`);
    assert.doesNotMatch(text, /AM|PM|上午|下午/, '日志时间列不要 12 小时制');
  }
});

test('完整时间与日期：两种语言都能给出含年份的本地化文本', () => {
  assert.match(fmtDateTime(TS, 'zh_CN'), /2026/);
  assert.match(fmtDateTime(TS, 'en'), /2026/);
  assert.match(fmtDate(TS, 'zh_CN'), /2026/);
  assert.match(fmtDate(TS, 'en'), /2026/);
});

test('相对时间：几分钟前 / hours ago', () => {
  const now = TS + 3 * 60_000;
  assert.match(fmtRelative(TS, 'zh_CN', now), /3\s*分钟前/);
  assert.match(fmtRelative(TS, 'en', now), /3 minutes ago/);
  const hours = fmtRelative(TS, 'en', TS + 2 * 3600_000);
  assert.match(hours, /2 hours ago/);
});

test('时长：固定单位，不做复数本地化', () => {
  assert.equal(fmtDuration(112), '112 ms');
  assert.equal(fmtDuration(1200), '1.2 s');
  assert.equal(fmtDuration(null), '—');
  assert.equal(fmtDuration(0), '0 ms');
});

test('字节：显式单位（1.3M 会让人误读成 1.3 MB 的相反意思）', () => {
  assert.equal(fmtBytes(51, 'en'), '51 B');
  assert.match(fmtBytes(2048, 'en'), /^2 KB$/);
  assert.match(fmtBytes(1258291, 'en'), /^1\.2 MB$/);
  assert.match(fmtBytes(1258291, 'zh_CN'), /MB$/);
});

test('数字：千分位跟随语言', () => {
  assert.equal(fmtNumber(1234567, 'en'), '1,234,567');
  assert.equal(fmtNumber(1234567, 'zh_CN'), '1,234,567');
});

test('本地日键：按本地时区分组，"今天"是用户眼里的今天', () => {
  const a = new Date(2026, 11, 9, 0, 30).getTime();
  const b = new Date(2026, 11, 9, 23, 30).getTime();
  assert.equal(localDayKey(a), localDayKey(b));
  const c = new Date(2026, 11, 10, 0, 5).getTime();
  assert.notEqual(localDayKey(a), localDayKey(c));
  assert.match(localDayKey(a), /^2026-12-09$/);
});
