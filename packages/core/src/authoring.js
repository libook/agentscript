// 脚本编写辅助：脚手架模板与静态启发式警告（票 20 / P0.1、P0.2）。
// 宿主 Rust 侧有同规则的移植实现（crates/host/src/templates.rs、warnings.rs），
// 两端通过共享样例测试保持一致。

export const TEMPLATE_NAMES = Object.freeze(['read', 'write', 'visible', 'spa']);
export const DEFAULT_TEMPLATE = 'read';

export const WARNING_CODES = Object.freeze({
  DESCRIPTION: 'WARN_DESCRIPTION',
  NO_ASSERT_COMPATIBLE: 'WARN_NO_ASSERT_COMPATIBLE',
  UNDECLARED_WRITE_METHOD: 'WARN_UNDECLARED_WRITE_METHOD',
  UNDECLARED_PARAM_REF: 'WARN_UNDECLARED_PARAM_REF',
  UNUSED_PARAM: 'WARN_UNUSED_PARAM',
  METHODS_UNUSED: 'WARN_METHODS_UNUSED',
  BAD_UPDATE_URL: 'WARN_BAD_UPDATE_URL',
});

// 更新地址（ADR-0033）：只接受 https 绝对地址，不能带内嵌凭据或占位符。
// 语法刻意收窄为可移植子集（与宿主 Rust 侧同规则），避免依赖两端 URL 实现差异。
const UPDATE_URL_RE =
  /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?(?:[/?#]\S*)?$/i;

export function normalizeUpdateUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value.includes('{{') || value.includes('}}')) return null;
  const m = UPDATE_URL_RE.exec(value);
  if (!m) return null;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return value;
}

const DEFAULT_DESCRIPTION = {
  read: 'TODO：用一句话说明这个能力读取哪些数据、什么时候用、适用于哪个站点或页面',
  write: 'TODO：用一句话说明这个能力会修改什么数据、写操作的前置条件、适用于哪个站点或页面',
  visible: 'TODO：用一句话说明这个能力在可见页面上等待什么（如人工验证/确认）、适用于哪个站点或页面',
  spa: 'TODO：用一句话说明这个能力读取单页应用里的哪些异步渲染数据、适用于哪个站点或页面',
};

const EXTRA_META = {
  read: ['// @timeout     30'],
  write: ['// @timeout     60'],
  visible: ['// @visible     true', '// @timeout     180'],
  spa: ['// @timeout     60'],
};

// 脚本体模板（只读/写确认/可见等待/异步渲染）。不含任何运行时 helper 依赖，
// 内联的 waitFor/deadline 轮询片段都在脚本体内部。
const TEMPLATE_BODIES = {
  read: `({
  // 兼容性断言：每次调用先确认页面仍是脚本期待的结构；必须显式 return true。
  // 抛出的 Error message 会原样作为 PAGE_INCOMPATIBLE 的原因。
  assertCompatible() {
    if (!document.querySelector('main')) {
      throw new Error('页面缺少 main：可能被重定向，或站点已改版');
    }
    return true;
  },
  async run(params) {
    // TODO：把选择器换成目标页面上的真实结构。
    const title = document.querySelector('h1')?.textContent?.trim() ?? '';
    const items = [...document.querySelectorAll('main a')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      href: el.getAttribute('href') ?? '',
    }));
    return { title, items };
  },
})`,

  write: `({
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
})`,

  visible: `({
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
})`,

  spa: `({
  async assertCompatible() {
    // 单页应用常在导航后异步渲染：先等容器出现，再进入 run；上限留在 @timeout 内。
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.querySelector('main')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('页面缺少 main：可能仍在加载或站点已改版');
  },
  async run(params) {
    // 轮询等待异步渲染完成的列表；给明确超时错误，不把失败拖到引擎 TIMEOUT。
    const deadline = Date.now() + 10_000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = [...document.querySelectorAll('main [data-item]')];
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!rows.length) throw new Error('等待异步列表超时：未找到 main [data-item]');
    return { count: rows.length, items: rows.map((el) => el.textContent?.trim() ?? '') };
  },
})`,
};

const TEMPLATE_SCHEMAS = {
  read: `{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "title": { "type": "string" },
      "items": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": { "text": { "type": "string" }, "href": { "type": "string" } },
          "required": ["text", "href"]
        }
      }
    },
    "required": ["title", "items"]
  }
}`,
  write: `{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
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
}`,
  visible: `{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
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
}`,
  spa: `{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "count": { "type": "number" },
      "items": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["count", "items"]
  }
}`,
};

const MATCH_RE = /^(https?|\*):\/\/([^/]+)(\/.*)$/i;

export function deriveEntry(match) {
  const m = MATCH_RE.exec(String(match ?? '').trim());
  if (!m) return 'https://example.com/page';
  const scheme = m[1].toLowerCase() === '*' ? 'https' : m[1].toLowerCase();
  let authority = m[2];
  const colon = authority.lastIndexOf(':');
  let host = authority;
  let port = '';
  if (colon !== -1 && /^\d+$/.test(authority.slice(colon + 1))) {
    host = authority.slice(0, colon);
    port = authority.slice(colon);
  }
  if (host === '*') host = 'example.com';
  else if (host.startsWith('*.')) host = `www.${host.slice(2)}`;
  let path = m[3].replace(/\*/g, 'page');
  if (!path.startsWith('/')) path = `/${path}`;
  return `${scheme}://${host}${port}${path}`;
}

function entryPlaceholders(entry) {
  const out = [];
  for (const m of String(entry).matchAll(/\{\{(\w+)\}\}/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// 生成脚手架源码。未指定 match/entry 时使用占位值并在元数据块内注明需要替换；
// 生成的源码应直接通过 parseScript 与宿主 validate。
export function buildTemplate(options = {}) {
  const template = options.template ?? DEFAULT_TEMPLATE;
  if (!TEMPLATE_NAMES.includes(template)) {
    throw new Error(`未知模板：${template}`);
  }
  const name = String(options.name ?? '').trim();
  if (!name) throw new Error('缺少 @name');
  const namespace = String(options.namespace ?? '').trim();
  const matchProvided = options.match != null && String(options.match).trim() !== '';
  const entryProvided = options.entry != null && String(options.entry).trim() !== '';
  const match = matchProvided ? String(options.match).trim() : 'https://example.com/*';
  const entry = entryProvided ? String(options.entry).trim() : deriveEntry(match);
  const description = String(options.description ?? '').trim() || DEFAULT_DESCRIPTION[template];
  const placeholders = entryPlaceholders(entry);

  const meta = ['// ==AgentScript==', `// @name        ${name}`];
  if (namespace) meta.push(`// @namespace   ${namespace}`);
  else meta.push('// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）');
  meta.push(`// @description ${description}`);
  meta.push('// @version     0.1.0');
  meta.push(`// @match       ${match}`);
  if (!matchProvided) meta.push(`// 未指定 --match：上面的 @match 是占位，替换为目标站点范围`);
  if (!entryProvided) meta.push(`// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面`);
  meta.push(`// @entry       ${entry}`);
  meta.push(...EXTRA_META[template]);
  if (template === 'write') meta.push('// 若脚本自己用 fetch/XHR 发写请求，在这里声明 @methods（如 // @methods GET, POST）');
  meta.push('// ==/AgentScript==');

  const properties = placeholders.map((p) => `"${p}": { "type": "string" }`).join(', ');
  const required = placeholders.map((p) => `"${p}"`).join(', ');
  const schema = TEMPLATE_SCHEMAS[template]
    .replace('__PARAMS_PROPERTIES__', properties)
    .replace('__PARAMS_REQUIRED__', required);

  return `${meta.join('\n')}\n/* @schema\n${schema}\n*/\n${TEMPLATE_BODIES[template]}\n`;
}

// 去掉 JS 注释（保留字符串字面量与换行），供启发式扫描使用。
// 简单状态机；不处理正则字面量中的 //（启发式检查允许这点误差）。
export function stripJsComments(code) {
  let out = '';
  let i = 0;
  const s = String(code ?? '');
  let quote = null;
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < s.length) {
        out += next;
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) {
        out += s[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < s.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function lineNumberAt(source, index) {
  if (index < 0) return null;
  return source.slice(0, index).split('\n').length;
}

// 静态启发式警告：只提示、不阻断、不改变退出码。宿主 Rust 侧有同规则移植。
export function scriptWarnings(source, cap) {
  const warnings = [];
  const add = (code, message, line = null) => warnings.push({ code, message, line });

  const description = String(cap.description ?? '').trim();
  if (!description) {
    add(WARNING_CODES.DESCRIPTION, '缺少 @description：Agent 在能力清单里看不到这个能力是做什么的');
  } else if ([...description].length < 8) {
    add(WARNING_CODES.DESCRIPTION, '@description 过短：写清做什么、什么时候用、适用哪个站点或页面');
  }

  const updateTag = /^\s*\/\/\s*@updateURL\b(.*)$/m.exec(source);
  if (updateTag && !cap.updateUrl) {
    const line = lineNumberAt(source, updateTag.index);
    const raw = updateTag[1].trim();
    let message;
    if (!raw) message = '@updateURL 为空：需要填写 https:// 开头的完整脚本地址';
    else if (/^http:\/\//i.test(raw)) message = '@updateURL 只支持 https 地址（不支持 http）：请改用 https 链接';
    else message = '@updateURL 必须是 https:// 开头的绝对地址，且不能含用户名密码或占位符';
    add(WARNING_CODES.BAD_UPDATE_URL, message, line);
  }

  const body = String(cap.body ?? '');
  const code = stripJsComments(body);
  const bodyOffset = source.indexOf(body);
  const bodyStartLine = bodyOffset >= 0 ? lineNumberAt(source, bodyOffset) - 1 : 0;
  const bodyLine = (idx) => {
    if (bodyOffset < 0 || idx == null) return null;
    const newlines = code.slice(0, idx).split('\n').length - 1;
    return bodyStartLine + 1 + newlines;
  };

  if (!/\bassertCompatible\b/.test(code)) {
    add(
      WARNING_CODES.NO_ASSERT_COMPATIBLE,
      '未写 assertCompatible：站点改版时调用会直接执行 run，而不是先返回 PAGE_INCOMPATIBLE',
    );
  }

  // 写方法：fetch method、XHR open、sendBeacon。
  const writeMethods = new Map();
  for (const m of code.matchAll(/\bmethod\s*:\s*['"\u0060](POST|PUT|PATCH|DELETE)['"\u0060]/gi)) {
    const method = m[1].toUpperCase();
    if (!writeMethods.has(method)) writeMethods.set(method, m.index);
  }
  for (const m of code.matchAll(/\.open\s*\(\s*['"\u0060](POST|PUT|PATCH|DELETE)['"\u0060]/gi)) {
    const method = m[1].toUpperCase();
    if (!writeMethods.has(method)) writeMethods.set(method, m.index);
  }
  const beacon = /\bsendBeacon\b/.exec(code);
  if (beacon && !writeMethods.has('POST')) writeMethods.set('POST', beacon.index);
  const declaredMethods = new Set((cap.methods ?? []).map((m) => String(m).toUpperCase()));
  for (const method of [...writeMethods.keys()].sort()) {
    if (!declaredMethods.has(method)) {
      add(
        WARNING_CODES.UNDECLARED_WRITE_METHOD,
        `脚本体使用了 ${method} 请求但未在 @methods 声明：运行期会被拒绝（PERMISSION_DENIED）`,
        bodyLine(writeMethods.get(method)),
      );
    }
  }

  const paramsSchema = cap.contract?.params;
  const declaredParams = new Set(
    paramsSchema && typeof paramsSchema === 'object' && !Array.isArray(paramsSchema)
      ? Object.keys(paramsSchema.properties ?? {})
      : [],
  );
  const referencedParams = new Map();
  for (const m of code.matchAll(/\bparams\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    if (!referencedParams.has(m[1])) referencedParams.set(m[1], m.index);
  }
  for (const m of code.matchAll(/\bparams\s*\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\]/g)) {
    if (!referencedParams.has(m[1])) referencedParams.set(m[1], m.index);
  }
  for (const name of [...referencedParams.keys()].sort()) {
    if (!declaredParams.has(name)) {
      add(
        WARNING_CODES.UNDECLARED_PARAM_REF,
        `脚本体引用了 params.${name}，但 @schema 的 params.properties 未声明该参数`,
        bodyLine(referencedParams.get(name)),
      );
    }
  }
  const entryParams = new Set(entryPlaceholders(cap.entry ?? ''));
  const unused = [...declaredParams].filter((name) => !referencedParams.has(name) && !entryParams.has(name));
  if (unused.length) {
    add(
      WARNING_CODES.UNUSED_PARAM,
      `@schema 声明了未使用的参数：${unused.join(', ')}`,
    );
  }

  const hasMethodsTag = /^\s*\/\/\s*@methods\b/m.test(source);
  const usesNetwork =
    /\bfetch\s*\(/.test(code) ||
    /\bXMLHttpRequest\b/.test(code) ||
    /\bsendBeacon\s*\(/.test(code) ||
    /\bWebSocket\b/.test(code) ||
    /\bEventSource\b/.test(code) ||
    /\.submit\s*\(/.test(code) ||
    /\.requestSubmit\s*\(/.test(code);
  if (hasMethodsTag && !usesNetwork) {
    add(
      WARNING_CODES.METHODS_UNUSED,
      '声明了 @methods 但脚本体未见网络调用：检查是否多声明了方法白名单',
    );
  }
  return warnings;
}
