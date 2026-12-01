// 配对页 content script：监听页面确认事件，把令牌转交 background 认领。
// 仅注入 127.0.0.1 配对页（manifest content_scripts matches 限定）。
const api = globalThis.browser ?? globalThis.chrome;

// 配对页确认后经宿主 WebSocket 收到 pair_confirmed，页面派发此事件供扩展感知。
// 页面无法直接 postMessage 到 content script 的隔离 world？可以：window.postMessage 共享。
window.addEventListener('message', (ev) => {
  if (ev.source !== window) return;
  if (ev.data?.agentscriptPairToken) {
    api.runtime.sendMessage({ type: 'claim_pair', token: ev.data.agentscriptPairToken });
  }
});