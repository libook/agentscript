// 错误码 → 界面文案键（ADR-0012）。
//
// 界面不直接显示宿主或解析器给的 message（那是中文硬编码），而是按码取本地化文案，
// 原始 message 作为"详情"附带——排障时原文仍然有用，但不该是用户读的第一句话。
//
// 护栏：packages/extension/test/error-text.test.js 会扫 core 与 host 的源码，
// 新增错误码而忘了在这里加映射，测试会红。

export const TEXT_KEYS = {
  // ---- 解析器（core）----
  PARSE_MISSING_META_BLOCK: 'err_parse_missing_meta_block',
  PARSE_DUPLICATE_TAG: 'err_parse_duplicate_tag',
  PARSE_MISSING_NAME: 'err_parse_missing_name',
  PARSE_MISSING_MATCH: 'err_parse_missing_match',
  PARSE_MISSING_ENTRY: 'err_parse_missing_entry',
  PARSE_BAD_MATCH_PATTERN: 'err_parse_bad_match_pattern',
  PARSE_BAD_MATCH_HOST: 'err_parse_bad_match_host',
  PARSE_BAD_MATCH_PORT: 'err_parse_bad_match_port',
  PARSE_MATCH_SCHEME: 'err_parse_match_scheme',
  PARSE_MATCH_ALL_URLS: 'err_parse_match_all_urls',
  PARSE_ENTRY_OUTSIDE_MATCH: 'err_parse_entry_outside_match',
  PARSE_ENTRY_EXCLUDED: 'err_parse_entry_excluded',
  PARSE_BAD_METHODS: 'err_parse_bad_methods',
  PARSE_BAD_TIMEOUT: 'err_parse_bad_timeout',
  PARSE_MISSING_SCHEMA: 'err_parse_missing_schema',
  PARSE_MULTIPLE_SCHEMA: 'err_parse_multiple_schema',
  PARSE_SCHEMA_BEFORE_META: 'err_parse_schema_before_meta',
  PARSE_CODE_BEFORE_SCHEMA: 'err_parse_code_before_schema',
  PARSE_SCHEMA_BAD_JSON: 'err_parse_schema_bad_json',
  PARSE_SCHEMA_MISSING_PARAMS: 'err_parse_schema_missing_params',
  PARSE_ENTRY_PLACEHOLDER_UNDECLARED: 'err_parse_entry_placeholder_undeclared',
  PARSE_MISSING_BODY: 'err_parse_missing_body',
  // ---- Schema 形状（core.assertSchemaShape）----
  SCHEMA_NOT_OBJECT: 'err_schema_not_object',
  SCHEMA_TYPE_EMPTY: 'err_schema_type_empty',
  SCHEMA_TYPE_INVALID: 'err_schema_type_invalid',
  SCHEMA_REQUIRED_INVALID: 'err_schema_required_invalid',
  SCHEMA_ENUM_INVALID: 'err_schema_enum_invalid',
  SCHEMA_PATTERN_NOT_STRING: 'err_schema_pattern_not_string',
  SCHEMA_PATTERN_BAD_REGEX: 'err_schema_pattern_bad_regex',
  SCHEMA_NUMBER_EXPECTED: 'err_schema_number_expected',
  SCHEMA_INTEGER_EXPECTED: 'err_schema_integer_expected',
  SCHEMA_OBJECT_EXPECTED: 'err_schema_object_expected',
  SCHEMA_ARRAY_EXPECTED: 'err_schema_array_expected',
  // ---- 宿主与执行器（线协议 ERROR_CODES + 宿主直接写出的码）----
  EXECUTOR_OFFLINE: 'err_executor_offline',
  EXECUTOR_INCOMPATIBLE: 'err_executor_incompatible',
  EXECUTOR_NOT_FOUND: 'err_executor_not_found',
  CAPABILITY_NOT_FOUND: 'err_capability_not_found',
  AMBIGUOUS_CAPABILITY: 'err_ambiguous_capability',
  AMBIGUOUS_EXECUTOR: 'err_ambiguous_executor',
  INVALID_PARAMS: 'err_invalid_params',
  TIMEOUT: 'err_timeout',
  SCRIPT_ERROR: 'err_script_error',
  PERMISSION_DENIED: 'err_permission_denied',
  RESULT_TOO_LARGE: 'err_result_too_large',
  URL_MISMATCH: 'err_url_mismatch',
  PAGE_NAVIGATED: 'err_page_navigated',
  HOST_PERMISSION_MISSING: 'err_host_permission_missing',
  PAGE_INCOMPATIBLE: 'err_page_incompatible',
  PAGE_CLOSED: 'err_page_closed',
  INVOCATION_CANCELLED: 'err_invocation_cancelled',
  HOST_NOT_RUNNING: 'err_host_not_running',
  HOST_STOPPING: 'err_host_stopping',
  SYSTEM: 'err_system',
  DEBUG_SNAPSHOT_EXPIRED: 'err_debug_snapshot_expired',
  DEBUG_SNAPSHOT_NOT_FOUND: 'err_debug_snapshot_not_found',
  DEV_SESSION_REQUIRED: 'err_dev_session_required',
  DEV_SESSION_ENDED: 'err_dev_session_ended',
  WAIT_TIMEOUT: 'err_wait_timeout',
  UNAUTHORIZED: 'err_unauthorized',
  UNKNOWN_MESSAGE: 'err_unknown_message',
  // ---- 扩展侧静态检查（acorn 解析器：语法与入口形态）----
  JS_SYNTAX_ERROR: 'err_js_syntax',
  JS_ENTRY_SHAPE: 'err_js_entry_shape',
  // ---- 宿主 validate --url 预检 ----
  URL_NOT_MATCHED: 'err_url_not_matched',
  // ---- 启发式警告（不阻断批准）----
  WARN_DESCRIPTION: 'warn_description',
  WARN_NO_ASSERT_COMPATIBLE: 'warn_no_assert_compatible',
  WARN_UNDECLARED_WRITE_METHOD: 'warn_undeclared_write_method',
  WARN_UNDECLARED_PARAM_REF: 'warn_undeclared_param_ref',
  WARN_UNUSED_PARAM: 'warn_unused_param',
  WARN_METHODS_UNUSED: 'warn_methods_unused',
  WARN_BAD_UPDATE_URL: 'warn_bad_update_url',
  // ---- 调用记录里的非错误终态 ----
  ok: 'status_ok',
  UNKNOWN: 'status_unknown',
};

export function statusTextKey(status) {
  return TEXT_KEYS[status] ?? null;
}

// 「下一步」建议（议题 16 的场景表：调用失败后看原因 = 错误码 + 人话 + 下一步）。
// 只给有明确下一步的码配文案；没有就不显示——编一句"请检查配置"出来只会稀释真信息。
export const NEXT_STEP_KEYS = {
  EXECUTOR_OFFLINE: 'next_executor_offline',
  EXECUTOR_INCOMPATIBLE: 'next_executor_incompatible',
  CAPABILITY_NOT_FOUND: 'next_capability_not_found',
  TIMEOUT: 'next_timeout',
  URL_MISMATCH: 'next_url_mismatch',
  PAGE_NAVIGATED: 'next_page_navigated',
  PAGE_INCOMPATIBLE: 'next_page_incompatible',
  PAGE_CLOSED: 'next_page_closed',
  INVOCATION_CANCELLED: 'next_invocation_cancelled',
  SCRIPT_ERROR: 'next_script_error',
  PERMISSION_DENIED: 'next_permission_denied',
  INVALID_PARAMS: 'next_invalid_params',
  RESULT_TOO_LARGE: 'next_result_too_large',
  HOST_NOT_RUNNING: 'next_host_not_running',
  HOST_STOPPING: 'next_host_stopping',
  UNKNOWN: 'next_unknown',
};

export function nextStepKey(code) {
  return NEXT_STEP_KEYS[code] ?? null;
}

// text 为 null 表示"这个码还没有本地化文案"：调用方应当退回显示 detail，
// 而不是显示一个键名或空串。
export function describeError(t, code, detail = '') {
  const key = TEXT_KEYS[code];
  return { text: key ? t(key) : null, detail: detail ?? '' };
}
