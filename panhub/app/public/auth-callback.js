import { TrimApp } from "/app/panhub/vendor/trim-web-app.js";

const sdk = new TrimApp({ appName: "panhub" });
const parsed = sdk.parseAppAuthCallback(window.location.href);
const expected = localStorage.getItem("panhub.auth.state") || "";
const stateOk = Boolean(expected) && parsed.state === expected;
let result = {
  status: parsed.status,
  error: parsed.error,
  method: parsed.method,
  appName: parsed.appName,
  state: parsed.state,
  path: parsed.path
};
if (!stateOk) {
  result = { ...result, status: "error", error: "state_mismatch" };
}
const success = result.status === "success" && ["pickUserFile", "pickSharedFile"].includes(result.method) && stateOk;
const message = { type: "panhub:auth-result", result };

const title = document.querySelector("#title");
const detail = document.querySelector("#message");
const mark = document.querySelector("#mark");
if (success) {
  title.textContent = "目录授权成功";
  detail.textContent = "飞牛已为 PanHub 授予所选目录的访问权限，可以回到原来的 PanHub 页面继续。";
  mark.textContent = "✓";
} else if (result.status === "cancel") {
  title.textContent = "已取消目录授权";
  detail.textContent = "没有选择目录，你可以关闭本页返回 PanHub 重试。";
  mark.textContent = "↩";
} else {
  title.textContent = "目录授权未完成";
  detail.textContent = result.error === "access_denied" ? "你没有授权该目录，或当前账号没有此权限。" : "授权结果无效或已过期，请关闭本页返回 PanHub 重试。";
  mark.textContent = "!";
}
document.querySelector("#back")?.classList.remove("hidden");

// Use both channels: postMessage covers popup windows, while
// BroadcastChannel also reaches the opener if the browser opened a tab.
try {
  if (window.opener && !window.opener.closed) window.opener.postMessage(message, window.location.origin);
} catch {}
try {
  const channel = new BroadcastChannel("panhub-auth");
  channel.postMessage(message);
  setTimeout(() => { try { channel.close(); } catch {} }, 1200);
} catch {}
if (success || result.status === "cancel") setTimeout(() => { try { window.close(); } catch {} }, 900);
