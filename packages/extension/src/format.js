// 数字、日期、时长的本地化（ADR-0012）。
// 一律走 Intl，跟随界面语言；不手写格式串——手写的代价是中文界面里出现 "12/7/2026"。

const LOCALE_OF = { zh_CN: 'zh-CN', en: 'en' };

export function bcp47(lang) {
  return LOCALE_OF[lang] ?? 'zh-CN';
}

// 日志时间列：本地时区、24 小时制、带秒。12 小时制在日志里要心算，不适合。
export function fmtTime(ts, lang) {
  return new Intl.DateTimeFormat(bcp47(lang), {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(ts));
}

export function fmtDateTime(ts, lang) {
  return new Intl.DateTimeFormat(bcp47(lang), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(ts));
}

export function fmtDate(ts, lang) {
  return new Intl.DateTimeFormat(bcp47(lang), { dateStyle: 'long' }).format(new Date(ts));
}

// "3 分钟前"。numeric:'auto' 让 0 秒显示成"现在 / now"而不是"0 秒前"。
export function fmtRelative(ts, lang, now = Date.now()) {
  const diffSec = Math.round((ts - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(bcp47(lang), { numeric: 'auto' });
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, 'second');
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  return rtf.format(Math.round(diffSec / 86400), 'day');
}

// 时长用固定单位，不做复数本地化。
export function fmtDuration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function fmtNumber(n, lang, options = {}) {
  return new Intl.NumberFormat(bcp47(lang), options).format(n);
}

// 字节显式带单位：Intl 的紧凑格式会把 1.2 MB 写成 "1.2M"，读起来像"1.2 兆"，
// 和"1.2 MB"不是一个量级的直觉。
export function fmtBytes(n, lang) {
  if (n < 1024) return `${fmtNumber(n, lang)} B`;
  if (n < 1024 * 1024) return `${fmtNumber(n / 1024, lang, { maximumFractionDigits: 0 })} KB`;
  return `${fmtNumber(n / 1024 / 1024, lang, { maximumFractionDigits: 1 })} MB`;
}

// 分组用的本地日键（YYYY-MM-DD，按本地时区）。调用记录按它分日，而不是按 UTC 日——
// 用户看的是自己的日历。
export function localDayKey(ts) {
  const d = new Date(ts);
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
