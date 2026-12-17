/**
 * 目标页面内容脚本（审批工具栏）
 *
 * 注入到所有非 Caspio 域名的页面（document_start），以及扩展自带的兜底页 fallback.html。
 * 只有“审阅标签页”才会显示工具栏；其他所有页面在读到“当前没有进行中的会话”后立即退出，
 * 不发消息、不唤醒 Service Worker、不改动页面。
 *
 * 功能：
 * 1. 在页面顶部显示审批工具栏：进度（如 “Review 3 / 15”）、审批按钮、Skip / Stop、
 *    Caspio 待提交状态，以及该记录的历史重复信息（Caspio “Duplicates: what happened before” 列）；
 * 2. 用户点击后把决定连同“它属于哪个会话、第几条、哪条记录”一起发给后台，由后台核对并导航到下一条；
 * 3. 预取下一个目标页面的文档。
 *
 * ====== v2.0.0 的主要变化 ======
 *
 * - 先读一个很小的 storage 标志再决定要不要握手。旧版每个网站的每次页面加载都会给后台发 isTargetTab
 *   消息，把 Service Worker 唤醒一次并读一次 storage，哪怕用户根本没在审阅。
 * - 在 document_start 注入：页面还在加载时工具栏就已经可用。旧版要等到 document_idle（DOM 解析完）。
 * - 工具栏放进挂在 <html> 上的 Shadow DOM：样式与目标站互不影响，目标站重写 <body> 也不会把它带走；
 *   若被移除会自动挂回去。旧版用页面级样式表并挂在 <body> 里，会被目标站的全局样式改样、
 *   也会被整页重渲染的站点移除。
 * - 决定带上绑定信息；后台拒绝（工具栏已过期、页面不属于当前条目）或写入失败时如实显示，
 *   不再无条件显示 “Loading next page...”。
 * - 页面不属于当前条目时（用户按了后退/前进）不显示审批按钮，只提供 “Go to current vendor”。
 * - 下一页迟迟打不开时，在当前页面上提供 Retry / Skip，不再无限期停在 “Loading next page...”。
 */
(function (S) {
  "use strict";

  /* 只在顶层框架工作（manifest 未开 all_frames，这里是兜底）；同一文档只初始化一次 */
  if (window.top !== window) return;
  if (globalThis.__caspioAssistantOverlayLoaded) return;
  globalThis.__caspioAssistantOverlayLoaded = true;

  const K = S.KEYS;

  /** 工具栏宿主元素的 id（挂在 <html> 下，内部是封闭的 Shadow DOM）。 */
  const HOST_ID = "caspio-approval-overlay-host";

  /** 加在 <html> 上的类名：后台注入的样式据此给 <body> 顶部留出工具栏的高度。 */
  const ACTIVE_CLASS = "caspio-approval-active";

  /** 做出决定后超过这么久还停在原页面，就认为下一页加载过慢，提供 Retry / Skip。 */
  const SLOW_NAVIGATION_MS = 10000;

  /**
   * 工具栏样式。写在脚本里、以 <style> 放进 Shadow DOM，原因：
   * - Shadow DOM 内的样式只作用于工具栏，目标站的样式也进不来，两边互不干扰；
   * - 不需要把样式表注入到用户浏览的每一个网页（旧版的 overlay.css 就是这样）。
   * :host 的 all: initial 切断从页面继承下来的字体、颜色、行高等属性。
   */
  const STYLE = `
    :host { all: initial; }
    .cao-bar {
      box-sizing: border-box; width: 100%;
      background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%); color: #ffffff;
      padding: 14px 24px; display: flex; align-items: center; justify-content: center;
      flex-wrap: wrap; gap: 12px 16px;
      font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
      text-align: left; direction: ltr;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.4);
    }
    .cao-label { font-weight: 600; margin-right: 8px; white-space: nowrap; }
    .cao-buttons { display: flex; gap: 10px; }
    .cao-btn {
      margin: 0; padding: 8px 20px; border: none; border-radius: 6px;
      font: 600 13px/1.2 inherit; font-family: inherit; cursor: pointer;
      transition: all 0.2s ease; white-space: nowrap;
    }
    .cao-btn:hover { transform: translateY(-1px); box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3); }
    .cao-btn:active { transform: translateY(0); }
    .cao-btn-approve { background-color: #28a745; color: #ffffff; }
    .cao-btn-approve:hover { background-color: #218838; }
    .cao-btn-approve-kam { background-color: #007bff; color: #ffffff; }
    .cao-btn-approve-kam:hover { background-color: #0069d9; }
    .cao-btn-decline { background-color: #dc3545; color: #ffffff; }
    .cao-btn-decline:hover { background-color: #c82333; }
    .cao-btn-cancel { background-color: rgba(255, 255, 255, 0.15); color: #cccccc; margin-left: 8px; }
    .cao-btn-cancel:hover { background-color: rgba(255, 255, 255, 0.25); color: #ffffff; }
    .cao-processing { color: #a0d2ff; font-weight: 600; }
    .cao-notice { color: #ffd66b; font-weight: 600; }
    .cao-error { color: #ff8a95; font-weight: 600; }
    .cao-pending {
      padding: 4px 10px; border-radius: 12px; background-color: rgba(255, 255, 255, 0.1);
      color: #9fb3c8; font-size: 12px; font-weight: 600; white-space: nowrap;
    }
    .cao-pending.cao-pending-busy { background-color: rgba(255, 193, 7, 0.2); color: #ffc107; }
    .cao-pending.cao-pending-failed { background-color: rgba(220, 53, 69, 0.25); color: #ff8a95; }
    .cao-dup-none {
      padding: 4px 10px; border-radius: 12px; background-color: rgba(40, 167, 69, 0.2);
      color: #8fe3a5; font-size: 12px; font-weight: 600; white-space: nowrap;
    }
    .cao-dup-banner {
      flex: 0 0 100%; display: flex; align-items: center; justify-content: center; flex-wrap: wrap;
      gap: 10px; padding: 10px 16px; border-radius: 8px; background-color: #ffc107; color: #1a1a1a;
      font-size: 16px; font-weight: 600; box-sizing: border-box; box-shadow: inset 0 0 0 2px #e0a800;
    }
    .cao-dup-title { font-weight: 800; text-transform: uppercase; letter-spacing: 0.02em; white-space: nowrap; }
    .cao-dup-text { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; word-break: break-word; }
    .cao-dup-line { display: block; }
    .cao-dup-badge { display: inline-block; padding: 2px 8px; margin: 0 2px; border-radius: 4px; font-weight: 800; color: #ffffff; }
    .cao-dup-type { background-color: #1a1a2e; }
    .cao-dup-approved { background-color: #28a745; }
    .cao-dup-declined { background-color: #dc3545; }
  `;

  /* ====== 运行时状态 ====== */

  /** 工具栏 DOM：{ host, bar, resizeObserver }；未显示时为 null。 */
  let ui = null;
  /** 最近一次握手得到的状态（见 background.js 的 buildOverlayState）。 */
  let state = null;
  /** 当前显示模式：none / normal / stale / busy / slow / error / done / ended。 */
  let mode = "none";
  /** 握手序号：只采用最后一次握手的结果，丢弃过期的应答。 */
  let handshakeSeq = 0;
  /** 本文档是否还没握过手（后台据此只注入一次留白样式）。 */
  let firstHandshake = true;
  /** storage / 历史条目监听是否已注册（只注册一次）。 */
  let listenersAttached = false;
  /** 监视宿主元素是否被页面移除的观察者。 */
  let hostObserver = null;
  /** 最近若干次“把工具栏挂回去”的时间戳，用于限速，防止与页面脚本互相拉扯成死循环。 */
  let reattachTimes = [];
  /** “下一页加载过慢”的定时器。 */
  let slowTimer = null;
  /** 已经为哪个地址加过预取链接。 */
  let prefetchedUrl = "";
  /** 最近一次上报给后台的历史条目 key。 */
  let lastEntryKey = "";

  /* ---- Caspio 待提交状态标记用到的数据 ---- */
  /** storage 中全部待执行操作的键名。 */
  let opKeys = new Set();
  /** 键名快照加载期间收到的操作键变化：键 → 是否存在。加载完成后置为 null。 */
  let opKeyDeltas = null;
  /** Caspio 页面写入的队列状态摘要 { state, reason, sessionId, saved, failed }。 */
  let queueState = null;
  /** Caspio 标签页是否已被关闭。 */
  let caspioTabClosed = false;
  /** 状态标记元素（当前模式不显示它时为 null）。 */
  let chipEl = null;

  /* ====== 握手 ====== */

  /** 本次文档加载的导航类型：navigate / reload / back_forward / prerender。 */
  function navigationType() {
    try {
      const entry = performance.getEntriesByType("navigation")[0];
      return (entry && entry.type) || "navigate";
    } catch (e) {
      return "navigate";
    }
  }

  /**
   * 当前浏览历史条目的 key（Navigation API）。同一个历史条目无论后退、前进、刷新多少次都不变，
   * 后台用它判断“这个页面属于第几条”。浏览器不支持时返回空串。
   */
  function currentEntryKey() {
    try {
      return window.navigation && window.navigation.currentEntry ? window.navigation.currentEntry.key || "" : "";
    } catch (e) {
      return "";
    }
  }

  /**
   * 向后台握手并取回工具栏状态。
   *
   * 先读 storage 里的会话游标：没有进行中的会话就直接返回 null，不给后台发消息。
   * 这一步让用户日常浏览的所有页面都不会唤醒 Service Worker。
   *
   * @param {string} [navTypeOverride] - 覆盖导航类型（从 bfcache 恢复时传 "back_forward"）
   * @returns {Promise<Object|null>} 本标签页是审阅标签页时返回状态；否则返回 null。
   *   握手期间又发起了新的握手时返回 undefined（调用方应放弃本次结果）。
   */
  async function handshake(navTypeOverride) {
    if (!S.isExtensionContextValid()) return null;
    const seq = ++handshakeSeq;
    const stored = await S.storageGet(K.SESSION);
    if (seq !== handshakeSeq) return undefined;
    if (!stored[K.SESSION]) return null;

    lastEntryKey = currentEntryKey();
    const answer = await S.sendMessage({
      action: "isTargetTab",
      navType: navTypeOverride || navigationType(),
      entryKey: lastEntryKey,
      first: firstHandshake
    });
    firstHandshake = false;
    if (seq !== handshakeSeq) return undefined;
    return answer && answer.isTarget ? answer : null;
  }

  /**
   * 握手并按结果显示工具栏。
   *
   * @param {string} [navTypeOverride] - 见 handshake
   * @param {string} [endedText] - 若握手发现本标签页已不是审阅标签页：给了这段文字就显示“会话已结束”提示，
   *   没给就直接移除工具栏
   */
  async function boot(navTypeOverride, endedText) {
    const answer = await handshake(navTypeOverride);
    if (answer === undefined) return;
    if (!answer) {
      if (endedText && ui) render("ended", { text: endedText });
      else teardown();
      return;
    }
    state = answer;
    caspioTabClosed = !!answer.caspioTabClosed;
    attachListeners();
    render(state.pageMatches ? "normal" : "stale");
    loadChipData();
    if (state.pageMatches) prefetchNextPage();
  }

  /* ====== 工具栏 DOM ====== */

  /**
   * 创建（或取回）工具栏宿主与 Shadow DOM。
   *
   * 宿主挂在 <html> 下而不是 <body> 里：document_start 时 <body> 还不存在；
   * 而且很多站点会整体重写 <body>。宿主自身的关键样式用行内 !important 写死，
   * 目标站针对 div 或 html 子元素的全局规则无法把它隐藏或挪走。
   */
  function ensureUi() {
    if (ui) return ui;
    const host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", "Caspio Approval Assistant");
    host.style.cssText = "all: initial !important; display: block !important; position: fixed !important; " +
      "top: 0 !important; left: 0 !important; right: 0 !important; z-index: 2147483647 !important;";

    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    const bar = document.createElement("div");
    bar.className = "cao-bar";
    root.appendChild(style);
    root.appendChild(bar);

    ui = { host, bar, resizeObserver: null };
    mountHost();

    /* 工具栏高度不固定（出现 Duplicates 横幅、窗口变窄导致按钮换行时会变高），
     * 用 ResizeObserver 把实际高度同步给页面留白 */
    if (typeof ResizeObserver === "function") {
      ui.resizeObserver = new ResizeObserver(syncOffset);
      ui.resizeObserver.observe(bar);
    }
    watchHost();
    return ui;
  }

  /** 把宿主挂到 <html> 下，并打开页面顶部留白。 */
  function mountHost() {
    const root = document.documentElement;
    if (!root || !ui) return;
    if (ui.host.parentNode !== root) root.appendChild(ui.host);
    if (!root.classList.contains(ACTIVE_CLASS)) root.classList.add(ACTIVE_CLASS);
    syncOffset();
  }

  /** 把工具栏的实际高度写入 CSS 变量，页面顶部留白随之调整。 */
  function syncOffset() {
    const root = document.documentElement;
    if (!root || !ui) return;
    root.style.setProperty("--cao-overlay-height", ui.bar.offsetHeight + "px");
  }

  /**
   * 监视宿主是否被页面移除、<html> 上的类名是否被页面覆盖，发生时恢复。
   *
   * 典型场景：整页水合（hydration）的前端框架会删掉它不认识的 <html> 子节点；
   * document.open() / document.write() 会替换整个 <html>；有的站点会整体重写 <html> 的 class。
   * 限速：10 秒内最多恢复 20 次，超过就不再恢复，避免与页面脚本互相拉扯拖垮页面。
   */
  function watchHost() {
    if (hostObserver) hostObserver.disconnect();
    hostObserver = new MutationObserver(() => {
      const root = document.documentElement;
      if (!ui || !root) return;
      const detached = ui.host.parentNode !== root;
      const classLost = !root.classList.contains(ACTIVE_CLASS);
      if (!detached && !classLost) return;

      const now = Date.now();
      reattachTimes = reattachTimes.filter((t) => now - t < 10000);
      if (reattachTimes.length >= 20) return;
      reattachTimes.push(now);

      mountHost();
      /* <html> 可能已被替换成新元素，需要重新观察 */
      hostObserver.observe(root, { childList: true, attributes: true, attributeFilter: ["class"] });
    });
    hostObserver.observe(document, { childList: true });
    if (document.documentElement) {
      hostObserver.observe(document.documentElement, { childList: true, attributes: true, attributeFilter: ["class"] });
    }
  }

  /** 移除工具栏并撤销对页面的全部改动。 */
  function teardown() {
    clearSlowTimer();
    mode = "none";
    chipEl = null;
    if (!ui) return;
    if (hostObserver) { hostObserver.disconnect(); hostObserver = null; }
    if (ui.resizeObserver) ui.resizeObserver.disconnect();
    ui.host.remove();
    ui = null;
    const root = document.documentElement;
    if (root) {
      root.classList.remove(ACTIVE_CLASS);
      root.style.removeProperty("--cao-overlay-height");
    }
  }

  /** 创建元素的小工具。 */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /**
   * 创建工具栏按钮。
   *
   * 只响应用户真实的点击（event.isTrusted）。被审阅的网站是不受信任的：旧版的按钮就在页面 DOM 里，
   * 目标站的脚本只要调用一下按钮的 click() 就能替审批人“批准”自己。现在按钮在封闭的 Shadow DOM 里，
   * 页面脚本拿不到它；这里再加一道检查，脚本合成的点击事件一律忽略。
   */
  function button(className, text, onClick, title) {
    const btn = el("button", className, text);
    btn.type = "button";
    if (title) btn.title = title;
    btn.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      onClick(event);
    });
    return btn;
  }

  /**
   * 按模式重绘工具栏。
   *
   * - normal：进度 + 审批按钮 + Skip / Stop + Caspio 状态 + Duplicates 信息；
   * - stale：页面不属于当前条目（后退/前进所致），只提供 “Go to current vendor” 与 Stop；
   * - busy：已点击，正在记录决定并等待下一页（info.text 为提示文字）；
   * - slow：下一页迟迟没有加载出来（info.next 为下一条的绑定信息），提供 Retry / Skip / Stop；
   * - error：决定没有被记录（info.text 为原因），提供 Try again；
   * - done：全部审阅完毕，标签页即将关闭；
   * - ended：本会话已结束或被新一轮会话取代（info.text 为说明），提供 Close。
   *
   * @param {string} nextMode
   * @param {{text?:string, next?:{index:number, recordId:string, url:string}}} [info]
   */
  function render(nextMode, info) {
    mode = nextMode;
    if (mode !== "busy") clearSlowTimer();
    const bar = ensureUi().bar;
    bar.textContent = "";
    chipEl = null;
    const details = info || {};

    if (mode === "normal") {
      /* currentIndex 是 0-based，显示时 +1 更符合用户直觉 */
      const progress = el("span", "cao-label", `Review ${state.index + 1} / ${state.total}:`);
      const buttons = el("div", "cao-buttons");
      /* 审批按钮列表由发起审批的 Caspio DataPage 决定（不同页面的可选审批值不同），随握手结果传入 */
      for (const option of state.options) {
        buttons.appendChild(button(option.className, option.text, () => decide(option.value)));
      }
      bar.appendChild(progress);
      bar.appendChild(buttons);
      bar.appendChild(button("cao-btn cao-btn-cancel", "Skip", () => skip(currentBinding(), "Skipping to next...")));
      bar.appendChild(stopButton());
      bar.appendChild(buildChip());

      /* 历史重复信息：警示横幅放在最后（借助 flex-wrap 独占第二行）；“No duplicates” 小标记紧跟进度文字 */
      const dupEl = buildDuplicatesElement(state.duplicates);
      if (dupEl) {
        if (dupEl.classList.contains("cao-dup-banner")) bar.appendChild(dupEl);
        else progress.after(dupEl);
      }
    } else if (mode === "stale") {
      bar.appendChild(el("span", "cao-label", `Review ${state.index + 1} / ${state.total}:`));
      bar.appendChild(el("span", "cao-notice", "This page is not the current vendor (you went back or forward)."));
      bar.appendChild(button("cao-btn cao-btn-approve-kam", "Go to current vendor", goToCurrent,
        "Open the page of the vendor that is waiting for your decision"));
      bar.appendChild(stopButton());
      bar.appendChild(buildChip());
    } else if (mode === "busy") {
      bar.appendChild(el("span", "cao-processing", details.text || "Loading next page..."));
    } else if (mode === "slow") {
      const next = details.next;
      bar.appendChild(el("span", "cao-label", `Review ${next.index + 1} / ${state.total}:`));
      bar.appendChild(el("span", "cao-notice", "The next page is taking a long time to load."));
      bar.appendChild(button("cao-btn cao-btn-approve-kam", "Retry", () => {
        render("busy", { text: "Loading next page..." });
        armSlowTimer(next);
        S.sendMessage({ action: "goToCurrent" });
      }, "Try to open the next vendor page again"));
      bar.appendChild(button("cao-btn cao-btn-cancel", "Skip",
        () => skip({ sessionId: state.sessionId, index: next.index, recordId: next.recordId }, "Skipping to next..."),
        "Skip the vendor whose page does not load"));
      bar.appendChild(stopButton());
      bar.appendChild(buildChip());
    } else if (mode === "error") {
      bar.appendChild(el("span", "cao-error", details.text || "This decision could not be recorded."));
      bar.appendChild(button("cao-btn cao-btn-approve-kam", "Try again", () => boot(null, "This review session has ended.")));
    } else if (mode === "done") {
      bar.appendChild(el("span", "cao-processing", "Review finished. Returning to Caspio..."));
    } else if (mode === "ended") {
      bar.appendChild(el("span", "cao-notice", details.text || "This review session has ended."));
      bar.appendChild(button("cao-btn cao-btn-cancel", "Close", teardown));
    }
    syncOffset();
  }

  /**
   * Stop 按钮：终止整个审阅会话（带上会话 ID，旧标签页上的 Stop 不会误停新一轮会话）。
   * 已提交的操作会继续在 Caspio 后台处理完成。
   */
  function stopButton() {
    return button("cao-btn cao-btn-cancel", "Stop", () => {
      S.sendMessage({ action: "stopSession", sessionId: state.sessionId });
      teardown();
    });
  }

  /* ====== 审批 / 跳过 / 导航 ====== */

  /** 当前条目的绑定信息：后台用它核对这个决定确实是针对当前条目做出的。 */
  function currentBinding() {
    return { sessionId: state.sessionId, index: state.index, recordId: state.recordId };
  }

  /**
   * 处理用户的审批选择。
   * @param {string} choice - 审批值
   */
  async function decide(choice) {
    if (mode !== "normal") return; /* 防止重复点击 */
    render("busy", { text: "Loading next page..." });
    handleAdvanceAnswer(await S.sendMessage({ action: "approvalSelected", choice, ...currentBinding() }));
  }

  /**
   * 跳过一条（不提交审批）。
   * @param {{sessionId:string, index:number, recordId:string}} binding - 被跳过条目的绑定信息
   * @param {string} text - 等待期间显示的文字
   */
  async function skip(binding, text) {
    if (mode === "busy") return;
    render("busy", { text });
    handleAdvanceAnswer(await S.sendMessage({ action: "approvalSkipped", ...binding }));
  }

  /**
   * 处理后台对“审批 / 跳过”的应答。
   *
   * - ok：决定已落盘。后台随即导航本标签页；若 10 秒后还停在这里，改为显示 Retry / Skip；
   * - stale：后台拒绝了这个决定（工具栏已过期、不是审阅标签页、页面不属于当前条目）。
   *   重新握手显示真实状态；若本标签页已不是审阅标签页，显示后台给出的原因；
   * - 其他或无应答：决定没有被记录，如实告知并允许重试。
   *
   * @param {Object|null} answer
   */
  function handleAdvanceAnswer(answer) {
    if (!answer) {
      render("error", { text: "The extension did not respond, so this decision was not recorded." });
      return;
    }
    if (answer.status === "ok") {
      if (answer.done) render("done");
      else armSlowTimer(answer.next);
      return;
    }
    if (answer.status === "stale") {
      boot(null, answer.reason || "This review session has ended.");
      return;
    }
    render("error", { text: "This decision could not be recorded: " + (answer.error || "unknown error") });
  }

  /** 让后台把本标签页导航回当前条目的页面。 */
  async function goToCurrent() {
    render("busy", { text: "Opening the current vendor..." });
    const answer = await S.sendMessage({ action: "goToCurrent" });
    if (!answer || answer.status !== "ok") boot(null, "This review session has ended.");
  }

  /**
   * 启动“下一页加载过慢”的定时器。
   * 下一页开始加载后本文档会被卸载，定时器自然作废；只有导航迟迟没有发生
   * （目标站长时间不响应、链接触发了下载等）时才会触发。
   *
   * @param {{index:number, recordId:string, url:string}} next - 下一条的绑定信息
   */
  function armSlowTimer(next) {
    clearSlowTimer();
    if (!next) return;
    slowTimer = setTimeout(() => {
      slowTimer = null;
      if (mode === "busy") render("slow", { next });
    }, SLOW_NAVIGATION_MS);
  }

  function clearSlowTimer() {
    if (slowTimer) clearTimeout(slowTimer);
    slowTimer = null;
  }

  /**
   * 预取下一个目标页面的文档。
   *
   * 通过 <link rel="prefetch"> 提示浏览器在空闲时预先下载下一个页面的 HTML。它只是“建议”，
   * 不阻塞当前页面，也可能被目标站的 CSP 拦下（无害）。referrerPolicy 设为 no-referrer：
   * 否则下一家网站会在请求头里看到当前这家网站的地址。
   */
  function prefetchNextPage() {
    const url = state && state.nextUrl;
    if (!url || url === prefetchedUrl) return;
    prefetchedUrl = url;
    const add = () => {
      const link = document.createElement("link");
      link.rel = "prefetch";
      link.as = "document";
      link.referrerPolicy = "no-referrer";
      link.href = url;
      (document.head || document.documentElement).appendChild(link);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add, { once: true });
    else add();
  }

  /* ====== Duplicates 信息 ====== */

  /**
   * 根据 Duplicates 列的值构建展示元素。
   *
   * 三种情况：
   * - undefined：发起审批的 DataPage 没有该列 → 不展示任何内容；
   * - 空串：该列存在但为 NULL → 在工具栏行内显示低调的 “No duplicates” 标记，
   *   让审批人知道已检查过、无历史重复；
   * - 非空：在工具栏下方单独一行显示醒目的琥珀色警示横幅，其中重复类型
   *   （如 PHONE_DUP）、approved / declined 次数分别以徽标高亮，便于一眼判断历史结论。
   *
   * 全部用 textContent 构建，不使用 innerHTML，避免单元格内容被当作 HTML 注入。
   *
   * @param {string|undefined} duplicates
   * @returns {HTMLElement|null} 无需展示时返回 null
   */
  function buildDuplicatesElement(duplicates) {
    if (typeof duplicates !== "string") return null;

    if (!duplicates.trim()) {
      const none = el("span", "cao-dup-none", "No duplicates");
      none.title = "Duplicates: what happened before — empty";
      return none;
    }

    const banner = el("div", "cao-dup-banner");
    banner.setAttribute("role", "alert");
    banner.appendChild(el("span", "cao-dup-title", "⚠ Duplicates — what happened before:"));

    /* 同一申请可能命中多种重复类型（PHONE_DUP / COMPANY_DUP / STORE_DUP / WECHAT_DUP / BL_DUP …），
     * Caspio 单元格中每种一行（建队列时以 \n 分隔保存），这里每行单独显示，避免挤成一长串。 */
    const text = el("span", "cao-dup-text");
    /* 按“重复类型 / N approved / N declined”切分，命中的片段包成徽标，其余保持纯文本。
     * split 搭配捕获组会把分隔符保留在结果数组中（奇数下标即命中片段）。 */
    const pattern = /(\b[A-Z][A-Z0-9]*_DUP\b|\b\d+\s+approved\b|\b\d+\s+declined\b)/i;
    duplicates.split("\n").filter((line) => line.trim()).forEach((line) => {
      const lineEl = el("span", "cao-dup-line");
      line.split(pattern).forEach((part, i) => {
        if (!part) return;
        if (i % 2 === 0) {
          lineEl.appendChild(document.createTextNode(part));
          return;
        }
        let className = "cao-dup-badge cao-dup-type";
        if (/approved/i.test(part)) className = "cao-dup-badge cao-dup-approved";
        else if (/declined/i.test(part)) className = "cao-dup-badge cao-dup-declined";
        lineEl.appendChild(el("span", className, part));
      });
      text.appendChild(lineEl);
    });
    banner.appendChild(text);
    return banner;
  }

  /* ====== Caspio 待提交状态标记 ====== */

  /**
   * 构建“Caspio 待提交状态”标记。
   *
   * 用户在外部页面审阅时看不到 Caspio 标签页，这个标记让用户知道后台提交的情况：
   * - “Caspio: all saved”（低调）/ “Caspio: N pending”（琥珀色）；
   * - 本轮会话有保存失败的条目时附加 “· M failed”（红色）；
   * - Caspio 页面的提交队列已暂停（需要过安全检查、连接问题等）时显示 “· paused”（红色）；
   * - Caspio 标签页被关闭时显示 “Caspio tab closed · N pending”（红色）。
   *
   * 数据来源：待提交数直接数 storage 中的 caspioOp:* 键（只取键名，不读值）；
   * 失败数与暂停状态取自 Caspio 页面写入的队列状态摘要。旧版每次变化都把整个 storage 读出来统计。
   *
   * @returns {HTMLElement}
   */
  function buildChip() {
    chipEl = el("span", "cao-pending");
    updateChip();
    return chipEl;
  }

  /** 按当前数据刷新状态标记的文字与配色。 */
  function updateChip() {
    if (!chipEl || !state) return;
    const pending = opKeys.size;
    const forThisSession = queueState && queueState.sessionId === state.sessionId;
    const failed = forThisSession ? queueState.failed || 0 : 0;
    const paused = pending > 0 && !!queueState && queueState.state === "paused";
    const closed = caspioTabClosed && pending > 0;

    let text;
    let title;
    if (closed) {
      text = `Caspio tab closed · ${pending} pending`;
      title = "The Caspio tab was closed, so these decisions cannot be saved yet. Open the Caspio page again and they will be saved automatically.";
    } else if (paused) {
      text = `Caspio: ${pending} pending · paused`;
      title = queueState.reason === "waf"
        ? "Caspio asked for a security check, so saving is paused. Open the Caspio tab and reload the page; your decisions are kept."
        : "Saving to Caspio is paused and is retried automatically. Your decisions are kept. Open the Caspio tab for details.";
    } else {
      text = pending > 0 ? `Caspio: ${pending} pending` : "Caspio: all saved";
      title = "Approval decisions not yet saved to Caspio. Keep the Caspio tab open.";
    }
    if (failed > 0) text += ` · ${failed} failed`;

    chipEl.textContent = text;
    chipEl.title = title;
    chipEl.classList.toggle("cao-pending-busy", pending > 0);
    chipEl.classList.toggle("cao-pending-failed", failed > 0 || paused || closed);
  }

  /**
   * 读取状态标记所需的数据：全部操作键的键名、队列状态摘要。
   * 读取期间到达的操作键变化先记在 opKeyDeltas 里，快照返回后叠加上去，避免计数偏差。
   */
  async function loadChipData() {
    if (!state) return;
    opKeyDeltas = new Map();
    const keys = await S.storageKeys();
    const next = new Set(keys.filter((k) => k.startsWith(K.OP_PREFIX)));
    for (const [key, exists] of opKeyDeltas) {
      if (exists) next.add(key);
      else next.delete(key);
    }
    opKeyDeltas = null;
    opKeys = next;

    const stateKey = K.QUEUE_STATE_PREFIX + state.dataPageId;
    queueState = (await S.storageGet(stateKey))[stateKey] || null;
    updateChip();
  }

  /* ====== 事件监听 ====== */

  /**
   * 注册 storage 与历史条目的监听（只在本标签页确认为审阅标签页之后注册，且只注册一次）。
   */
  function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !state || !S.isExtensionContextValid()) return;
        let chipDirty = false;

        for (const key of Object.keys(changes)) {
          if (key.startsWith(K.OP_PREFIX)) {
            const exists = changes[key].newValue !== undefined;
            if (opKeyDeltas) opKeyDeltas.set(key, exists);
            if (exists) opKeys.add(key);
            else opKeys.delete(key);
            chipDirty = true;
          } else if (key === K.QUEUE_STATE_PREFIX + state.dataPageId) {
            queueState = changes[key].newValue || null;
            chipDirty = true;
          }
        }

        if (changes[K.SESSION]) {
          const session = changes[K.SESSION].newValue;
          /* busy / done 是自己刚做完决定后的正常变化，不处理 */
          const settled = mode === "normal" || mode === "stale" || mode === "slow" || mode === "error";
          if (!session || session.sessionId !== state.sessionId) {
            /* 会话结束，或用户在 Caspio 开始了新一轮：这个工具栏已经作废 */
            if (settled) {
              render("ended", {
                text: session ? "A newer review session has replaced this one." : "This review session has ended."
              });
            }
          } else {
            if (!!session.caspioTabClosed !== caspioTabClosed) {
              caspioTabClosed = !!session.caspioTabClosed;
              chipDirty = true;
            }
            /* 当前条目在别处被推进了（例如在兜底页上做了决定后又回到这个页面）：重新握手 */
            if ((mode === "normal" || mode === "stale") && session.currentIndex !== state.index) boot();
          }
        }

        if (chipDirty) updateChip();
      });
    } catch (e) {
      /* 扩展上下文已失效，忽略 */
    }

    /* 单页应用在页面内切换（pushState / 锚点）会产生新的历史条目但不重新加载文档。
     * 把新条目上报给后台登记，日后跨文档后退到它时才能认出它属于哪一条。 */
    try {
      if (window.navigation && typeof window.navigation.addEventListener === "function") {
        window.navigation.addEventListener("currententrychange", () => {
          const key = currentEntryKey();
          if (!key || key === lastEntryKey || !state) return;
          lastEntryKey = key;
          S.sendMessage({ action: "bindNavEntry", entryKey: key });
        });
      }
    } catch (e) {
      /* 不支持 Navigation API，忽略 */
    }
  }

  /* 页面从“往返缓存”（bfcache）恢复时不会重新执行内容脚本，文档里还留着离开时的工具栏
   * （通常停在 “Loading next page...”）。这种恢复一定是后退/前进造成的，按后退/前进重新握手。 */
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) boot("back_forward", "This review session has ended.");
  });

  boot();
})(globalThis.CaspioShared);
