// ==AgentScript==
// @name        list-items
// @namespace   agentscript-examples
// @description 列出条目 id，供下游 get-item 能力使用
// @version     1.0.0
// @match       https://example.com/items
// @entry       https://example.com/items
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
async (params) => {
  const links = document.querySelectorAll('a.item');
  const ids = [...links].map((a) => a.getAttribute('href').split('/').pop());
  return { ids };
};