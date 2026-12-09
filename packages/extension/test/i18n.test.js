// 界面文案（ADR-0012）：原生 _locales 文件 + 可覆盖的语言。
// 纯逻辑：加载器与浏览器语言都由外部注入，测试不碰 chrome.* / fetch。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { I18n, resolveLang, formatMessage, SUPPORTED_LANGS, DEFAULT_LANG } from '../src/i18n.js';

const DICTS = {
  zh_CN: {
    app_title: { message: 'AgentScript 执行器' },
    status_online: { message: '已连接 · {count} 个执行器在线' },
    only_zh: { message: '只有中文' },
  },
  en: {
    app_title: { message: 'AgentScript Executor' },
    status_online: { message: 'Connected · {count} executors online' },
  },
};
const load = async (lang) => {
  if (!DICTS[lang]) throw new Error(`no locale ${lang}`);
  return DICTS[lang];
};

test('语言解析：显式偏好优先，其次浏览器语言，不认识的外语退到英文', () => {
  assert.equal(resolveLang('auto', 'zh-CN'), 'zh_CN');
  assert.equal(resolveLang('auto', 'en-US'), 'en');
  assert.equal(resolveLang('auto', 'ja'), 'en', '不认识的语言给英文，而不是中文');
  assert.equal(resolveLang('en', 'zh-CN'), 'en', '设置里选了英文就不看浏览器');
  assert.equal(resolveLang('zh_CN', 'en-US'), 'zh_CN');
  assert.equal(resolveLang('fr', 'zh-CN'), 'zh_CN', '偏好值非法时按 auto 处理');
  assert.equal(resolveLang(undefined, undefined), DEFAULT_LANG);
  assert.deepEqual(SUPPORTED_LANGS, ['zh_CN', 'en']);
});

test('占位符替换：只认 {name} 形式，缺参数时原样留着（不静默吞掉）', () => {
  assert.equal(formatMessage('已连接 · {count} 个执行器在线', { count: 2 }), '已连接 · 2 个执行器在线');
  assert.equal(formatMessage('已连接 · {count} 个执行器在线', {}), '已连接 · {count} 个执行器在线');
  assert.equal(formatMessage('没有占位符'), '没有占位符');
  assert.equal(formatMessage('价格 $1 元', { 1: 'x' }), '价格 $1 元', '位置占位符不处理，避免误替换');
  // $name$ 是原生本地化的写法，用了它扩展会加载不了（Chrome 要求声明 placeholders）
  assert.equal(formatMessage('旧写法 $count$ 不替换', { count: 2 }), '旧写法 $count$ 不替换');
});

test('取文案：命中当前语言；缺失时退到默认语言；都没有则回显键名', async () => {
  const i18n = await I18n.create({ load, pref: 'en', uiLanguage: 'en-US' });
  assert.equal(i18n.lang, 'en');
  assert.equal(i18n.t('app_title'), 'AgentScript Executor');
  assert.equal(i18n.t('status_online', { count: 2 }), 'Connected · 2 executors online');
  assert.equal(i18n.t('only_zh'), '只有中文', '英文缺这条时退到默认语言');
  assert.equal(i18n.t('no_such_key'), 'no_such_key', '两边都没有时回显键名，QA 一眼能看见');
});

test('切换语言：立即生效并通知订阅者（选项页据此整体重绘）', async () => {
  const i18n = await I18n.create({ load, pref: 'zh_CN', uiLanguage: 'zh-CN' });
  const seen = [];
  i18n.onChange(() => seen.push(i18n.lang));
  assert.equal(i18n.t('app_title'), 'AgentScript 执行器');
  await i18n.setPref('en');
  assert.equal(i18n.lang, 'en');
  assert.equal(i18n.t('app_title'), 'AgentScript Executor');
  assert.deepEqual(seen, ['en']);
  await i18n.setPref('auto');
  assert.equal(i18n.lang, 'zh_CN', 'auto 回到浏览器语言');
});

test('语言文件缺失不炸：退到默认语言，界面照常能显示', async () => {
  const flaky = async (lang) => {
    if (lang === 'en') throw new Error('404');
    return DICTS[lang];
  };
  const i18n = await I18n.create({ load: flaky, pref: 'en', uiLanguage: 'en-US' });
  assert.equal(i18n.lang, 'zh_CN');
  assert.equal(i18n.t('app_title'), 'AgentScript 执行器');
});

test('并发 setPref 不会交错：最终状态与最后一次请求一致', async () => {
  // 两次请求同时发出、慢的那次后完成：不串行的话 dict 会停在慢的那次，
  // 而 lang 可能已经是最新的——界面上就是"标题英文、按钮中文"。
  const delays = { zh_CN: 60, en: 5 };
  const slowLoad = async (lang) => {
    await new Promise((r) => setTimeout(r, delays[lang] ?? 0));
    return DICTS[lang];
  };
  const i18n = await I18n.create({ load: slowLoad, pref: 'zh_CN', uiLanguage: 'zh-CN' });
  // 故意让"先发出的 zh_CN"慢完成：它不该盖掉后发出的 en
  await Promise.all([i18n.setPref('zh_CN'), i18n.setPref('en')]);
  assert.equal(i18n.lang, 'en', 'lang 应当是最后一次请求的');
  assert.equal(i18n.t('app_title'), 'AgentScript Executor', 'dict 也应当是最后一次请求的');
});
