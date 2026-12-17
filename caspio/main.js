/**
 * Caspio 内容脚本 · 初始化与事件监听
 *
 * 本文件在 manifest 的 js 数组中排在最后，是唯一在加载时就执行逻辑的文件。它负责：
 * 1. 拦截用户点击外部链接，扫描表格建立审阅会话；
 * 2. 向后台注册本标签页、加载 storage 镜像，然后启动调度器；
 * 3. 监听 storage 变化，把增量应用到镜像并唤醒调度器 / 刷新状态条；
 * 4. 仍有未提交操作时，阻止用户无意中关闭或刷新页面。
 */
(function (CA, S) {
  "use strict";

  /* ====== 点击外部链接 → 建立审阅会话 ====== */

  document.addEventListener("click", (event) => {
    const link = event.target && event.target.closest ? event.target.closest("a") : null;
    if (!link || !link.href) return;

    /* 只处理指向 Caspio 之外的网页链接 */
    if (!S.externalHttpUrl(link.href)) return;

    const row = link.closest("tr");
    if (!row) return;

    const editLink = row.querySelector(CA.dom.EDIT_LINK);
    if (!editLink) return;

    const allItems = CA.dom.scanAllRows();
    const clickedRecordId = CA.dom.extractRecordId(editLink.href);

    let startIndex = allItems.findIndex((item) => item.recordId === clickedRecordId);
    if (startIndex === -1) startIndex = 0;

    /* 交由后台在会话锁内建立新会话（同时结束上一轮未完成的会话、生成审核日志所需的 sessionId，
     * 并记录本标签页为该会话的 Caspio 标签页）。dataPageId 用来标记此后每条审批操作的归属。
     *
     * 注意：这里刻意不清空尚未提交的操作键。它们是用户在上一轮已经做出的有效审批，
     * 清空会造成静默丢失；调度器会在新一轮审阅的同时继续把它们提交完。 */
    S.sendMessage({
      action: "startSession",
      items: allItems,
      currentIndex: startIndex,
      config: CA.config.getCurrentConfig(),
      dataPageId: CA.config.getPageKey()
    }).then((answer) => {
      if (answer && answer.status === "started") {
        console.log(`[Caspio Assistant] 审阅会话已建立: ${allItems.length} 项, 起始索引: ${startIndex}`);
      } else {
        console.warn("[Caspio Assistant] 审阅会话建立失败:", answer && answer.error ? answer.error : "no response from the extension");
      }
    });
  });

  /* ====== storage 变化 → 更新镜像、唤醒调度器、刷新状态条 ====== */

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !S.isExtensionContextValid()) return;
      const delta = CA.store.applyChanges(changes);
      if (!CA.state.ready) return;
      /* 有操作键写入（新决定、失败重试、被本标签页认领）时唤醒调度器；processQueue 可以随意多次调用 */
      if (delta.opUpserted) CA.scheduler.processQueue();
      if (delta.statusChanged) CA.statusBar.refresh();
      if (delta.endsChanged) CA.statusBar.maybeExportFinishedSessions();
    });
  } catch (e) {
    /* 扩展上下文已失效，忽略 */
  }

  /* 浏览器报告网络恢复：若队列因连接问题暂停，立即探测而不必等退避时间走完 */
  window.addEventListener("online", () => {
    if (CA.state.ready) CA.scheduler.retryNow();
  });

  /**
   * 仍有未提交操作时，阻止用户无意中关闭或刷新 Caspio 页面。
   *
   * 待提交操作依赖本页面的 DOM（行序号、Edit 按钮）与会话令牌来提交；页面一旦关闭，
   * 剩余操作要等用户重新打开同一 DataPage 才会继续。浏览器会显示其标准的“离开此网站？”确认框。
   * 扩展自己发起的刷新（UI 引擎点击 Update、状态条的 Reload page）会先置位 expectingReload，避免误拦截。
   */
  window.addEventListener("beforeunload", (event) => {
    if (CA.state.pendingCount > 0 && !CA.state.expectingReload) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  /* ====== 初始化 ====== */

  /**
   * 向后台注册本标签页，取得标签页 ID。
   *
   * 后台同时会把“无主”的待提交操作认领给本标签页（规则见 background.js 的 handleRegisterCaspioTab）。
   * Service Worker 可能正在启动，没有应答时稍等再试几次；始终失败则本页面不处理任何操作
   * （没有标签页 ID 就无法判断哪些操作归自己）。
   *
   * @returns {Promise<number|null>} 标签页 ID；失败返回 null
   */
  async function registerTab() {
    const cfg = CA.config.getCurrentConfig();
    const message = {
      action: "registerCaspioTab",
      dataPageId: CA.config.getPageKey(),
      optionValues: (cfg.options || []).map((o) => o.value)
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = await S.sendMessage(message);
      if (answer && typeof answer.tabId === "number") return answer.tabId;
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
    return null;
  }

  (async function init() {
    if (!S.isExtensionContextValid()) return;

    /* 先迁移旧版遗留的操作数组，随后的注册才能把它们认领过来 */
    await CA.store.migrateLegacyOperations();

    const tabId = await registerTab();
    if (tabId == null) {
      console.warn("[Caspio Assistant] 无法向扩展后台注册本标签页，待提交操作不会在此页面处理。请刷新页面重试。");
      return;
    }
    CA.state.myTabId = tabId;

    await CA.store.load();
    CA.state.ready = true;

    /* 页面加载后启动一次队列消化：这是“页面刷新后继续处理队列”的入口。
     * 结果表此时可能还没渲染出来，调度器会自己等它出现（见 scheduler.js 的 holdForResultsTable）。 */
    CA.scheduler.processQueue();
    CA.statusBar.refresh();
    CA.statusBar.maybeExportFinishedSessions();
  })();
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
