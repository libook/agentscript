// 脚本编辑器的纯逻辑：新建骨架、标识变更判定。
// CodeMirror 与 DOM 相关部分留在 options.js（本文件可单测）。

// 新建脚本的骨架：空白编辑器对新用户等于一道墙，给一个能直接跑的最小结构。
export const NEW_SCRIPT_SKELETON = `// ==AgentScript==
// @name        my-script
// @namespace
// @description 一句话说明这个能力做什么
// @version     0.1.0
// @match       https://example.com/*
// @entry       https://example.com/page
// ==/AgentScript==

/* @schema
{
  "params": { "type": "object", "properties": {}, "additionalProperties": false },
  "returns": { "type": "object" }
}
*/

({
  // 可选：执行前检查页面结构与 Web API 是否仍符合脚本预期。
  // 必须显式 return true 才算通过；任何非 true 返回值或抛错都会让调用以 PAGE_INCOMPATIBLE 结束。
  // 只做只读、轻量的技术适配检查，不提交表单、不调用写接口、不点击会改变状态的按钮。
  assertCompatible() {
    return true;
  },
  async run(params) {
    return { title: document.title };
  },
})
`;

// 标识变了 = 这已经不是原来那个脚本。编辑器里改 @name / @namespace 一律确认后
// 按"删旧建新"处理（ADR-0007：身份由两者共同决定，改名不是迁移，是换了个身份）。
export function isRename(editingId, id) {
  return editingId != null && editingId !== id;
}

// 导出文件名：用脚本的 name，而不是标识（斜杠会变成路径分隔符）
export function exportFileName(name) {
  return `${String(name).replace(/[/\\:*?"<>|]/g, '_')}.agent.js`;
}
