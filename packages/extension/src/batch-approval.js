// 批量批准列表的勾选规则（文件导入与配置包导入共用）：
// 同批出现相同能力标识时，这些条目互斥，只能勾选其中一个——否则安装结果取决于
// 列表顺序，用户很难预期。「全选」跳过冲突组，把它们留给用户手动选一个。

export function markDuplicates(entries) {
  const counts = new Map();
  for (const e of entries) {
    if (!e.error && e.id) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
  }
  for (const e of entries) {
    e.duplicate = !e.error && Boolean(e.id) && (counts.get(e.id) ?? 0) > 1;
  }
  return entries;
}

// 勾选/取消单个条目；勾选重复标识中的一个时，自动取消同标识其他条目。
export function setEntrySelected(entries, target, checked) {
  target.selected = Boolean(checked) && !target.error;
  if (target.selected && target.duplicate) {
    for (const e of entries) {
      if (e !== target && !e.error && e.id === target.id) e.selected = false;
    }
  }
}

// 全选只选无冲突的合法条目；重复组整组保持未勾选，由用户手动决定装哪一个。
export function selectAllEntries(entries) {
  for (const e of entries) {
    e.selected = !e.error && !e.duplicate;
  }
}

export function selectNoneEntries(entries) {
  for (const e of entries) e.selected = false;
}
