// 本地多文件导入：「添加脚本」选择多个文件后，逐个解析成批量批准列表的条目。
// 与配置包导入共用同一条条目结构与后续批准交互；文件名用于定位坏条目。
import { parseScriptEntry } from './script-entry.js';

export async function parseScriptFiles(files) {
  const list = Array.from(files ?? []);
  const entries = [];
  for (let index = 0; index < list.length; index++) {
    const file = list[index];
    let source = '';
    try {
      source = await file.text();
    } catch (e) {
      entries.push({
        index,
        fileName: file.name,
        source,
        id: null,
        error: String(e?.message ?? e),
        errorCode: null,
      });
      continue;
    }
    entries.push(parseScriptEntry(source, { index, fileName: file.name }));
  }
  return entries;
}
