/**
 * Caspio 内容脚本 · 页面顶部状态条、失败重试、日志自动导出
 *
 * 状态条固定在 Caspio 页面顶部正中，让用户在回到 Caspio 页面时一眼看到提交情况：
 * 待提交数量、暂停原因、失败数量、全部保存成功。所有数据都取自 storage 的内存镜像（CA.store），
 * 刷新状态条不再读取 storage。
 *
 * 本文件还负责把队列状态摘要写到 storage（caspioQueueState:<页面键>），
 * 目标页工具栏据此显示“失败数”与“已暂停”——用户审阅时看不到 Caspio 标签页，
 * 旧版暂停只显示在 Caspio 页面上，用户只会看到待提交数字越涨越高却不知道原因。
 */
(function (CA, S) {
  "use strict";

  const K = S.KEYS;

  /** 是否已经安排了一次刷新（同一轮事件循环内的多次 refresh 调用合并为一次渲染）。 */
  let refreshScheduled = false;

  /** 上次写入 storage 的队列状态摘要（JSON 文本）；内容没变就不重复写。 */
  let lastPublished = "";

  /** “Retry failed” 正在执行中（防止连点两下为同一条失败记录生成两条操作）。 */
  let retrying = false;

  /** 已经请求过自动导出的会话 ID，避免每次队列清空都重复请求（后台也会再检查一次是否已导出）。 */
  const exportRequested = new Set();

  /**
   * 请求刷新状态条。可以随意多次调用：渲染被推迟到当前同步代码结束之后，并且只执行一次。
   */
  function refresh() {
    if (refreshScheduled) return;
    refreshScheduled = true;
    Promise.resolve().then(() => {
      refreshScheduled = false;
      try {
        render();
      } catch (e) {
        /* 状态条仅为提示，渲染出错不影响提交流程 */
        console.warn("[Caspio Assistant] 状态条渲染失败:", e);
      }
    });
  }

  /**
   * 统计最近一轮会话在本页面上的日志条目。
   * @returns {{sessionId:string|null, stats:{saved:number, failed:number, skipped:number, total:number}}}
   *   sessionId 为 null 表示最近一轮会话与本页面无关（不是从这个 DataPage 发起的）
   */
  function collectStats() {
    const pageKey = CA.config.getPageKey();
    const stats = { saved: 0, failed: 0, skipped: 0, total: 0 };
    let seen = 0;
    for (const entry of CA.store.logs.values()) {
      /* 旧版本写的日志没有 dataPageId，视为属于本页面 */
      if (entry.dataPageId && entry.dataPageId !== pageKey) continue;
      seen += 1;
      if (entry.status === "Skipped") { stats.skipped += 1; continue; }
      stats.total += 1;
      if (entry.status === "Saved") stats.saved += 1;
      else if (entry.status === "Failed") stats.failed += 1;
    }
    return { sessionId: seen ? CA.store.lastSessionId : null, stats };
  }

  /** 重新统计并渲染顶部状态条，同时更新队列状态摘要。 */
  function render() {
    const pending = CA.scheduler.pendingOps().length;
    const { sessionId, stats } = collectStats();
    const ended = sessionId ? CA.store.sessionEnds.get(sessionId) || null : null;
    const pause = pending > 0 ? CA.scheduler.policy.pauseInfo() : null;
    publishQueueState(pending, sessionId, stats, pause);
    renderStatusBar({ pending, sessionId, stats, ended, pause });
  }

  /**
   * 把队列状态摘要写入 storage，供目标页工具栏读取。
   *
   * 只有“本标签页有待提交操作”或“本标签页是当前会话的 Caspio 标签页”时才写，
   * 避免同一 DataPage 的另一个标签页用自己的（空）状态覆盖掉真正在提交的那个标签页的状态。
   * 摘要里不包含待提交数量（工具栏自己数操作键），这样每个决定只需写一次（保存数 +1）。
   *
   * @param {number} pending - 本标签页的待提交数
   * @param {string|null} sessionId - 最近一轮会话 ID
   * @param {{saved:number, failed:number}} stats
   * @param {Object|null} pause - 暂停信息
   */
  function publishQueueState(pending, sessionId, stats, pause) {
    const session = CA.store.session;
    const owner = pending > 0 || (session && session.caspioTabId === CA.state.myTabId);
    if (!owner) return;
    const summary = {
      tabId: CA.state.myTabId,
      state: pause ? "paused" : CA.waf.isRecovering() ? "recovering" : "running",
      reason: pause ? pause.reason : "",
      sessionId: sessionId || "",
      saved: stats.saved,
      failed: stats.failed
    };
    const json = JSON.stringify(summary);
    if (json === lastPublished) return;
    lastPublished = json;
    S.storageSet({ [K.QUEUE_STATE_PREFIX + CA.config.getPageKey()]: { ...summary, updatedAt: Date.now() } });
  }

  /** 用户关闭过状态条的会话 ID（每个浏览器本地记忆，避免再次打开 Caspio 页面时反复提示）。 */
  function getDismissedSession() {
    try { return localStorage.getItem("caspioAssistantDismissedSession"); } catch (e) { return null; }
  }
  function setDismissedSession(id) {
    try { localStorage.setItem("caspioAssistantDismissedSession", id); } catch (e) { /* 忽略 */ }
  }

  /**
   * 渲染顶部居中的状态条。
   *
   * 有积压时（不可关闭）：
   * - blocked：被 Caspio 的安全检查（AWS WAF）拦截且静默恢复失败，需要用户刷新页面；
   * - paused：连接问题或 Caspio 异常，已暂停并在自动重试；
   * - waiting：页面上还没有结果表，表格出现后自动继续；
   * - busy：正常提交中（如有失败附加 “· M failed”）。
   * 无积压时（可点 × 关闭）：
   * - failed：最近一轮有失败，提供 Retry failed；
   * - done：全部成功，仅在会话进行中或结束后 30 分钟内显示。
   * 只要有最近一轮会话，都提供 Download log。
   *
   * @param {{pending:number, sessionId:string|null, stats:Object, ended:Object|null, pause:Object|null}} s
   */
  function renderStatusBar(s) {
    const recentlyEnded = !s.ended || (Date.now() - (s.ended.endedAt || 0) < 30 * 60 * 1000);
    let mode = null;
    if (s.pending > 0 && s.pause) {
      mode = s.pause.reason === "waf" ? "blocked" : s.pause.reason === "no-table" ? "waiting" : "paused";
    } else if (s.pending > 0) {
      mode = "busy";
    } else if (s.sessionId && getDismissedSession() !== s.sessionId) {
      if (s.stats.failed > 0) mode = "failed";
      else if (s.stats.saved > 0 && recentlyEnded) mode = "done";
    }

    let bar = document.getElementById("caspio-assistant-status");
    if (!mode) {
      if (bar) bar.remove();
      return;
    }
    ensureStatusBarStyle();
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "caspio-assistant-status";
      bar.setAttribute("role", "status");
      document.body.appendChild(bar);
    }
    /* blocked / paused 复用红色样式，waiting 复用琥珀色样式 */
    bar.className = "cas-" + (mode === "blocked" || mode === "paused" ? "failed" : mode === "waiting" ? "busy" : mode);
    bar.textContent = "";

    const text = document.createElement("span");
    text.className = "cas-text";
    if (mode === "blocked") {
      text.textContent = `⚠ Caspio security check required · ${s.pending} pending`;
      bar.title = "Caspio's firewall asked this browser to verify itself again, so saving is paused. " +
        "Reload the page to continue. Your pending decisions are kept and will be saved after the reload.";
    } else if (mode === "paused" && s.pause.reason === "network") {
      text.textContent = `⚠ Saving paused — connection problem · ${s.pending} pending`;
      bar.title = "Caspio could not be reached" + (s.pause.detail ? ` (${s.pause.detail})` : "") + ". " +
        "Your pending decisions are kept and saving is retried automatically.";
    } else if (mode === "paused") {
      text.textContent = `⚠ Saving paused — Caspio is not accepting updates · ${s.pending} pending`;
      bar.title = "Caspio did not accept the last update" + (s.pause.detail ? ` (${s.pause.detail})` : "") + ". " +
        "Your pending decisions are kept and saving is retried automatically. If this does not clear up, reload the page.";
    } else if (mode === "waiting") {
      text.textContent = `⏳ ${s.pending} pending — waiting for the results list on this page`;
      bar.title = "The records are not listed on this page yet. Saving continues automatically once the results table is shown.";
    } else if (mode === "busy" && CA.waf.isRecovering()) {
      text.textContent = `⏳ Re-verifying with Caspio… ${s.pending} pending`;
      bar.title = "Caspio's firewall asked this browser to verify itself again. This usually takes a few seconds.";
    } else if (mode === "busy") {
      text.textContent = `⏳ Saving to Caspio: ${s.pending} pending` + (s.stats.failed ? ` · ${s.stats.failed} failed` : "");
      bar.title = "Approval decisions waiting to be saved to Caspio. Keep this tab open until all are saved.";
    } else if (mode === "failed") {
      text.textContent = `⚠ ${s.stats.failed} of ${s.stats.total} decision${s.stats.total === 1 ? "" : "s"} could not be saved to Caspio`;
      bar.title = "Open the review log to see why, or retry them now.";
    } else {
      text.textContent = `✓ All ${s.stats.saved} decision${s.stats.saved === 1 ? "" : "s"} saved to Caspio`;
      bar.title = "";
    }
    bar.appendChild(text);

    if (mode === "blocked" || (mode === "paused" && s.pause.reason !== "network")) {
      bar.appendChild(makeBarButton("Reload page", "Reload this Caspio page and continue saving", () => {
        /* 待提交操作已持久化在 storage 中，刷新安全；置位以免 beforeunload 弹出“离开此网站？” */
        CA.state.expectingReload = true;
        location.reload();
      }));
    }
    if (mode === "blocked" || mode === "paused") {
      bar.appendChild(makeBarButton("Try again", "Retry now without reloading the page", () => CA.scheduler.retryNow()));
    }
    if (mode === "failed") {
      bar.appendChild(makeBarButton("Retry failed", "Submit the failed decisions again", () => retryFailed(s.sessionId)));
    }
    if (s.sessionId) {
      bar.appendChild(makeBarButton("Download log", "Download the review log of this session as a CSV file", () => {
        S.sendMessage({ action: "exportReviewLog", sessionId: s.sessionId });
      }));
    }
    /* 有积压时不可关闭：暂停需要用户知情，关闭后积压的审批可能一直不提交 */
    if (mode === "failed" || mode === "done") {
      const close = makeBarButton("×", "Dismiss", () => {
        setDismissedSession(s.sessionId);
        bar.remove();
      });
      close.classList.add("cas-close");
      bar.appendChild(close);
    }
  }

  /** 创建状态条按钮。 */
  function makeBarButton(label, title, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  /**
   * 注入状态条样式（以 <style> 方式一次性注入）。
   * 固定在页面顶部正中、超高 z-index；字号 18px 加粗，确保在 Caspio 页面上足够醒目。
   */
  function ensureStatusBarStyle() {
    if (document.getElementById("caspio-assistant-status-style")) return;
    const style = document.createElement("style");
    style.id = "caspio-assistant-status-style";
    style.textContent = `
      #caspio-assistant-status {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        z-index: 2147483647; display: flex; align-items: center; gap: 12px;
        max-width: calc(100vw - 32px); box-sizing: border-box;
        padding: 12px 22px; border-radius: 10px;
        font: 700 18px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
        box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
      }
      #caspio-assistant-status.cas-busy { background: #ffc107; color: #1a1a1a; box-shadow: 0 6px 24px rgba(0,0,0,.35), inset 0 0 0 2px #e0a800; }
      #caspio-assistant-status.cas-failed { background: #dc3545; color: #ffffff; }
      #caspio-assistant-status.cas-done { background: #28a745; color: #ffffff; }
      #caspio-assistant-status .cas-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #caspio-assistant-status button {
        font: 600 13px/1 inherit; font-family: inherit; cursor: pointer; white-space: nowrap;
        padding: 7px 12px; border-radius: 6px; border: 1px solid rgba(0, 0, 0, 0.25);
        background: rgba(255, 255, 255, 0.9); color: #1a1a1a;
      }
      #caspio-assistant-status button:hover { background: #ffffff; }
      #caspio-assistant-status button.cas-close {
        background: transparent; border: none; color: inherit; font-size: 20px; padding: 0 4px;
      }
    `;
    document.head.appendChild(style);
  }

  /**
   * 把最近一轮会话中失败的审批重新放回待执行队列。
   *
   * 为每条失败日志生成新的操作键（时间戳格式与后台一致，保证排在已有操作之后；归属标记为本标签页），
   * 并把日志状态改回 Pending；操作带上原日志键，处理完后原日志条目原地更新（尝试次数累加）。
   *
   * @param {string} sessionId - 会话 ID
   * @returns {Promise<void>}
   */
  async function retryFailed(sessionId) {
    if (retrying || CA.state.myTabId == null) return;
    retrying = true;
    try {
      const pageKey = CA.config.getPageKey();
      const now = Date.now();
      const writes = {};
      let n = 0;
      for (const [logKey, entry] of CA.store.logs) {
        if (entry.sessionId !== sessionId || entry.status !== "Failed") continue;
        if (entry.dataPageId && entry.dataPageId !== pageKey) continue;
        n += 1;
        const opKey = K.OP_PREFIX + String(now).padStart(14, "0") + "-r" + String(n).padStart(3, "0");
        writes[opKey] = {
          recordId: entry.recordId,
          choice: entry.decision,
          createdAt: now,
          sessionId,
          logKey,
          dataPageId: pageKey,
          caspioTabId: CA.state.myTabId
        };
        writes[logKey] = { ...entry, status: "Pending", error: "" };
      }
      if (n) {
        console.log(`[Caspio Assistant] 重新提交失败的审批 ${n} 条`);
        await S.storageSet(writes);
      }
    } finally {
      retrying = false;
    }
  }

  /**
   * 检查已结束的审阅会话：若某会话的全部操作都已处理完（没有属于它的待执行操作键）
   * 且尚未导出，则请求后台生成 CSV 并直接下载到本地。
   *
   * 由 Caspio 页面触发的原因：只有这里知道提交何时真正完成；后台收到请求后会在锁内
   * 再次检查“是否已导出”，因此多处同时触发也只会下载一次。Caspio 页面若已关闭，
   * 用户可点击浏览器工具栏上的扩展图标手动导出。
   */
  function maybeExportFinishedSessions() {
    const pendingSessions = new Set();
    for (const op of CA.store.ops.values()) {
      if (op.sessionId) pendingSessions.add(op.sessionId);
    }
    for (const [sessionId, info] of CA.store.sessionEnds) {
      if (!info || info.exported || pendingSessions.has(sessionId) || exportRequested.has(sessionId)) continue;
      exportRequested.add(sessionId);
      S.sendMessage({ action: "exportReviewLog", sessionId, auto: true }).then((answer) => {
        /* 后台没有应答（例如 Service Worker 正在重启）：允许下次再请求 */
        if (!answer) exportRequested.delete(sessionId);
      });
    }
  }

  CA.statusBar = { refresh, retryFailed, maybeExportFinishedSessions };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
