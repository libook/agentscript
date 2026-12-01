// ==AgentScript==
// @name        hold-visible
// @namespace   agentscript-examples
// @description 同 hold，但 @visible true：验证前台开页（标签页会切到前台并抢焦点）
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/slow
// @timeout     20
// @visible     true
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "ms": { "type": "integer", "minimum": 100, "maximum": 20000, "default": 3000, "description": "占用时长（毫秒）；值越小，前台干扰越短" }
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
  const ms = params.ms ?? 3000;
  const start = Date.now();
  await new Promise((r) => setTimeout(r, ms));
  return { sleptMs: Date.now() - start };
};
