// ==AgentScript==
// @name        item-by-id
// @namespace   agentscript-examples-alice
// @description 与 get-item 等价，但属于另一个命名空间：演示分组与完整标识寻址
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
      "id": { "type": "string", "description": "条目 id（apple / pear / plum）" }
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
async (params) => {
  const title = document.querySelector('h1.title');
  if (!title) throw new Error('页面没有 h1.title：可能被重定向，或该条目不存在');
  const price = document.querySelector('.price');
  return {
    id: params.id,
    title: title.textContent.trim(),
    price: price ? price.textContent.trim() : null,
  };
};
