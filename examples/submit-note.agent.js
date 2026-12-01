// ==AgentScript==
// @name        submit-note
// @namespace   agentscript-examples
// @description 在演示站点填写备注并提交（写操作示例：会改站点数据）
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/notes
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "note": { "type": "string", "minLength": 1, "maxLength": 2000, "description": "要提交的备注内容" }
    },
    "required": ["note"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "submitted": { "type": "boolean" },
      "status": { "type": "string" }
    },
    "required": ["submitted"]
  }
}
*/
async (params) => {
  // 等表单渲染出来（真实站点常见；轮询计入 @timeout）
  const deadline = Date.now() + 10000;
  let form = null;
  while (Date.now() < deadline) {
    form = document.querySelector('form#note-form');
    if (form) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!form) throw new Error('未找到 form#note-form');

  form.querySelector('textarea[name="note"]').value = params.note;
  form.querySelector('button[type="submit"]').click();

  // 等页面把结果写回 DOM，再确认一次真的成功了
  while (Date.now() < deadline) {
    const status = document.querySelector('#status')?.textContent ?? '';
    if (status.startsWith('已保存')) return { submitted: true, status };
    if (status.includes('失败')) return { submitted: false, status };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { submitted: false, status: '提交后未见结果' };
};
