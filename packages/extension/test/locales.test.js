// 语言文件护栏（ADR-0012）。
//
// 两条会让人"看不出来"的坏法：
//   1. 代码里用了某个键，语言文件里却没有 —— i18n.t 会回显键名，界面上出现
//      一个 err_parse_missing_name 这样的东西，只有真机点到那条路径才看得见。
//   2. 两个语言文件的键集合不一样 —— 中文有、英文没有时，英文界面会静默退到中文，
//      读起来像"翻译漏了"，但没人会收到任何信号。
//
// 取键的写法不止 t('key') 一种：data-i18n 属性、TEXT_KEYS 映射表、以及
// ['approval_meta_name', p.name] 这样把键放在数组里再 t(key) 的间接写法。
// 所以这里扫的是"源码里所有键形状的字面量"，再减掉一张明确的非文案白名单——
// 宁可让新增协议消息时多碰一次白名单，也不要漏掉间接取键。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_LANGS, DEFAULT_LANG } from '../src/i18n.js';
import { TEXT_KEYS, NEXT_STEP_KEYS } from '../src/error-text.js';

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(pkg, rel), 'utf8');
const dict = (lang) => JSON.parse(read(`src/_locales/${lang}/messages.json`));

// 扫得到字面量的源文件（UI 层）
const UI_SOURCES = ['src/options.js', 'src/background.js', 'src/direct-install.js', 'src/error-text.js', 'src/popup.js', 'src/dev-session.js', 'src/dev-capture.js', 'src/dev-delivery.js'];

// 键形状：小写字母开头、含至少一个下划线、全小写数字下划线。
const KEY_SHAPE = /[a-z][a-z0-9]*(?:_[a-z0-9]+)+/;

// 源码里长得像键、但不是文案的东西：通道状态名与 runtime 消息类型。
// 新增这类标识时要在这里登记一次——这是本护栏唯一的维护成本。
const NOT_TEXT = new Set([
  // channel 的状态机取值（options.js 用 `status_${state}` 动态拼键，扫不到字面量）
  'idle', 'connecting', 'online', 'needs_pairing', 'rejected', 'incompatible', 'host_stopped',
  'offline_wait', 'background_unavailable',
  // runtime 消息类型
  'claim_pair', 'clear_credential', 'install_from_url', 'ui_lang', 'log_clear',
  'cancel_task', 'clear_queue', 'get_cli_offer', 'clear_cli_offer',
  // 编辑器试跑（P1.4）
  'editor_trial_run', 'editor_trial_cancel',
  // 开发会话（P2.2 / P2.4 / ADR-0030）
  'dev_status', 'dev_session_start', 'dev_session_stop', 'dev_session_clear', 'dev_session_stop_ui', 'dev_session_l2', 'dev_session_freeze',
  'dev_session_add_tab', 'dev_session_remove_tab', 'approval_done',
  // 宿主→扩展通道的查询帧类型（dev-session.js 过滤掉帧类型字段）
  'query_capture',
  // 开发会话结束原因（内部标识，不直接显示）
  'user_stopped', 'cross_origin', 'tab_closed', 'invalid_session', 'frozen_expired',
]);

function literals() {
  const out = new Map(); // key -> 出现位置，便于报错时定位
  for (const file of UI_SOURCES) {
    for (const m of read(file).matchAll(/'([a-z][a-z0-9]*(?:_[a-z0-9]+)+)'/g)) out.set(m[1], file);
  }
  for (const file of ['src/options.html', 'src/popup.html']) {
    for (const m of read(file).matchAll(/data-i18n(?:-placeholder|-title)?="([a-z0-9_]+)"/g)) out.set(m[1], file);
  }
  for (const target of ['chrome', 'firefox']) {
    for (const m of read(`src/manifest.${target}.json`).matchAll(/__MSG_([a-z0-9_]+)__/g)) out.set(m[1], `manifest.${target}.json`);
  }
  // 两张码表的值是运行时查出来的，源码里没有字面量：把它们算作用到了
  for (const key of [...Object.values(TEXT_KEYS), ...Object.values(NEXT_STEP_KEYS)]) out.set(key, 'error-text.js');
  return out;
}

const used = literals();
const usedTextKeys = [...used].filter(([k]) => !NOT_TEXT.has(k)).map(([k]) => k);

// 动态拼出来的键：状态名来自 channel 的状态机，源码里没有完整字面量。
const DYNAMIC_STATUS = [
  'idle', 'connecting', 'online', 'needs_pairing', 'rejected', 'incompatible', 'host_stopped',
  'offline_wait', 'background_unavailable',
].map((s) => `status_${s}`);

test('护栏本身没空转：扫到的键足够多', () => {
  assert.ok(usedTextKeys.length >= 150, `只扫到 ${usedTextKeys.length} 个键，扫描方式可能失效了`);
  assert.ok(usedTextKeys.includes('approval_meta_name'), '间接取键（数组里的键）必须被扫到，否则护栏形同虚设');
});

for (const lang of SUPPORTED_LANGS) {
  test(`${lang}：源码用到的每个键都有文案`, () => {
    const d = dict(lang);
    const missing = [...usedTextKeys, ...DYNAMIC_STATUS].filter((k) => !(k in d));
    assert.deepEqual(missing, [], `${lang} 缺少：${missing.map((k) => `${k}（${used.get(k) ?? '动态'}）`).join(', ')}`);
  });

  test(`${lang}：每条文案都是 { message: 非空字符串 }`, () => {
    for (const [key, entry] of Object.entries(dict(lang))) {
      assert.equal(typeof entry, 'object', `${key} 应当是对象`);
      assert.equal(typeof entry.message, 'string', `${key}.message 应当是字符串`);
      assert.ok(entry.message.trim(), `${key}.message 是空的`);
    }
  });
}

test('两个语言文件的键集合完全一致（否则英文界面会静默退回中文）', () => {
  const [a, b] = SUPPORTED_LANGS.map((l) => Object.keys(dict(l)).sort());
  assert.deepEqual(a, b);
});

test('占位符在两个语言里一致（漏一个就是英文界面上留着 {count}）', () => {
  const names = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();
  const zh = dict('zh_CN');
  const en = dict('en');
  for (const key of Object.keys(zh)) {
    assert.deepEqual(names(en[key].message), names(zh[key].message), `${key} 的占位符两边不一致`);
  }
});

// 这条护栏拦的是"扩展整个装不上"：Chrome 与 Firefox 的原生本地化把 message 里的
// $name$ 当作带位置参数的变量，未声明 placeholders 时 Chrome 直接拒绝加载清单
// （"Variable $count$ used but not defined"），而错误发生在清单解析阶段，
// 界面上根本进不去——只有真机装一次才看得见。文案替换由我们自己的 I18n 做，
// 用 {name}，原生解析器不碰花括号。
test('文案里不许出现 $（会让浏览器拒绝加载扩展）', () => {
  for (const lang of SUPPORTED_LANGS) {
    const offenders = Object.entries(dict(lang))
      .filter(([, entry]) => entry.message.includes('$'))
      .map(([key]) => key);
    assert.deepEqual(offenders, [], `${lang} 里这些文案含 $，改用 {name}：${offenders.join(', ')}`);
  }
});

test('没有孤儿键：语言文件里的每条文案都真的被用到', () => {
  const orphans = Object.keys(dict(DEFAULT_LANG)).filter((k) => !used.has(k) && !DYNAMIC_STATUS.includes(k));
  assert.deepEqual(orphans, [], `这些键在源码里没有任何引用：${orphans.join(', ')}`);
});

test('默认语言是受支持语言之一，且两个 manifest 都声明了它', () => {
  assert.ok(SUPPORTED_LANGS.includes(DEFAULT_LANG));
  for (const target of ['chrome', 'firefox']) {
    const m = JSON.parse(read(`src/manifest.${target}.json`));
    assert.equal(m.default_locale, DEFAULT_LANG, `${target} 的 default_locale 应为 ${DEFAULT_LANG}`);
    // 用了 __MSG_*__ 就必须有 default_locale，否则浏览器不知道去哪找
    for (const field of ['name', 'description']) {
      assert.match(m[field], /^__MSG_[a-z0-9_]+__$/, `${target}.${field} 应走 __MSG_*__`);
      const key = m[field].slice(6, -2);
      assert.ok(key in dict(DEFAULT_LANG), `${target}.${field} 指向的 ${key} 在默认语言里不存在`);
    }
  }
});

// 验收里"英文界面不该残留中文"这一条，靠肉眼翻三页是找不全的——尤其是来自底层的文案
// （解析错误、配置包坏条目、宿主错误码）。这两条把它变成可自动跑的检查。
const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

test('英文文案里不许出现中日韩字符', () => {
  const offenders = Object.entries(dict('en')).filter(([, e]) => CJK.test(e.message)).map(([k]) => k);
  assert.deepEqual(offenders, [], `en 里这些文案含中文：${offenders.join(', ')}`);
});

test('界面代码里没有硬编码中文（注释除外）', () => {
  // 只查"会被显示出来"的位置：JS 的字符串字面量 + HTML 的文本节点。
  // 注释里的中文是给人读的，不算。
  const stripComments = (code) => code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

  for (const file of ['src/options.js', 'src/background.js', 'src/popup.js', 'src/dev-session.js', 'src/dev-capture.js', 'src/dev-delivery.js']) {
    const code = stripComments(read(file));
    const hits = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)]
      .map((m) => m[2])
      .filter((s) => CJK.test(s));
    assert.deepEqual(hits, [], `${file} 里有硬编码中文，应走 i18n：${hits.join(' | ')}`);
  }

  // HTML 的文本节点：语言名（简体中文 / English）按惯例用各自的本地写法，允许
  for (const file of ['src/options.html', 'src/popup.html']) {
    const html = read(file)
      .replace(/<style[\s\S]*?<\/style>/g, '')
      .replace(/<script[\s\S]*?<\/script>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    const allowed = ['简体中文'];
    const nodes = [...html.matchAll(/>([^<]+)</g)].map((m) => m[1].trim()).filter((s) => CJK.test(s) && !allowed.includes(s));
    assert.deepEqual(nodes, [], `${file} 里有硬编码中文：${nodes.join(' | ')}`);
  }
});
