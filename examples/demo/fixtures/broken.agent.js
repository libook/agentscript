// 故意做成"不该被安装"的脚本：元数据齐全（所以 URL 后缀、MIME 都对），
// 但缺 @schema 块——解析器会在这一条上拒绝。
// 用途：验收直达安装的拒绝路径——页面该出一条说明横幅，而不是毫无反应。
// 放在 fixtures/ 而不是 examples/ 下，是因为 examples/*.agent.js 有全量解析测试。
// ==AgentScript==
// @name        broken
// @namespace   agentscript-examples
// @description 演示不可安装的脚本：故意漏掉 @schema
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/slow
// ==/AgentScript==
async () => ({ ok: true });
