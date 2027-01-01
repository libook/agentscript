// 回归护栏：Firefox MV3 的 extension_pages 默认 CSP 含 upgrade-insecure-requests，
// 会把到宿主的 ws://127.0.0.1 静默改写成 wss:// 并连接失败（Mozilla bug 1676024 / MV3 默认策略）。
// 两个 manifest 必须显式声明不带该指令的 CSP，并放行回环 ws/http。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (target) => JSON.parse(fs.readFileSync(path.join(src, `manifest.${target}.json`), 'utf8'));

for (const target of ['chrome', 'firefox']) {
  test(`${target}：CSP 不得把 ws:// 升级为 wss://`, () => {
    const csp = read(target).content_security_policy?.extension_pages;
    assert.ok(csp, '必须显式声明 extension_pages CSP（Firefox MV3 默认值会升级不安全请求）');
    assert.doesNotMatch(csp, /upgrade-insecure-requests/, '不得包含 upgrade-insecure-requests');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /object-src 'self'/);
  });

  test(`${target}：connect-src 放行回环通道与配对页`, () => {
    const csp = read(target).content_security_policy.extension_pages;
    const connect = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('connect-src'));
    assert.ok(connect, '必须声明 connect-src（否则无法限制、也无法保证放行）');
    for (const source of ['ws://127.0.0.1:*', 'http://127.0.0.1:*']) {
      assert.ok(connect.includes(source), `connect-src 需包含 ${source}`);
    }
  });

  // 手动检查更新（ADR-0033）：只放行 https 更新地址，绝不放行任意 http
  test(`${target}：connect-src 放行 https 更新地址但不放行 http`, () => {
    const csp = read(target).content_security_policy.extension_pages;
    const connect = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('connect-src'));
    const sources = connect.split(/\s+/).slice(1);
    assert.ok(sources.includes('https:'), 'connect-src 需包含 https:');
    assert.ok(!sources.includes('http:'), 'connect-src 不得放行任意 http:');
  });

  test(`${target}：background 形态与 MV3 目标一致`, () => {
    const m = read(target);
    assert.equal(m.manifest_version, 3);
    if (target === 'chrome') {
      assert.equal(m.background.service_worker, 'background.js');
      assert.ok(m.permissions.includes('userScripts'));
    } else {
      assert.deepEqual(m.background.scripts, ['background.js']);
      assert.ok(m.optional_permissions.includes('userScripts'));
      assert.ok(m.browser_specific_settings.gecko.strict_min_version);
    }
  });

  // 工具栏入口（P2.2，议题 #17）：点图标打开开发会话弹窗；选项页从弹窗里的按钮进入。
  test(`${target}：图标存在且 action 指向开发会话弹窗`, () => {
    const m = read(target);
    assert.equal(m.action.default_popup, 'popup.html', 'action 必须声明 default_popup 指向 popup.html');
    assert.ok(fs.existsSync(path.join(src, 'popup.html')), '缺少 popup.html');
    assert.ok(fs.existsSync(path.join(src, 'popup.js')), '缺少 popup.js');
    const referenced = [...Object.values(m.icons), ...Object.values(m.action.default_icon ?? {})];
    assert.ok(referenced.length >= 3);
    for (const rel of referenced) {
      const file = path.join(src, rel);
      assert.ok(fs.existsSync(file), `缺少图标文件 ${rel}（运行 npm run icons -w @agentscript/extension）`);
      const head = fs.readFileSync(file).subarray(0, 8);
      assert.deepEqual([...head], [137, 80, 78, 71, 13, 10, 26, 10], `${rel} 不是有效 PNG`);
    }
  });

  // 开发会话网络观测（P2.2 / ADR-0028）：webRequest 必须在 optional_permissions，
  // 由用户手势申请；不得进入安装期 permissions。
  test(`${target}：webRequest 位于 optional_permissions 而非 permissions`, () => {
    const m = read(target);
    assert.ok(m.optional_permissions.includes('webRequest'), '必须在 optional_permissions 声明 webRequest');
    assert.ok(!m.permissions.includes('webRequest'), 'webRequest 不得进入安装期 permissions');
  });
}

// AMO（Firefox 附加组件商店）自 2025-11-03 起要求新扩展在 gecko 下声明数据收集权限，
// 缺失会被平台直接阻止提交签名（MISSING_DATA_COLLECTION_PERMISSIONS）。
// 扩展只与用户本机 127.0.0.1 上的宿主通信、不向外部传输数据，必须声明 required: ["none"]。
test('firefox：声明不收集/传输数据（data_collection_permissions）', () => {
  const gecko = read('firefox').browser_specific_settings?.gecko;
  const consent = gecko?.data_collection_permissions;
  assert.ok(consent, 'gecko.data_collection_permissions 缺失会被 AMO 拒绝');
  assert.deepEqual(consent.required, ['none'], '不向外部传输数据只能声明 required: ["none"]');
  if (consent.optional !== undefined) {
    assert.ok(Array.isArray(consent.optional), 'optional 必须是数组');
    assert.ok(!consent.optional.includes('none'), 'optional 不得包含 none');
  }
});

test('选项页入口：弹窗按钮 + 首次安装自动打开', () => {
  const bg = fs.readFileSync(path.join(src, 'background.js'), 'utf8');
  const popup = fs.readFileSync(path.join(src, 'popup.js'), 'utf8');
  assert.match(bg, /openOptionsPage\(\)/, '首次安装仍应自动打开选项页');
  assert.match(popup, /runtime\.openOptionsPage\(\)/, '开发会话弹窗必须提供进入选项页的按钮');
});

// 直达安装需要往标签页注入探针（读 document.contentType 与渲染正文）与安装横幅。
// 缺失该权限时 tabs.onUpdated 仍会触发，但 executeScript 抛错、功能静默失效——用测试钉住。
for (const target of ['chrome', 'firefox']) {
  test(`${target}：声明 scripting 权限（直达安装依赖注入探针）`, () => {
    assert.ok(read(target).permissions.includes('scripting'));
  });

  // 执行期导航判定只认文档提交事件（见 engine.js watchNavigation）；缺该权限会悄悄退化成只能等超时。
  test(`${target}：声明 webNavigation 权限（执行期导航判定依赖文档提交事件）`, () => {
    assert.ok(read(target).permissions.includes('webNavigation'));
  });
}
