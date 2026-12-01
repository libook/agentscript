// ==AgentScript==
// @name        list-items
// @namespace   agentscript-examples
// @description 列出演示站点的条目 id，供下游 get-item 能力使用
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": { "type": "object", "properties": {}, "additionalProperties": false },
  "returns": {
    "type": "object",
    "properties": { "ids": { "type": "array", "items": { "type": "string" } } },
    "required": ["ids"]
  }
}
*/
async () => {
  const links = [...document.querySelectorAll('a.item')];
  if (links.length === 0) throw new Error('页面上没有 a.item 链接：演示站点没启动，或 @entry 指错了地址');
  return { ids: links.map((a) => a.getAttribute('href').split('/').pop()) };
};