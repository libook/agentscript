// 界面文案（ADR-0012）。
//
// 字符串放在原生 `_locales/<lang>/messages.json`（扩展名与商店本地化都认这个位置），
// 但取值不依赖 `i18n.getMessage`：浏览器原生接口只能跟随浏览器语言，而设置页要能覆盖。
// 于是这里自己加载同一批文件——格式一致，谁来读都行。
//
// 加载器与浏览器语言都由外部注入，模块本身不碰 chrome.* / fetch，测试直接喂字典。

export const SUPPORTED_LANGS = ['zh_CN', 'en'];
export const DEFAULT_LANG = 'zh_CN';
// 浏览器语言不在支持列表里时给英文：给一个完全看不懂中文的用户中文界面是更差的默认。
const FALLBACK_LANG = 'en';

// 偏好：'auto' 跟随浏览器，或 SUPPORTED_LANGS 之一。非法值一律按 auto 处理。
export function resolveLang(pref, uiLanguage) {
  if (pref && pref !== 'auto' && SUPPORTED_LANGS.includes(pref)) return pref;
  const base = String(uiLanguage ?? '').toLowerCase();
  if (base.startsWith('zh')) return 'zh_CN';
  if (base.startsWith('en')) return 'en';
  return uiLanguage ? FALLBACK_LANG : DEFAULT_LANG;
}

// 只认 {name} 形式的具名占位符。缺参数时原样保留——静默替换成 undefined
// 会让界面上出现 "已连接 · undefined 个执行器"，比留着占位符更难查。
//
// 为什么不是 $name$：Chrome 与 Firefox 的原生本地化把 $name$ 当作带位置参数的
// 变量，必须在同一条目里声明 placeholders，否则**整个扩展加载不了**（Chrome 报
// "Variable $count$ used but not defined"，卡在清单解析阶段）。而文案替换由本模块
// 自己做（这样设置页才能覆盖浏览器语言），不需要原生那一套。花括号是原生解析器
// 不碰的字符，两边就都不冲突了。
// packages/extension/test/locales.test.js 有一条护栏钉住"文案里不许出现 $"。
export function formatMessage(message, subs) {
  const text = String(message ?? '');
  if (!subs) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(subs, name) ? String(subs[name]) : whole);
}

const textOf = (entry) => (typeof entry === 'string' ? entry : entry?.message ?? '');

export class I18n {
  // load(lang) → 解析后的 messages.json；uiLanguage 来自 i18n.getUILanguage()
  static async create({ load, pref = 'auto', uiLanguage = '' }) {
    const i18n = new I18n(load, uiLanguage);
    await i18n.setPref(pref);
    return i18n;
  }

  constructor(load, uiLanguage) {
    this.load = load;
    this.uiLanguage = uiLanguage;
    this.lang = DEFAULT_LANG;
    this.dict = {};
    this.fallback = {};
    this.listeners = new Set();
    this.pending = null;
  }

  async setPref(pref) {
    // 串行化：两次 setPref 并发时（选项页快速来回切语言），后完成的那次会覆盖
    // 先完成的那次的 dict，lang 与 dict 可能来自不同语言——界面上就是"标题英文、
    // 按钮中文"。链式排队让后一次请求等前一次落定。
    this.pending = (this.pending ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.#applyPref(pref));
    return this.pending;
  }

  async #applyPref(pref) {
    const wanted = resolveLang(pref, this.uiLanguage);
    let lang = wanted;
    let dict;
    try {
      dict = (await this.load(lang)) ?? {};
    } catch {
      // 语言文件缺失：整个退到默认语言。lang 要如实反映"界面上实际是哪国话"，
      // 否则设置页会显示 English 而界面是中文。
      lang = DEFAULT_LANG;
      dict = await this.#loadDefault();
    }
    this.lang = lang;
    this.dict = dict;
    this.fallback = lang === DEFAULT_LANG ? dict : await this.#loadDefault();
    for (const fn of this.listeners) fn(this.lang);
  }

  async #loadDefault() {
    try {
      return (await this.load(DEFAULT_LANG)) ?? {};
    } catch {
      return {};
    }
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // 键在当前语言里没有时退到默认语言；两边都没有则回显键名——宁可界面上出现
  // 一个显眼的 key，也不要出现空字符串（那看起来像"功能没加载出来"）。
  t(key, subs) {
    const entry = this.dict[key] ?? this.fallback[key];
    if (entry === undefined) return key;
    return formatMessage(textOf(entry), subs);
  }

  has(key) {
    return this.dict[key] !== undefined || this.fallback[key] !== undefined;
  }
}
