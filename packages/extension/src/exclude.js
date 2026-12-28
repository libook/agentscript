// 开发会话排除列表匹配（ADR-0030）：选项页维护的域名/URL 模式；命中即不记录。
// 支持：完整/通配 URL（含 ://，按 * 通配整个 href）；host 或 host/path（不含 scheme：
// 匹配该主机及其子域，可选 * 通配；带路径时按路径+查询通配）。空模式忽略。

function wildcardMatch(pattern, text) {
  const escaped = pattern
    .split('*')
    .map((seg) => seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  try {
    return new RegExp(`^${escaped}$`).test(text);
  } catch {
    return false;
  }
}

export function matchesExclude(rawUrl, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  const href = u.href.toLowerCase();
  const pathAndQuery = `${u.pathname}${u.search}`.toLowerCase();
  for (const raw of patterns) {
    const p = String(raw ?? '').trim().toLowerCase();
    if (!p) continue;
    if (p.includes('://')) {
      if (wildcardMatch(p, href)) return true;
      continue;
    }
    const slash = p.indexOf('/');
    const hostPart = slash >= 0 ? p.slice(0, slash) : p;
    const pathPart = slash >= 0 ? p.slice(slash) : '';
    let hostOk = false;
    if (hostPart.startsWith('*.')) {
      const base = hostPart.slice(2);
      hostOk = host === base || host.endsWith(`.${base}`);
    } else if (hostPart.includes('*')) {
      hostOk = wildcardMatch(hostPart, host);
    } else if (hostPart) {
      hostOk = host === hostPart || host.endsWith(`.${hostPart}`);
    }
    if (!hostOk) continue;
    if (!pathPart) return true;
    if (wildcardMatch(pathPart, pathAndQuery)) return true;
  }
  return false;
}
