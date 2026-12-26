// 直达安装（ADR-0009）：判断一个标签页里显示的东西是不是"可以安装的脚本"。
// 判据不是 URL 长相，也不是响应头声明的 MIME，而是浏览器实际把它当什么渲染了：
//   URL 路径以 .agent.js 结尾 + document.contentType 不是 HTML + 内容能解析成合法脚本。
// 三个条件是"且"：GitHub 的 blob 页 URL 同样以 .agent.js 结尾，但它是 HTML 页面。
import { parseAndCheck } from './script-check.js';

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
export function checkInstallable({ url, contentType, text }, parse = parseAndCheck) {
  if (!isAgentScriptUrl(url)) return { ok: false, reason: 'not-agent-script-url' };
  if (isHtmlType(contentType)) return { ok: false, reason: 'html-document' };
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty' };
  try {
    parse(text);
  } catch (e) {
    // code 供界面按码取本地化文案，message 保留原文作详情（ADR-0012）
    return { ok: false, reason: 'parse-failed', code: e.code ?? null, message: e.message };
  }
  return { ok: true };
}

// 判定结论 → 页面横幅该怎么出（ADR-0009 的边界：只看浏览器把它当什么渲染）。
//
// 三种沉默是对的：URL 不像脚本、或浏览器当网页渲染——那多半是 GitHub 的 blob 页、
// README、随便一个网页，出声就是打扰。
// 但"路径像脚本 + 浏览器按脚本文本渲染 + 内容却不是合法脚本"这一种不能沉默：
// 用户明明打开了脚本地址，却什么都没发生，他只会以为扩展坏了。
//
// 这里只决定"出不出声、给不给安装按钮、属于哪一类"，不拼文案：横幅的字由调用方按
// reason/code 走 i18n 取（ADR-0012）。detail 是解析器原文的第一行，仅在文案缺映射时兜底。
export function installBannerPlan(verdict) {
  if (verdict?.ok) return { show: true, installable: true };
  if (verdict?.reason === 'parse-failed') {
    return {
      show: true,
      installable: false,
      reason: 'parse-failed',
      code: verdict.code ?? null,
      detail: String(verdict.message ?? '').split('\n')[0].trim(),
    };
  }
  if (verdict?.reason === 'empty') return { show: true, installable: false, reason: 'empty' };
  return { show: false };
}
