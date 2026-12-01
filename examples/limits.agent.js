// ==AgentScript==
// @name        limits
// @namespace   agentscript-examples
// @description 边界夹具：超大结果（RESULT_TOO_LARGE）与执行中导航（SCRIPT_ERROR）
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/apple
// @timeout     15
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "mode": {
        "enum": ["huge", "navigate"],
        "description": "huge = 返回 1.1 MiB 结果（越过 1 MiB 上限）；navigate = 执行中把页面导航走"
      }
    },
    "required": ["mode"],
    "additionalProperties": false
  },
  "returns": { "type": "object" }
}
*/
async (params) => {
  if (params.mode === 'navigate') {
    // 导航会销毁脚本所在的执行上下文：这个 Promise 永远不会 resolve，
    // 用来确认宿主/执行器在这种情况下到底报什么（而不是挂到超时）。
    location.href = '/items/pear';
    await new Promise((r) => setTimeout(r, 5000));
    return { navigated: true };
  }
  // 1.1 MiB，刚好越过 1 MiB 的结果上限
  return { blob: 'x'.repeat(Math.ceil(1.1 * 1024 * 1024)) };
};
