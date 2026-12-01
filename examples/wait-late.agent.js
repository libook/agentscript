// ==AgentScript==
// @name        wait-late
// @namespace   agentscript-examples
// @description 演示等待页面异步渲染：轮询直到 #late 出现（SPA 场景的通行做法）
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/slow
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "waitMs": { "type": "integer", "minimum": 100, "maximum": 20000, "default": 10000 }
    },
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "text": { "type": "string" },
      "waitedMs": { "type": "integer" }
    },
    "required": ["text", "waitedMs"]
  }
}
*/
async (params) => {
  const limit = params.waitMs ?? 10000;
  const start = Date.now();
  while (Date.now() - start < limit) {
    const el = document.querySelector('#late');
    if (el) return { text: el.textContent.trim(), waitedMs: Date.now() - start };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待 ${limit}ms 后 #late 仍未出现`);
};
