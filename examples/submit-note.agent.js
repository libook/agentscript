// ==AgentScript==
// @name        submit-note
// @namespace   agentscript-examples
// @description 在条目页填写备注并提交（操作类示例：会修改站点数据）
// @version     1.0.0
// @match       https://example.com/items/*
// @entry       https://example.com/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "id": { "type": "string", "description": "条目 id" },
      "note": { "type": "string", "description": "要提交的备注内容" }
    },
    "required": ["id", "note"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "submitted": { "type": "boolean" } },
    "required": ["submitted"]
  }
}
*/
async (params) => {
  // 等待表单渲染（SPA 场景自行轮询，计入 @timeout）
  const deadline = Date.now() + 10000;
  let form = null;
  while (Date.now() < deadline) {
    form = document.querySelector('form#note-form');
    if (form) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!form) throw new Error('未找到备注表单');
  form.querySelector('textarea[name="note"]').value = params.note;
  form.querySelector('button[type="submit"]').click();
  return { submitted: true };
};