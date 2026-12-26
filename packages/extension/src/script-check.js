// 扩展侧静态检查（票 20 / P0.2）：用纯 JS 解析器（acorn）检查脚本体语法与入口形态。
// 只解析、不执行，不依赖 eval/new Function（MV3 CSP 安全）。宿主 Rust 侧不引入 JS 解析器，
// 只做元数据/Schema 与启发式警告；语法与入口形态在这里拦截。
import * as acorn from 'acorn';
import { parseScript, ScriptParseError, scriptWarnings } from '@agentscript/core';

export const JS_ERROR_CODES = Object.freeze({
  SYNTAX: 'JS_SYNTAX_ERROR',
  ENTRY_SHAPE: 'JS_ENTRY_SHAPE',
});

function bodyStartLine(source, body) {
  const idx = source.indexOf(body);
  if (idx < 0) return 1;
  return source.slice(0, idx).split('\n').length;
}

function isFunctionNode(node) {
  return node && (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
}

function propertyName(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null;
  if (prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

function cleanMessage(message) {
  return String(message ?? '').replace(/\s*\(\d+:\d+\)\s*$/, '');
}

// 去掉脚本体末尾的空白、注释与分号（保留前面的行，行号不错位）。
function trimTrailingNoise(body) {
  let s = String(body ?? '');
  for (;;) {
    const before = s;
    s = s.replace(/\s+$/, '');
    s = s.replace(/;\s*$/, '');
    s = s.replace(/\/\*[\s\S]*?\*\/\s*$/, '');
    s = s.replace(/(^|\n)\s*\/\/[^\n]*\s*$/, '$1');
    if (s === before) break;
  }
  return s;
}

// 检查脚本体：语法错误与入口形态错误。返回 [{ code, message, line }]。
export function checkEntry(source, cap) {
  const body = String(cap.body ?? '');
  const baseLine = bodyStartLine(source, body);
  const core = trimTrailingNoise(body);
  const parseOne = (text) => acorn.parse(text, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
  });
  let ast;
  let firstError = null;
  try {
    ast = parseOne(core);
  } catch (e) {
    firstError = e;
  }
  // 裸对象字面量 `{ run() {...} }` 在语句位置会被当成块；匿名函数表达式也需要包一层括号。
  if (!ast || (ast.body.length === 1 && ast.body[0].type === 'BlockStatement')) {
    try {
      ast = parseOne(`(${core})`);
      firstError = null;
    } catch (e) {
      if (!firstError) firstError = e;
      ast = null;
    }
  }
  if (!ast) {
    const line = firstError?.loc?.line ? baseLine + firstError.loc.line - 1 : baseLine;
    return [{
      code: JS_ERROR_CODES.SYNTAX,
      message: `脚本体不是合法的 JavaScript：${cleanMessage(firstError?.message ?? firstError)}`,
      line,
    }];
  }

  const stmt = ast.body.length === 1 ? ast.body[0] : null;
  const expr = stmt && stmt.type === 'ExpressionStatement' ? stmt.expression : null;
  const at = (node) => (node?.loc?.start?.line ? baseLine + node.loc.start.line - 1 : baseLine);
  const shapeError = (message, node) => [{ code: JS_ERROR_CODES.ENTRY_SHAPE, message, line: at(node) }];

  if (stmt && stmt.type === 'FunctionDeclaration') {
    return shapeError(
      '不要写具名函数 function main() {}：改为 async (params) => {...} 或 ({ assertCompatible, run }) 对象',
      stmt,
    );
  }
  if (!expr) {
    return shapeError('脚本体必须是单个表达式：async (params) => {...} 或 ({ assertCompatible, run }) 对象');
  }
  if (expr.type === 'ArrowFunctionExpression') return [];
  if (expr.type === 'FunctionExpression') {
    if (expr.id) {
      return shapeError(
        '不要写具名函数 function main() {}：改为 async (params) => {...} 或 ({ assertCompatible, run }) 对象',
        expr,
      );
    }
    return [];
  }
  if (expr.type !== 'ObjectExpression') {
    return shapeError(
      '脚本体必须是函数表达式（async (params) => {...}）或 { assertCompatible, run } 对象；'
        + `不能写成 ${expr.type}（例如先定义函数再调用）`,
      expr,
    );
  }

  let runProp = null;
  let assertProp = null;
  for (const prop of expr.properties) {
    const name = propertyName(prop);
    if (name === 'run') runProp = prop;
    else if (name === 'assertCompatible') assertProp = prop;
  }
  if (!runProp) {
    return shapeError('脚本体对象缺少 run 函数：需要写成 ({ async run(params) { ... } })', expr);
  }
  if (!isFunctionNode(runProp.value)) {
    return shapeError('脚本体对象的 run 必须是函数（async run(params) {...}）', runProp);
  }
  if (assertProp && !isFunctionNode(assertProp.value)) {
    return shapeError('脚本体对象的 assertCompatible 必须是函数', assertProp);
  }
  return [];
}

// 解析（元数据/Schema）+ 语法与入口形态检查；失败抛 ScriptParseError（带稳定错误码）。
export function parseAndCheck(source) {
  const cap = parseScript(source);
  const errors = checkEntry(source, cap);
  if (errors.length) {
    const err = errors[0];
    throw new ScriptParseError(err.code, err.message, err.line);
  }
  return cap;
}

// 编辑器实时诊断用：不抛错，返回 { cap, warnings, errors }。
export function diagnoseScript(source) {
  try {
    const cap = parseAndCheck(source);
    return { cap, warnings: scriptWarnings(source, cap), errors: [] };
  } catch (e) {
    if (e instanceof ScriptParseError) {
      return {
        cap: null,
        warnings: [],
        errors: [{ code: e.code, message: e.message, line: e.line ?? null }],
      };
    }
    throw e;
  }
}
