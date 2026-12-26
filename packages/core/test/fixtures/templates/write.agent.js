// ==AgentScript==
// @name        demo
// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）
// @description TODO：用一句话说明这个能力会修改什么数据、写操作的前置条件、适用于哪个站点或页面
// @version     0.1.0
// @match       https://example.com/*
// 未指定 --match：上面的 @match 是占位，替换为目标站点范围
// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面
// @entry       https://example.com/page
// @timeout     60
// 若脚本自己用 fetch/XHR 发写请求，在这里声明 @methods（如 // @methods GET, POST）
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
      "submitted": { "type": "boolean" },
      "status": { "type": "string" }
    },
    "required": ["submitted", "status"]
  }
}
*/
({
  async assertCompatible() {
    // 只确认页面结构成立；不填表、不提交、不改数据。轮询上限留在 @timeout 内。
    for (let i = 0; i < 50; i++) {
      if (document.querySelector('form#REPLACE_ME')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('页面缺少 form#REPLACE_ME：站点可能已改版');
  },
  async run(params) {
    // 写操作约定：只点一次、不自动重试、动作后在页面上确认结果再返回。
    // 如果脚本自己用 fetch/XHR 发写请求（如 POST），必须在元数据块声明 @methods（例如
    // // @methods GET, POST）；只点页面按钮由页面自己发请求时不需要声明。
    const deadline = Date.now() + 8000;
    const form = document.querySelector('form#REPLACE_ME');
    if (!form) throw new Error('未找到 form#REPLACE_ME');
    const submit = form.querySelector('button[type="submit"], input[type="submit"]');
    if (!submit) throw new Error('未找到 form#REPLACE_ME 的提交按钮');
    const statusText = () => document.querySelector('#REPLACE_ME-status')?.textContent?.trim() ?? '';
    submit.click();
    while (Date.now() < deadline) {
      const status = statusText();
      if (status && /已保存|已提交|成功/.test(status)) return { submitted: true, status };
      if (status && /失败|错误|请重试/.test(status)) return { submitted: false, status };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { submitted: false, status: statusText() || '提交后未见结果' };
  },
})
