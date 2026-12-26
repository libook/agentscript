// ==AgentScript==
// @name        demo
// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）
// @description TODO：用一句话说明这个能力读取单页应用里的哪些异步渲染数据、适用于哪个站点或页面
// @version     0.1.0
// @match       https://example.com/*
// 未指定 --match：上面的 @match 是占位，替换为目标站点范围
// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面
// @entry       https://example.com/page
// @timeout     60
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
      "count": { "type": "number" },
      "items": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["count", "items"]
  }
}
*/
({
  async assertCompatible() {
    // 单页应用常在导航后异步渲染：先等容器出现，再进入 run；上限留在 @timeout 内。
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.querySelector('main')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('页面缺少 main：可能仍在加载或站点已改版');
  },
  async run(params) {
    // 轮询等待异步渲染完成的列表；给明确超时错误，不把失败拖到引擎 TIMEOUT。
    const deadline = Date.now() + 10_000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = [...document.querySelectorAll('main [data-item]')];
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!rows.length) throw new Error('等待异步列表超时：未找到 main [data-item]');
    return { count: rows.length, items: rows.map((el) => el.textContent?.trim() ?? '') };
  },
})
