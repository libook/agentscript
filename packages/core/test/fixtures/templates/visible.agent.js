// ==AgentScript==
// @name        demo
// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）
// @description TODO：用一句话说明这个能力在可见页面上等待什么（如人工验证/确认）、适用于哪个站点或页面
// @version     0.1.0
// @match       https://example.com/*
// 未指定 --match：上面的 @match 是占位，替换为目标站点范围
// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面
// @entry       https://example.com/page
// @visible     true
// @timeout     180
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {  },
    "required": [],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "verified": { "type": "boolean" },
      "status": { "type": "string" },
      "reason": { "type": "string" }
    },
    "required": ["verified"]
  }
}
*/
({
  async assertCompatible() {
    // 只确认页面结构，不等待用户操作；轮询上限留在 @timeout 内。
    if (!document.querySelector('main')) throw new Error('页面缺少 main：站点可能已改版');
    return true;
  },
  async run(params) {
    // 可见等待：前台页面轮询成功/失败标记，300–500ms 一次；超时前主动抛出可读错误。
    const successText = () => document.querySelector('#REPLACE_ME-success')?.textContent?.trim();
    const failureText = () => document.querySelector('#REPLACE_ME-failure')?.textContent?.trim();
    const deadline = Date.now() + 150_000; // 早于 @timeout 30 秒，把可读错误留给调用方
    while (Date.now() < deadline) {
      const ok = successText();
      if (ok) return { verified: true, status: ok };
      const failed = failureText();
      if (failed) return { verified: false, reason: failed };
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('等待用户在页面上完成操作超时：请确认页面是否还在等待，再重试或改由人工处理');
  },
})
