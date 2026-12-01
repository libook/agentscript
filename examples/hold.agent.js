// ==AgentScript==
// @name        hold
// @namespace   agentscript-examples
// @description 占用执行槽位 ms 毫秒后返回（用来验证 @timeout 与掉线宽限期语义）
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/slow
// @timeout     20
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "ms": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 15000, "description": "占用时长（毫秒）；超过 @timeout 的 20s 会得到 TIMEOUT" }
    },
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "sleptMs": { "type": "integer" } },
    "required": ["sleptMs"]
  }
}
*/
async (params) => {
  const ms = params.ms ?? 15000;
  const start = Date.now();
  await new Promise((r) => setTimeout(r, ms));
  return { sleptMs: Date.now() - start };
};
