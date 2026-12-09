// 直达安装横幅的配色（ADR-0011）。
//
// 横幅是注入到任意网页里的，拿不到扩展自己的 CSS 变量（那是另一个文档的样式表），
// 所以配色只能写死成常量，由 background 作为参数传给注入函数。
// 取值与 options.html 的设计令牌同一套标准：正文与底色 ≥4.5:1，
// 由 packages/extension/test/tokens.test.js 统一校验——改这里而不改测试会红。

export const BANNER_PALETTE = {
  surface: '#1f2933', // 可安装：深色底
  surfaceText: '#ffffff',
  warn: '#4a2f12', // 装不了：棕底，一眼能分清"这不是入口"
  warnText: '#ffd089',
  action: '#2b62c9', // 安装按钮（与 --accent 同值）
  actionText: '#ffffff',
  dismiss: '#cccccc', // 关闭按钮的字
};
