// 脚本编辑器的纯逻辑：新建模板、标识变更判定。
// CodeMirror 与 DOM 相关部分留在 options.js（本文件可单测）。
import { buildTemplate } from '@agentscript/core';

// 新建脚本骨架：与宿主 `agentscript new` 共用同一套模板（core buildTemplate）。
// 空白编辑器对新用户等于一道墙，给一个能直接跑的最小结构。
export const NEW_SCRIPT_SKELETON = buildTemplate({ template: 'read', name: 'my-script' });

export function templateSkeleton(template, name = 'my-script') {
  return buildTemplate({ template, name });
}

// 标识变了 = 这已经不是原来那个脚本。编辑器里改 @name / @namespace 一律确认后
// 按"删旧建新"处理（ADR-0007：身份由两者共同决定，改名不是迁移，是换了个身份）。
export function isRename(editingId, id) {
  return editingId != null && editingId !== id;
}

// 导出文件名：用脚本的 name，而不是标识（斜杠会变成路径分隔符）
export function exportFileName(name) {
  return `${String(name).replace(/[/\\:*?"<>|]/g, '_')}.agent.js`;
}
