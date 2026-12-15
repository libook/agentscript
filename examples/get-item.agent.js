// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "id": { "type": "string", "description": "条目 id，由 list-items 获得（apple / pear / plum）" }
    },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "id": { "type": "string" },
      "title": { "type": "string" },
      "price": { "type": ["string", "null"] }
    },
    "required": ["id", "title"]
  }
}
*/
({
  // 兼容性断言：每次调用先确认当前页面仍是脚本期待的条目页。
  // 必须显式 return true 才算通过；任何非 true 返回值或抛错都按未通过处理（PAGE_INCOMPATIBLE）。
  // 只做只读、轻量的技术适配检查，不提交表单、不调用写接口、不点击会改变页面状态的按钮。
  assertCompatible() {
    if (!document.querySelector('h1.title')) {
      throw new Error('页面没有 h1.title：可能被重定向，或该条目不存在');
    }
    return true;
  },
  async run(params) {
    const title = document.querySelector('h1.title');
    const price = document.querySelector('.price');
    return {
      id: params.id,
      title: title.textContent.trim(),
      price: price ? price.textContent.trim() : null,
    };
  },
})
