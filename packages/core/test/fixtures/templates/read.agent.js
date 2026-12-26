// ==AgentScript==
// @name        demo
// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）
// @description TODO：用一句话说明这个能力读取哪些数据、什么时候用、适用于哪个站点或页面
// @version     0.1.0
// @match       https://example.com/*
// 未指定 --match：上面的 @match 是占位，替换为目标站点范围
// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面
// @entry       https://example.com/page
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {  },
    "required": [],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "title": { "type": "string" },
      "items": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": { "text": { "type": "string" }, "href": { "type": "string" } },
          "required": ["text", "href"]
        }
      }
    },
    "required": ["title", "items"]
  }
}
*/
({
  // 兼容性断言：每次调用先确认页面仍是脚本期待的结构；必须显式 return true。
  // 抛出的 Error message 会原样作为 PAGE_INCOMPATIBLE 的原因。
  assertCompatible() {
    if (!document.querySelector('main')) {
      throw new Error('页面缺少 main：可能被重定向，或站点已改版');
    }
    return true;
  },
  async run(params) {
    // TODO：把选择器换成目标页面上的真实结构。
    const title = document.querySelector('h1')?.textContent?.trim() ?? '';
    const items = [...document.querySelectorAll('main a')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      href: el.getAttribute('href') ?? '',
    }));
    return { title, items };
  },
})
