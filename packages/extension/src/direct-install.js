// 直达安装（ADR-0009）：判断一个标签页里显示的东西是不是"可以安装的脚本"。
// 判据不是 URL 长相，也不是响应头声明的 MIME，而是浏览器实际把它当什么渲染了：
//   URL 路径以 .agent.js 结尾 + document.contentType 不是 HTML + 内容能解析成合法脚本。
// 三个条件是"且"：GitHub 的 blob 页 URL 同样以 .agent.js 结尾，但它是 HTML 页面。
import { parseScript } from '@agentscript/core';

export function isAgentScriptUrl(url) {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.agent.js');
  } catch {
    return false;
  }
}

export function isHtmlType(contentType) {
  const ct = String(contentType ?? '').toLowerCase().trim();
  // application/xhtml+xml 也是网页；text/html 带参数（charset）时同样命中
  return ct.startsWith('text/html') || ct.startsWith('application/xhtml+xml');
}

// 可注入测试的 parse（默认真解析器）：返回 { ok, reason }
export function checkInstallable({ url, contentType, text }, parse = parseScript) {
  if (!isAgentScriptUrl(url)) return { ok: false, reason: 'not-agent-script-url' };
  if (isHtmlType(contentType)) return { ok: false, reason: 'html-document' };
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty' };
  try {
    parse(text);
  } catch (e) {
    return { ok: false, reason: 'parse-failed', message: e.message };
  }
  return { ok: true };
}
