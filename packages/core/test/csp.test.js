import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 扩展页面的 CSP 禁止 eval / new Function。Node 的
// --disallow-code-generation-from-strings 能模拟同样的限制，
// 用它跑一遍解析 + 校验，保证 core 不偷偷依赖代码生成（ADR-0005）。

const root = path.dirname(fileURLToPath(import.meta.url));
const coreUrl = pathToFileURL(path.join(root, '../src/index.js')).href;
const examplePath = path.join(root, '../../../examples/get-item.agent.js');

test('core 在禁止代码生成的环境下仍能解析与校验（模拟 MV3 CSP）', () => {
  const program = `
    import fs from 'node:fs';
    import { parseScript, checkInvocation } from ${JSON.stringify(coreUrl)};
    const cap = parseScript(fs.readFileSync(${JSON.stringify(examplePath)}, 'utf8'));
    const good = checkInvocation(cap, { id: 'apple' });
    const bad = checkInvocation(cap, {});
    console.log(JSON.stringify({ name: cap.name, good: good.ok, bad: bad.error?.code }));
  `;
  const out = execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', program], {
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(out.trim()), { name: 'get-item', good: true, bad: 'INVALID_PARAMS' });
});
