/**
 * 兜底页脚本（fallback.html）
 *
 * 只负责页面正文：显示打不开的地址与原因，并提供“重试”。
 * 审批工具栏由同一页面里加载的 target-content.js 负责，与普通目标页上的完全相同。
 *
 * 地址栏参数（由 background.js 的 showFallback 拼接）：
 * - u：打不开的地址
 * - e：Chrome 的网络错误代码（如 net::ERR_NAME_NOT_RESOLVED）或其他说明
 */
(function () {
  "use strict";

  /** 常见网络错误代码对应的说明（面向审批人，英文）。未收录的代码原样显示。 */
  const REASONS = {
    "net::ERR_NAME_NOT_RESOLVED": "The site's address could not be found (the domain does not exist or DNS failed).",
    "net::ERR_CONNECTION_REFUSED": "The site refused the connection.",
    "net::ERR_CONNECTION_RESET": "The connection was reset.",
    "net::ERR_CONNECTION_CLOSED": "The site closed the connection.",
    "net::ERR_CONNECTION_TIMED_OUT": "The site took too long to respond.",
    "net::ERR_TIMED_OUT": "The site took too long to respond.",
    "net::ERR_INTERNET_DISCONNECTED": "This computer is not connected to the internet.",
    "net::ERR_ADDRESS_UNREACHABLE": "The site's address is unreachable.",
    "net::ERR_SSL_PROTOCOL_ERROR": "The site did not provide a secure connection.",
    "net::ERR_CERT_AUTHORITY_INVALID": "The site's security certificate is not trusted.",
    "net::ERR_CERT_COMMON_NAME_INVALID": "The site's security certificate does not match its address.",
    "net::ERR_CERT_DATE_INVALID": "The site's security certificate has expired or is not yet valid.",
    "net::ERR_TOO_MANY_REDIRECTS": "The site redirected too many times.",
    "net::ERR_EMPTY_RESPONSE": "The site did not send any data.",
    "net::ERR_BLOCKED_BY_CLIENT": "The request was blocked by a browser extension or setting."
  };

  const params = new URLSearchParams(location.search);
  const failedUrl = params.get("u") || "";
  const errorCode = params.get("e") || "";

  /**
   * 只接受 http/https 地址。本页面只会被扩展自己导航到，但地址最终会被赋给链接和 location，
   * 多做一次校验可以确保无论参数里是什么，都不会执行到 javascript: 之类的地址。
   */
  let safeUrl = "";
  try {
    const parsed = new URL(failedUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") safeUrl = parsed.href;
  } catch (e) {
    /* 非法地址：只显示文本，不提供重试 */
  }

  document.getElementById("failed-url").textContent = failedUrl || "(unknown address)";
  document.getElementById("failed-reason").textContent =
    (REASONS[errorCode] || "Chrome could not open this page.") + (errorCode ? ` (${errorCode})` : "");

  const retry = document.getElementById("retry");
  const openNew = document.getElementById("open-new");
  if (safeUrl) {
    /* replace 而不是 assign：重试成功后，“后退”不会再回到这个兜底页 */
    retry.addEventListener("click", () => location.replace(safeUrl));
    openNew.href = safeUrl;
  } else {
    retry.disabled = true;
    openNew.remove();
  }
})();
