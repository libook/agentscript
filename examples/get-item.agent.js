// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取单个条目的标题
// @version     1.0.0
// @match       https://example.com/items/*
// @entry       https://example.com/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string", "description": "条目 id，可由 list-items 能力获得" } },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "title": { "type": "string" } },
    "required": ["title"]
  }
}
*/
async (params) => {
  return { title: document.title };
};