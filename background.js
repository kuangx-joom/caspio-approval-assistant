/**
 * Background Service Worker
 *
 * 负责协调整个批量审批流程的跨标签页通信和会话管理。
 *
 * 工作流程（用户无需回到 Caspio 页面）：
 * 1. 用户在 Caspio 点击外部链接 → Caspio 内容脚本请求本脚本建立审阅会话（startSession）
 * 2. 目标页内容脚本向本脚本“握手”（isTargetTab），本脚本确认它是审阅标签页并返回当前条目的信息
 * 3. 用户在目标页做出审批选择 → 本脚本核对这个决定确实属于当前条目，写入一条待执行操作和一条日志
 * 4. 把目标标签页导航到下一个外部链接
 * 5. 重复 2~4 直到全部完成；会话结束且全部提交处理完后由 Caspio 页面触发导出审核日志 CSV
 *
 * Storage 数据结构（键名定义见 shared/common.js 的 KEYS）：
 * - caspioSession: 当前会话的游标
 *     { sessionId, sessionStartedAt, dataPageId, config, caspioTabId, targetTabId,
 *       currentIndex, total, firstNavIndex, tabs, caspioTabClosed, lastDecisionAt }
 *     tabs: { [tabId]: { pending, page } } 记录审阅标签页当前显示的页面属于第几条（见“页面归属”一节）
 * - caspioSessionItems: { sessionId, items: [{targetUrl, recordId, duplicates?, company?}] }
 * - caspioOp:<序号>: { recordId, choice, createdAt, sessionId, logKey, dataPageId, caspioTabId }
 *     单条待执行审批操作。dataPageId / caspioTabId 标明它归哪个 Caspio 页面提交。
 * - caspioLog:<序号>: 审核日志条目（每个决定一条，含提交结果），导出 CSV 用
 * - caspioSessionEnd:<sessionId>: { endedAt, exported } 会话结束标记
 * - caspioLastSessionId: 最近一轮审阅会话 ID
 * chrome.storage.session（仅内存，浏览器重启即清空）：
 * - nav:<历史条目 key>: { s: sessionId, i: 条目序号 } 浏览历史条目与审阅条目的对应关系
 *
 * ====== v2.0.0 的主要变化 ======
 *
 * 1. 决定必须绑定到具体条目。
 *    旧版目标页发来的消息只带审批值，本脚本直接把它套到 items[currentIndex] 上，也不核对消息来自哪个
 *    标签页。于是有两种情况会批错记录：(a) 上一轮的目标页还开着，用户开始了新一轮后又回旧标签页点按钮；
 *    (b) 用户按浏览器“后退”回到上一家的页面，工具栏显示的却是下一条。
 *    现在消息必须带上 sessionId / 条目序号 / recordId，并且发消息的标签页当前显示的页面必须属于该条目，
 *    任何一项对不上都拒绝写入。
 *
 * 2. 会话数据拆成“游标 + 任务项”，热路径只读写几百字节（见 shared/common.js）。
 *
 * 3. 导航不再等待 Caspio 标签页。
 *    旧版在导航目标页之前先 await tabs.sendMessage 通知 Caspio 页面，目标页何时开始加载取决于
 *    一个后台标签页何时应答。Caspio 页面本来就通过 storage.onChanged 感知新操作，这条消息已删除。
 *
 * 4. 会话生命周期：审阅标签页被关闭即结束会话；Caspio 标签页被关闭会标记到游标里供工具栏提示；
 *    浏览器重启或扩展更新后清理残留会话。旧版这些情况下会话会一直挂着。
 *
 * 5. 目标页打不开时（域名失效、连接被拒等）Chrome 显示的错误页不会注入内容脚本，旧版用户会卡住。
 *    现在监听导航失败并转到扩展自带的兜底页，在兜底页上照常审批或跳过。
 */

importScripts("shared/common.js");

const S = self.CaspioShared;
const K = S.KEYS;

/**
 * 每份导出 CSV 的最大字节数。base64 后约 1.6 MB，低于 Chrome 约 2 MB 的 URL 长度上限。
 * 超过时自动拆成多个文件（见 S.splitCsvParts）。
 */
const MAX_CSV_PART_BYTES = 1200000;

/**
 * 给目标页顶部留出工具栏高度的样式。
 * 工具栏本身放在 Shadow DOM 里（样式与页面互不影响），只有这条“把页面内容往下推”的规则必须作用在
 * 页面文档上。通过 chrome.scripting.insertCSS 注入：不受目标站 CSP 限制，页面脚本也删不掉它。
 * 高度由内容脚本写入 CSS 变量 --cao-overlay-height；类名由内容脚本加在 <html> 上。
 */
const OFFSET_CSS = "html.caspio-approval-active body { padding-top: var(--cao-overlay-height, 56px) !important; }";

/** 序号生成器：操作键与其日志键共用同一个序号，便于对照排查。 */
const newSequence = S.createSequencer();

/**
 * 当前会话任务项的内存缓存 { sessionId, items }。
 * 审阅期间 Service Worker 通常一直存活，命中缓存后每个决定都不必再从 storage 读出数百条任务项；
 * Service Worker 被回收重启后首次使用时重新读取。
 */
let itemsCache = null;

/**
 * 会话状态的串行化锁。
 *
 * 多个消息处理函数（建会话、握手、审批、跳过、注册 Caspio 标签页、导出）以及标签页事件都会对
 * 会话游标做“读 → 改 → 写”，它们之间有 await，可能交错执行导致后写覆盖先写
 * （例如 currentIndex 回退、targetTabId 丢失、同一份日志被导出两次）。所有这类读改写都经此锁排队执行。
 *
 * @param {Function} fn - 需在锁内执行的异步函数
 * @returns {Promise<*>} fn 的返回值；fn 抛错时向调用方抛出，但不会阻塞后续排队任务
 */
let queueLock = Promise.resolve();
function withQueueLock(fn) {
  const run = queueLock.then(fn, fn);
  queueLock = run.catch(() => {});
  return run;
}

/* ====== 会话读写 ====== */

/**
 * 读取当前会话游标。
 * @returns {Promise<Object|null>}
 */
async function readSession() {
  const stored = await chrome.storage.local.get(K.SESSION);
  return stored[K.SESSION] || null;
}

/**
 * 读取指定会话的任务项（优先用内存缓存）。
 * @param {string} sessionId
 * @returns {Promise<Array|null>} 任务项数组；storage 中的任务项不属于该会话时返回 null
 */
async function readItems(sessionId) {
  if (itemsCache && itemsCache.sessionId === sessionId) return itemsCache.items;
  const stored = await chrome.storage.local.get(K.SESSION_ITEMS);
  const value = stored[K.SESSION_ITEMS];
  if (value && value.sessionId === sessionId && Array.isArray(value.items)) {
    itemsCache = value;
    return value.items;
  }
  return null;
}

/**
 * 取会话的审批选项列表（会话没带 config 时回退到缺省的三选项）。
 * @param {Object} session
 * @returns {Array<{text:string, value:string, className:string}>}
 */
function sessionOptions(session) {
  return session && session.config && Array.isArray(session.config.options) && session.config.options.length
    ? session.config.options
    : S.DEFAULT_OPTIONS;
}

/**
 * 取（必要时创建）某个标签页在会话游标里的状态 { pending, page }。
 * - pending：扩展刚把该标签页导航到第几条的链接、而新页面还没来握手（null 表示没有待确认的导航）；
 * - page：该标签页当前显示的页面属于第几条（null 表示未知）。
 *
 * @param {Object} session
 * @param {number} tabId
 * @returns {{pending: number|null, page: number|null}}
 */
function tabStateOf(session, tabId) {
  if (!session.tabs) session.tabs = {};
  const key = String(tabId);
  if (!session.tabs[key]) session.tabs[key] = { pending: null, page: null };
  return session.tabs[key];
}

/**
 * 若会话还没有审阅标签页，而 tab 是从 Caspio 标签页打开的，就把它登记为审阅标签页。
 *
 * 用户在 Caspio 点击外部链接时浏览器自己打开了新标签页（不是扩展打开的），扩展事先不知道它的 ID，
 * 只能靠 openerTabId 认领。认领一次之后 targetTabId 固定下来，其他从 Caspio 打开的标签页不再被认领。
 *
 * @param {Object} session - 会话游标（会被就地修改）
 * @param {chrome.tabs.Tab|null} tab
 * @returns {boolean} 是否刚刚完成了登记（调用方据此决定是否需要保存游标）
 */
function adoptTargetTab(session, tab) {
  if (!tab || session.targetTabId != null) return false;
  if (tab.id === session.caspioTabId || tab.openerTabId !== session.caspioTabId) return false;
  session.targetTabId = tab.id;
  tabStateOf(session, tab.id).pending = session.firstNavIndex;
  session.firstNavIndex = null;
  return true;
}

/**
 * 结束会话：写入结束标记（Caspio 页面据此在提交处理完后自动导出日志），删除游标与任务项。须在锁内调用。
 *
 * 待执行的审批操作键（caspioOp:*）不在此清理，它们是用户已经做出的有效决定，
 * 由 Caspio 内容脚本逐条提交完后自行删除。
 *
 * @param {Object} session
 */
async function endSessionLocked(session) {
  if (session && session.sessionId) {
    await chrome.storage.local.set({ [K.SESSION_END_PREFIX + session.sessionId]: { endedAt: Date.now(), exported: false } });
  }
  await chrome.storage.local.remove([K.SESSION, K.SESSION_ITEMS]);
  itemsCache = null;
}

/**
 * 禁止 Chrome 自动丢弃（discard）Caspio 标签页。
 *
 * 审阅期间 Caspio 标签页长时间处于后台，开启“内存节省”时 Chrome 可能把它卸载，
 * 页面上的提交流程随之中断，待提交数停住不动，直到用户切回该标签页触发重新加载。
 *
 * @param {number} tabId - Caspio 标签页 ID
 */
function keepTabAlive(tabId) {
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => { /* 标签页可能已关闭，忽略 */ });
}

/* ====== 消息分发 ====== */

/**
 * 消息处理函数表：action → (message, sender) => 应答（可为 Promise）。
 *
 * 旧版是一长串 if，各分支的应答方式不一致，而且对所有消息（包括不认识的、不需要应答的）都 return true，
 * 让消息通道一直开着。现在统一由下面的监听器处理：认识的 action 一律异步应答，处理函数抛错时
 * 应答 { status: "error" }；不认识的 action 直接返回 false。
 */
const HANDLERS = {
  startSession: handleStartSession,
  isTargetTab: handleIsTargetTab,
  bindNavEntry: handleBindNavEntry,
  approvalSelected: handleApprovalSelected,
  approvalSkipped: handleApprovalSkipped,
  goToCurrent: handleGoToCurrent,
  stopSession: handleStopSession,
  registerCaspioTab: handleRegisterCaspioTab,

  /**
   * 导出审核日志 CSV。sessionId：导出该会话的日志；auto=true 表示由 Caspio 页面在会话处理完后自动触发，
   * 该会话已导出过则跳过（防止重复下载）。
   */
  exportReviewLog: (message) => exportReviewLog({ sessionId: message.sessionId, auto: !!message.auto }),

  /** Caspio 操作最终失败的通知（结果已写入审核日志，这里仅记录到 Service Worker 控制台）。 */
  caspioOperationFailed: (message) => {
    console.warn(`[Caspio Assistant] Caspio 操作失败: RecordID=${message.recordId}, 原因: ${message.reason || "-"}`);
    return { ok: true };
  },

  /**
   * 代替内容脚本计时。
   *
   * Caspio 标签页在审阅期间一直处于后台，Chrome 会把后台页面的定时器限制为每秒最多一次；
   * 页面隐藏超过 5 分钟后，“定时器回调里再设定时器”的链式定时器甚至被压到每分钟一次。
   * 内容脚本里“每 500 毫秒检查一次”“2 秒后再探测”这类反复的等待因此可能被拖到一分钟以上。
   * Service Worker 的定时器不受此限制，所以由这里计时、到点应答。
   * 单次最长 25 秒（更长的等待由内容脚本分段请求），避免一个消息长时间占着 Service Worker。
   */
  sleep: (message) => new Promise((resolve) => {
    const ms = Math.min(Math.max(0, Number(message.ms) || 0), 25000);
    setTimeout(() => resolve({ ok: true }), ms);
  })
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && HANDLERS[message.action];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(
      (result) => sendResponse(result === undefined ? { ok: true } : result),
      (error) => {
        console.error(`[Caspio Assistant] 处理消息 ${message.action} 时出错:`, error);
        sendResponse({ status: "error", ok: false, error: String((error && error.message) || error) });
      }
    );
  return true;
});

/* ====== 建立会话 ====== */

/**
 * 清洗内容脚本传来的任务项，只保留合法的条目与已知字段。
 * @param {*} raw
 * @returns {Array<{targetUrl:string, recordId:string, duplicates?:string, company?:string}>}
 */
function sanitizeItems(raw) {
  if (!Array.isArray(raw)) return [];
  const items = [];
  for (const it of raw) {
    if (!it || !it.recordId || !S.externalHttpUrl(it.targetUrl)) continue;
    const item = { targetUrl: String(it.targetUrl), recordId: String(it.recordId) };
    /* duplicates 为空串表示“该列存在但无重复”，undefined 表示“页面没有该列”，两者要区分保留 */
    if (typeof it.duplicates === "string") item.duplicates = it.duplicates;
    if (typeof it.company === "string" && it.company) item.company = it.company;
    items.push(item);
  }
  return items;
}

/**
 * 建立新的审阅会话（用户在 Caspio 页面点击外部链接时发送）。
 * 若上一轮会话未正常结束（用户中途直接开始新一轮），先为其写入结束标记，使其日志能被导出。
 *
 * @param {{items:Array, currentIndex:number, config:Object, dataPageId:string}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<{status:"started", sessionId:string}|{status:"error", error:string}>}
 */
async function handleStartSession(message, sender) {
  if (!sender.tab) return { status: "error", error: "Not sent from a tab" };
  const items = sanitizeItems(message.items);
  if (!items.length) return { status: "error", error: "No reviewable rows were found on the Caspio page" };

  return withQueueLock(async () => {
    const old = await readSession();
    const now = Date.now();
    const writes = {};
    if (old && old.sessionId) {
      writes[K.SESSION_END_PREFIX + old.sessionId] = { endedAt: now, exported: false };
    }

    const sessionId = "S" + newSequence();
    const startIndex = Math.min(Math.max(0, Number(message.currentIndex) || 0), items.length - 1);
    writes[K.SESSION] = {
      sessionId,
      sessionStartedAt: now,
      dataPageId: String(message.dataPageId || ""),
      config: message.config || null,
      caspioTabId: sender.tab.id,
      targetTabId: null,
      currentIndex: startIndex,
      total: items.length,
      /* 用户点击链接打开的那个新标签页的首个页面属于第几条；该标签页来握手时转入 tabs[tabId].pending */
      firstNavIndex: startIndex,
      tabs: {},
      caspioTabClosed: false,
      lastDecisionAt: 0
    };
    writes[K.SESSION_ITEMS] = { sessionId, items };
    writes[K.LAST_SESSION_ID] = sessionId;
    await chrome.storage.local.set(writes);
    itemsCache = { sessionId, items };

    /* 上一轮的“历史条目 → 条目序号”对应关系对新会话没有意义 */
    await chrome.storage.session.clear().catch(() => {});
    keepTabAlive(sender.tab.id);
    return { status: "started", sessionId };
  });
}

/* ====== 握手：确认审阅标签页，并判断当前页面属于第几条 ====== */

/**
 * 判断发来握手的文档属于第几条（“页面归属”）。须在锁内调用，会就地修改 tabState。
 *
 * 为什么需要：工具栏永远显示“当前条目”，但标签页里显示的页面不一定是当前条目的页面——
 * 用户按“后退”就会回到上一家的页面。只凭“这是一次后退导航”来判断不够准：用户在同一家店里
 * 点进子页面再后退，仍然是当前条目，不应该被拦。所以这里跟踪每个浏览历史条目属于第几条：
 *
 * - 内容脚本上报当前历史条目的 key（Navigation API 的 navigation.currentEntry.key，
 *   同一个历史条目无论后退/前进/刷新多少次都不变）；
 * - 这个 key 以前登记过 → 这是重访，直接得到它属于第几条；
 * - 没登记过、且是后退/前进导航 → 归属未知；
 * - 没登记过、是普通导航：
 *     · 扩展刚把这个标签页导航到第 N 条（tabState.pending）→ 属于第 N 条；
 *     · 否则是用户在站内点了链接 → 继承该标签页上一个页面的归属；
 * - 归属仍未知但地址恰好就是当前条目的链接 → 视为当前条目（例如从兜底页后退到原地址）。
 *
 * 浏览器不支持 Navigation API 时 key 为空：普通导航仍按上面的规则判断，后退/前进一律视为未知
 * （保守处理：宁可让用户多点一次 “Go to current vendor”，也不冒批错记录的风险）。
 *
 * @param {Object} session
 * @param {{pending:number|null, page:number|null}} tabState
 * @param {{navType?:string, entryKey?:string}} message
 * @param {string} docUrl - 发来握手的文档地址
 * @param {Array} items
 * @returns {Promise<number|null>} 条目序号；未知返回 null
 */
async function resolvePageIndex(session, tabState, message, docUrl, items) {
  const navKey = typeof message.entryKey === "string" && message.entryKey ? "nav:" + message.entryKey : null;
  let bound = null;
  if (navKey) {
    const stored = await chrome.storage.session.get(navKey);
    if (stored[navKey] && stored[navKey].s === session.sessionId) bound = stored[navKey];
  }

  let pageIndex;
  if (bound) {
    pageIndex = bound.i;
  } else if (message.navType === "back_forward") {
    pageIndex = null;
  } else if (tabState.pending != null) {
    pageIndex = tabState.pending;
  } else {
    pageIndex = tabState.page;
  }

  /* 后退/前进会取消正在进行的导航；普通导航的首个文档已经把 pending 用掉。两种情况都应清除 */
  tabState.pending = null;

  const current = items[session.currentIndex];
  if (pageIndex == null && current && S.sameDocumentUrl(docUrl, current.targetUrl)) {
    pageIndex = session.currentIndex;
  }

  if (navKey && !bound && pageIndex != null) {
    await chrome.storage.session.set({ [navKey]: { s: session.sessionId, i: pageIndex } });
  }
  tabState.page = pageIndex;
  return pageIndex;
}

/**
 * 处理目标页内容脚本（或兜底页）的握手。
 *
 * 只有审阅标签页会得到 isTarget: true 以及渲染工具栏所需的最小信息；其余标签页一律 isTarget: false，
 * 用户正常浏览其他网站不受任何影响。旧版把含全部任务项的整个队列对象返回给内容脚本，现在只返回当前条目。
 *
 * @param {{navType?:string, entryKey?:string, first?:boolean}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<Object>} { isTarget:false } 或工具栏状态（见 buildOverlayState）
 */
async function handleIsTargetTab(message, sender) {
  const tab = sender.tab;
  if (!tab) return { isTarget: false };

  const state = await withQueueLock(async () => {
    const session = await readSession();
    if (!session || session.currentIndex >= session.total) return null;

    const before = JSON.stringify(session);
    adoptTargetTab(session, tab);
    if (tab.id !== session.targetTabId) return null;

    const items = await readItems(session.sessionId);
    if (!items) return null;

    const pageIndex = await resolvePageIndex(session, tabStateOf(session, tab.id), message, sender.url || tab.url || "", items);
    if (JSON.stringify(session) !== before) await chrome.storage.local.set({ [K.SESSION]: session });
    return buildOverlayState(session, items, pageIndex);
  });

  if (!state) return { isTarget: false };

  /* 每个文档只需注入一次留白样式；扩展自己的兜底页不能（也不需要）被注入，失败忽略 */
  if (message.first && /^https?:/i.test(sender.url || "")) {
    chrome.scripting.insertCSS({ target: { tabId: tab.id }, css: OFFSET_CSS }).catch(() => {});
  }
  return state;
}

/**
 * 组装返回给工具栏的状态。
 *
 * @param {Object} session
 * @param {Array} items
 * @param {number|null} pageIndex - 当前页面属于第几条
 * @returns {Object} { isTarget, sessionId, index, total, recordId, targetUrl, duplicates?, options,
 *                     nextUrl, pageMatches, caspioTabClosed, dataPageId }
 */
function buildOverlayState(session, items, pageIndex) {
  const index = session.currentIndex;
  const item = items[index] || {};
  const next = items[index + 1];
  return {
    isTarget: true,
    sessionId: session.sessionId,
    index,
    total: session.total,
    recordId: item.recordId,
    targetUrl: item.targetUrl,
    /* undefined（页面没有 Duplicates 列）在消息序列化时会被丢掉，接收方读到的仍是 undefined */
    duplicates: item.duplicates,
    options: sessionOptions(session),
    nextUrl: next ? next.targetUrl : null,
    pageMatches: pageIndex === index,
    caspioTabClosed: !!session.caspioTabClosed,
    dataPageId: session.dataPageId || ""
  };
}

/**
 * 登记一个由页面内跳转（pushState / 锚点）产生的历史条目。
 *
 * 单页应用切换“页面”时不会重新加载文档，内容脚本也不会重新握手；但它产生了新的历史条目。
 * 若不登记，用户日后跨文档后退到这个条目时会被判为“归属未知”。内容脚本在历史条目变化时
 * 发来本消息，这里把新条目登记为与该标签页当前页面相同的归属。
 *
 * @param {{entryKey:string}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<{ok:boolean}>}
 */
async function handleBindNavEntry(message, sender) {
  if (!sender.tab || typeof message.entryKey !== "string" || !message.entryKey) return { ok: false };
  const session = await readSession();
  if (!session || sender.tab.id !== session.targetTabId) return { ok: false };
  const page = tabStateOf(session, sender.tab.id).page;
  if (page == null) return { ok: false };
  const navKey = "nav:" + message.entryKey;
  const stored = await chrome.storage.session.get(navKey);
  if (!stored[navKey] || stored[navKey].s !== session.sessionId) {
    await chrome.storage.session.set({ [navKey]: { s: session.sessionId, i: page } });
  }
  return { ok: true };
}

/* ====== 审批 / 跳过 ====== */

/**
 * 核对一条“决定”消息是否属于当前条目。
 *
 * @param {Object|null} session
 * @param {{sessionId:string, index:number}} message
 * @param {chrome.runtime.MessageSender} sender
 * @param {boolean} requirePageMatch - 是否要求标签页当前显示的页面属于当前条目。
 *   审批必须要求；跳过不要求（跳过不写入任何审批值，而“下一页迟迟打不开”时用户正是在上一条的页面上点跳过）。
 * @returns {string|null} 不通过时返回英文原因（显示给用户）；通过返回 null
 */
function bindingProblem(session, message, sender, requirePageMatch) {
  if (!session) return "The review session has ended";
  if (message.sessionId !== session.sessionId) return "A newer review session has replaced this one";
  if (!sender.tab || sender.tab.id !== session.targetTabId) return "This is not the active review tab";
  if (message.index !== session.currentIndex) return "This vendor has already been decided";
  if (requirePageMatch && tabStateOf(session, sender.tab.id).page !== session.currentIndex) {
    return "This page does not belong to the current vendor";
  }
  return null;
}

/**
 * 为当前任务项创建一条审核日志条目（尚未写入 storage，由调用方与其他写入合并为一次 set）。
 *
 * @param {Object} session - 会话游标（position 取推进之前的 currentIndex）
 * @param {Object} item - 当前任务项 {targetUrl, recordId, duplicates?, company?}
 * @param {string} decision - 审批值；跳过时为空串
 * @param {string} status - "Pending"（待提交）或 "Skipped"
 * @returns {Object} 日志条目
 */
function buildLogEntry(session, item, decision, status) {
  return {
    sessionId: session.sessionId || "",
    sessionStartedAt: session.sessionStartedAt || null,
    dataPageId: session.dataPageId || "",
    position: session.currentIndex + 1,
    total: session.total,
    decidedAt: Date.now(),
    recordId: item.recordId,
    company: item.company || "",
    targetUrl: item.targetUrl || "",
    duplicates: item.duplicates || "",
    decision,
    status,
    method: "",
    attempts: 0,
    savedAt: null,
    savedValue: "",
    error: ""
  };
}

/**
 * 推进到下一条（审批与跳过共用）。须在锁内调用。
 *
 * 把调用方准备好的写入（操作键、日志条目）与游标的变化合并为一次 storage 写入，
 * 保证“决定已记录”和“游标已前进”同时成立；写入成功之后才返回导航计划。
 * 全部审阅完时在同一步里写入会话结束标记并删除游标——状态先落盘，关闭标签页等动作放在后面，
 * 这样即使后面的动作失败，会话也已经正确结束（旧版先关标签页，关闭抛错时结束标记就丢了）。
 *
 * @param {Object} session - 会话游标（会被就地修改）
 * @param {Array} items - 任务项
 * @param {Object} writes - 本次要一并写入的键值
 * @returns {Promise<{response:Object, plan:Object}>} response 应答给工具栏；plan 交给 runPlan 执行
 */
async function advanceSession(session, items, writes) {
  session.currentIndex += 1;
  session.lastDecisionAt = Date.now();

  if (session.currentIndex >= session.total) {
    writes[K.SESSION_END_PREFIX + session.sessionId] = { endedAt: Date.now(), exported: false };
    await chrome.storage.local.set(writes);
    await chrome.storage.local.remove([K.SESSION, K.SESSION_ITEMS]);
    itemsCache = null;
    return {
      response: { status: "ok", done: true },
      plan: { finish: { targetTabId: session.targetTabId, caspioTabId: session.caspioTabId } }
    };
  }

  const next = items[session.currentIndex];
  tabStateOf(session, session.targetTabId).pending = session.currentIndex;
  writes[K.SESSION] = session;
  await chrome.storage.local.set(writes);
  return {
    response: {
      status: "ok",
      done: false,
      /* 下一条的绑定信息：下一页迟迟打不开时，工具栏用它在当前页面上提供 “Skip” */
      next: { index: session.currentIndex, recordId: next.recordId, url: next.targetUrl }
    },
    plan: { navigate: { tabId: session.targetTabId, url: next.targetUrl } }
  };
}

/**
 * 执行推进之后的动作（导航到下一条，或收尾）。在应答工具栏之后异步执行，不阻塞应答。
 * 这里的任何失败都不影响已经落盘的决定。
 *
 * @param {Object} plan - advanceSession 返回的计划
 */
async function runPlan(plan) {
  try {
    if (plan.navigate) {
      await navigateTab(plan.navigate.tabId, plan.navigate.url);
      return;
    }
    if (plan.finish) {
      console.log("[Caspio Assistant] 所有任务已审阅完毕，关闭目标页面");
      if (plan.finish.targetTabId != null) {
        await chrome.tabs.remove(plan.finish.targetTabId).catch(() => { /* 可能已被用户关闭 */ });
      }
      if (plan.finish.caspioTabId != null) {
        await chrome.tabs.update(plan.finish.caspioTabId, { active: true }).catch(() => { /* 可能已关闭 */ });
      }
    }
  } catch (error) {
    console.error("[Caspio Assistant] 执行导航计划时出错:", error);
  }
}

/**
 * 把标签页导航到指定地址；Chrome 拒绝导航（地址非法等）时改为显示兜底页。
 * @param {number} tabId
 * @param {string} url
 */
async function navigateTab(tabId, url) {
  try {
    await chrome.tabs.update(tabId, { url });
  } catch (error) {
    console.error(`[Caspio Assistant] 无法导航到 ${url}:`, error);
    await showFallback(tabId, url, String((error && error.message) || error)).catch(() => {});
  }
}

/**
 * 处理用户在目标页做出的审批选择。
 *
 * 锁内完成：核对绑定 → 校验审批值 → 写入操作键 + 日志条目 + 游标。
 * 审批操作写成独立的键（而非追加到共享数组），新增只 set 自己的键、完成只 remove 自己的键，
 * 与 Caspio 页面的处理互不覆盖；操作与日志在同一次 set 中写入，保证两者同时存在。
 *
 * @param {{choice:string, sessionId:string, index:number, recordId:string}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<Object>} { status:"ok", done, next? } / { status:"stale", reason } / { status:"error", error }
 */
async function handleApprovalSelected(message, sender) {
  const outcome = await withQueueLock(async () => {
    const session = await readSession();
    const problem = bindingProblem(session, message, sender, true);
    if (problem) return { response: { status: "stale", reason: problem } };

    const items = await readItems(session.sessionId);
    const item = items && items[session.currentIndex];
    if (!item || String(item.recordId) !== String(message.recordId)) {
      return { response: { status: "stale", reason: "This toolbar is out of date" } };
    }
    if (!sessionOptions(session).some((o) => o.value === message.choice)) {
      return { response: { status: "error", error: "Unknown approval option" } };
    }

    const seq = newSequence();
    const logKey = K.LOG_PREFIX + seq;
    const writes = {
      [K.OP_PREFIX + seq]: {
        recordId: item.recordId,
        choice: message.choice,
        createdAt: Date.now(),
        sessionId: session.sessionId,
        logKey,
        /* 归属：只有这个 DataPage 的这个标签页会提交它（见 caspio/store.js 的 pendingMine） */
        dataPageId: session.dataPageId || "",
        caspioTabId: session.caspioTabId
      },
      [logKey]: buildLogEntry(session, item, message.choice, "Pending")
    };
    return advanceSession(session, items, writes);
  });

  if (outcome.plan) runPlan(outcome.plan);
  return outcome.response;
}

/**
 * 处理 Skip（跳过当前条目，不提交审批）。只记录一条 Skipped 日志并推进到下一条。
 *
 * @param {{sessionId:string, index:number, recordId:string}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<Object>} 同 handleApprovalSelected
 */
async function handleApprovalSkipped(message, sender) {
  const outcome = await withQueueLock(async () => {
    const session = await readSession();
    const problem = bindingProblem(session, message, sender, false);
    if (problem) return { response: { status: "stale", reason: problem } };

    const items = await readItems(session.sessionId);
    const item = items && items[session.currentIndex];
    if (!item || String(item.recordId) !== String(message.recordId)) {
      return { response: { status: "stale", reason: "This toolbar is out of date" } };
    }
    const writes = { [K.LOG_PREFIX + newSequence()]: buildLogEntry(session, item, "", "Skipped") };
    return advanceSession(session, items, writes);
  });

  if (outcome.plan) runPlan(outcome.plan);
  return outcome.response;
}

/**
 * 把审阅标签页重新导航到当前条目的链接
 * （工具栏的 “Go to current vendor” / “Retry”，以及兜底页的 “Try again” 回退路径）。
 *
 * @param {Object} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<{status:"ok"}|{status:"stale"}>}
 */
async function handleGoToCurrent(message, sender) {
  const target = await withQueueLock(async () => {
    const session = await readSession();
    if (!session || !sender.tab || sender.tab.id !== session.targetTabId) return null;
    const items = await readItems(session.sessionId);
    const item = items && items[session.currentIndex];
    if (!item) return null;
    tabStateOf(session, sender.tab.id).pending = session.currentIndex;
    await chrome.storage.local.set({ [K.SESSION]: session });
    return { tabId: sender.tab.id, url: item.targetUrl };
  });
  if (!target) return { status: "stale" };
  navigateTab(target.tabId, target.url);
  return { status: "ok" };
}

/**
 * 处理 Stop：结束会话。已提交的操作会继续在 Caspio 后台处理完成。
 * 带了 sessionId 且与当前会话不符时不做任何事（旧标签页上的 Stop 不应该停掉新一轮会话）。
 *
 * @param {{sessionId?:string}} message
 * @returns {Promise<{status:"stopped"}|{status:"stale"}>}
 */
async function handleStopSession(message) {
  return withQueueLock(async () => {
    const session = await readSession();
    if (!session) return { status: "stopped" };
    if (message.sessionId && message.sessionId !== session.sessionId) return { status: "stale" };
    await endSessionLocked(session);
    return { status: "stopped" };
  });
}

/* ====== Caspio 标签页注册与操作归属 ====== */

/**
 * 列出 storage 中以指定前缀开头的全部键名（只取键名，不读值）。
 * @param {string} prefix
 * @returns {Promise<string[]>}
 */
async function keysWithPrefix(prefix) {
  const keys = typeof chrome.storage.local.getKeys === "function"
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  return keys.filter((k) => k.startsWith(prefix));
}

/**
 * 判断某个标签页是否仍然开着并且停留在指定的 Caspio 页面上。
 * @param {number|null|undefined} tabId
 * @param {string} pageKey - 页面键（见 S.pageKeyFromPath）
 * @returns {Promise<boolean>}
 */
async function isTabOnPage(tabId, pageKey) {
  if (tabId == null) return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = new URL(tab.url || tab.pendingUrl || "");
    return S.isCaspioHost(url.hostname) && S.pageKeyFromPath(url.pathname) === pageKey;
  } catch (e) {
    return false; /* 标签页不存在 */
  }
}

/**
 * Caspio 内容脚本每次加载（包括页面刷新）都会发送本消息。
 *
 * 作用：
 * 1. 告诉内容脚本它所在标签页的 ID（内容脚本自己无从得知），它据此只处理归属于自己的操作；
 * 2. 认领“无主”的待执行操作，使它们不会永远挂着；
 * 3. 必要时更新会话游标里的 Caspio 标签页 ID。
 *
 * 为什么要有归属：旧版任何 caspio.com 标签页都会消费整个操作队列。用户另开一个 Caspio 页面时，
 * 那个页面找不到对应的行，会立刻把操作判为 Failed 并删掉；如果两个 DataPage 是同一张表的不同视图，
 * 甚至可能把页面二的审批值写进页面一的审批字段。现在每条操作只归创建它时的那个 Caspio 标签页处理。
 *
 * 认领规则（只认领确实无主的操作）：
 * - 操作属于本 DataPage，但原属主标签页已关闭或已不在该页面上（用户关掉后重新打开、浏览器重启后标签页 ID 变了）；
 * - v1.x 遗留的操作（没有归属信息）：仅当它的审批值是本页面的合法选项时才认领，
 *   从而避免把它提交到错误的 DataPage。
 *
 * @param {{dataPageId:string, optionValues:string[]}} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<{tabId:number, adopted:number}|{status:"error", error:string}>}
 */
async function handleRegisterCaspioTab(message, sender) {
  if (!sender.tab) return { status: "error", error: "Not sent from a tab" };
  const tabId = sender.tab.id;
  const pageKey = String(message.dataPageId || "");
  const optionValues = Array.isArray(message.optionValues) ? message.optionValues : [];

  return withQueueLock(async () => {
    const opKeys = await keysWithPrefix(K.OP_PREFIX);
    const ops = opKeys.length ? await chrome.storage.local.get(opKeys) : {};
    const writes = {};
    let adopted = 0;
    const aliveCache = new Map();
    const ownerAlive = async (ownerTabId) => {
      if (!aliveCache.has(ownerTabId)) aliveCache.set(ownerTabId, await isTabOnPage(ownerTabId, pageKey));
      return aliveCache.get(ownerTabId);
    };

    for (const key of opKeys) {
      const op = ops[key];
      if (!op || !op.recordId) continue;
      if (op.dataPageId) {
        if (op.dataPageId !== pageKey) continue;                 /* 别的页面的操作 */
        if (op.caspioTabId === tabId) continue;                  /* 已经属于本标签页 */
        if (await ownerAlive(op.caspioTabId)) continue;          /* 原属主还在，不抢 */
      } else if (!optionValues.includes(op.choice)) {
        continue;                                                /* 遗留操作，审批值不属于本页面 */
      }
      writes[key] = { ...op, dataPageId: pageKey, caspioTabId: tabId };
      adopted += 1;
    }

    /* 会话游标：只有同一个 DataPage、且原 Caspio 标签页已不在时才改指向本标签页。
     * 旧版任何 Caspio 标签页加载都会覆盖 caspioTabId，审阅结束后会切到错误的标签页。 */
    const session = await readSession();
    if (session && session.dataPageId === pageKey) {
      const sameTab = session.caspioTabId === tabId;
      if (sameTab || !(await ownerAlive(session.caspioTabId))) {
        if (!sameTab || session.caspioTabClosed) {
          session.caspioTabId = tabId;
          session.caspioTabClosed = false;
          writes[K.SESSION] = session;
        }
        keepTabAlive(tabId);
      }
    }

    if (Object.keys(writes).length) await chrome.storage.local.set(writes);
    if (adopted) console.log(`[Caspio Assistant] 标签页 ${tabId} 认领了 ${adopted} 条待提交操作`);
    return { tabId, adopted };
  });
}

/* ====== 标签页与浏览器生命周期 ====== */

/**
 * 标签页被关闭：
 * - 审阅标签页 → 结束会话（写入结束标记，日志得以自动导出）。旧版这种情况下会话一直挂着，
 *   日志要等到下一轮会话开始才导出；
 * - Caspio 标签页 → 在游标里做标记，目标页工具栏据此提示“Caspio 标签页已关闭”。
 *   待提交的操作保留在 storage 中，用户重新打开该 DataPage 后由新标签页认领并继续提交。
 */
chrome.tabs.onRemoved.addListener((tabId) => {
  withQueueLock(async () => {
    const session = await readSession();
    if (!session) return;
    if (tabId === session.targetTabId) {
      console.log("[Caspio Assistant] 审阅标签页已关闭，结束会话");
      await endSessionLocked(session);
    } else if (tabId === session.caspioTabId && !session.caspioTabClosed) {
      session.caspioTabClosed = true;
      await chrome.storage.local.set({ [K.SESSION]: session });
    }
  }).catch((e) => console.error("[Caspio Assistant] 处理标签页关闭时出错:", e));
});

/**
 * 审阅标签页的主框架导航失败（域名无法解析、连接被拒绝、证书错误等）。
 *
 * Chrome 此时显示自己的错误页，扩展的内容脚本不会注入，工具栏不会出现，用户既不能审批也不能跳过。
 * 这里把标签页转到扩展自带的兜底页（fallback.html），兜底页照常加载工具栏。
 *
 * 忽略 net::ERR_ABORTED：它表示导航被取代或中止（例如链接触发了文件下载、或被我们自己的下一次导航取代），
 * 并不是页面打不开。那种“页面一直没换”的情况由工具栏自己的超时提示处理。
 */
if (chrome.webNavigation && chrome.webNavigation.onErrorOccurred) {
  chrome.webNavigation.onErrorOccurred.addListener((details) => {
    if (details.frameId !== 0 || details.error === "net::ERR_ABORTED") return;
    if (!/^https?:/i.test(details.url || "")) return;
    handleNavigationError(details).catch((e) => console.error("[Caspio Assistant] 处理导航失败时出错:", e));
  });
}

/**
 * @param {{tabId:number, url:string, error:string}} details - webNavigation.onErrorOccurred 的事件详情
 */
async function handleNavigationError(details) {
  const isReviewTab = await withQueueLock(async () => {
    const session = await readSession();
    if (!session || session.currentIndex >= session.total) return false;
    if (session.targetTabId == null) {
      /* 会话的第一个页面就打不开：新标签页还没来得及握手，按 openerTabId 认领 */
      let tab = null;
      try { tab = await chrome.tabs.get(details.tabId); } catch (e) { /* 标签页已关闭 */ }
      if (!adoptTargetTab(session, tab)) return false;
      await chrome.storage.local.set({ [K.SESSION]: session });
      return true;
    }
    return details.tabId === session.targetTabId;
  });
  if (isReviewTab) {
    console.log(`[Caspio Assistant] 目标页加载失败 (${details.error})，显示兜底页: ${details.url}`);
    await showFallback(details.tabId, details.url, details.error);
  }
}

/**
 * 把标签页转到兜底页。
 * @param {number} tabId
 * @param {string} url - 打不开的地址（显示给用户，并用于 “Try again”）
 * @param {string} error - 错误代码或说明
 */
async function showFallback(tabId, url, error) {
  const page = chrome.runtime.getURL("fallback.html") +
    "?u=" + encodeURIComponent(url || "") + "&e=" + encodeURIComponent(error || "");
  await chrome.tabs.update(tabId, { url: page });
}

/**
 * 清理残留的会话。
 *
 * - 浏览器重启后标签页 ID 全部失效，上一次没正常结束的会话已无法继续；
 * - 扩展被更新或重新加载后，原有页面上的内容脚本已经失联，工具栏点不动。
 * 两种情况都写入结束标记（使日志仍能导出）并删除游标。同时迁移 v1.x 的 taskQueue。
 *
 * @param {string} why - 仅用于日志
 */
function endLingeringSession(why) {
  return withQueueLock(async () => {
    const stored = await chrome.storage.local.get([K.SESSION, K.LEGACY_TASK_QUEUE]);
    const session = stored[K.SESSION];
    const legacy = stored[K.LEGACY_TASK_QUEUE];
    const writes = {};
    const now = Date.now();
    if (session && session.sessionId) writes[K.SESSION_END_PREFIX + session.sessionId] = { endedAt: now, exported: false };
    if (legacy && legacy.sessionId) writes[K.SESSION_END_PREFIX + legacy.sessionId] = { endedAt: now, exported: false };
    if (Object.keys(writes).length) await chrome.storage.local.set(writes);
    if (session || legacy) {
      await chrome.storage.local.remove([K.SESSION, K.SESSION_ITEMS, K.LEGACY_TASK_QUEUE]);
      itemsCache = null;
      console.log(`[Caspio Assistant] 已清理残留的审阅会话（${why}）`);
    }
  }).catch((e) => console.error("[Caspio Assistant] 清理残留会话时出错:", e));
}

chrome.runtime.onStartup.addListener(() => endLingeringSession("浏览器启动"));
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install" || details.reason === "update") endLingeringSession("扩展安装或更新");
});

/* ====== 审核日志导出 ====== */

/**
 * 点击浏览器工具栏上的扩展图标：导出最近 LOG_RETENTION_DAYS 天内的全部审核日志。
 * 这是在 Caspio 页面已关闭、或想要汇总多轮会话时的手动导出入口。
 *
 * 结果反馈在图标角标上：没有可导出的日志显示 “0”，导出失败显示 “!”（鼠标悬停可看到原因）。
 * 旧版失败时只写 Service Worker 控制台，用户看到的是“点了没反应”。
 */
chrome.action.onClicked.addListener(() => {
  const defaultTitle = (chrome.runtime.getManifest().action || {}).default_title || "";
  exportReviewLog({ all: true }).then(
    (result) => {
      if (result.ok) {
        chrome.action.setBadgeText({ text: "" });
        chrome.action.setTitle({ title: defaultTitle });
      } else {
        chrome.action.setBadgeBackgroundColor({ color: "#6c757d" });
        chrome.action.setBadgeText({ text: "0" });
        chrome.action.setTitle({ title: "Caspio Approval Assistant: no review log entries in the last " + S.LOG_RETENTION_DAYS + " days" });
      }
    },
    (error) => {
      console.error("[Caspio Assistant] 导出日志失败:", error);
      chrome.action.setBadgeBackgroundColor({ color: "#dc3545" });
      chrome.action.setBadgeText({ text: "!" });
      chrome.action.setTitle({ title: "Caspio Approval Assistant: the review log could not be exported — " + String((error && error.message) || error) });
    }
  );
});

/**
 * 导出审核日志为 CSV 并直接下载到本地默认下载目录。
 *
 * 文件带 UTF-8 BOM（Excel 直接打开中文公司名不乱码），文件名带 {YYYY-MM-DD_HHMMSS} 时间后缀。
 * 条目很多时拆成多个文件（文件名中带 partXofN），原因见 S.splitCsvParts。
 *
 * @param {Object} opts
 * @param {string} [opts.sessionId] - 只导出该会话的日志
 * @param {boolean} [opts.auto] - 自动导出：该会话已导出过则跳过，导出后标记 exported
 * @param {boolean} [opts.all] - 导出保留期内的全部日志（忽略 sessionId）
 * @returns {Promise<{ok:boolean, count?:number, filename?:string, files?:number, reason?:string}>}
 * @throws 下载失败时抛出（调用方负责反馈给用户）
 */
function exportReviewLog(opts) {
  return withQueueLock(async () => {
    const all = await chrome.storage.local.get(null);
    await pruneOldLogs(all);

    const endKey = opts.sessionId ? K.SESSION_END_PREFIX + opts.sessionId : null;
    if (opts.auto && endKey && all[endKey] && all[endKey].exported) {
      return { ok: false, reason: "already exported" };
    }

    const cutoff = Date.now() - S.LOG_RETENTION_DAYS * 24 * 3600 * 1000;
    const entries = Object.keys(all)
      .filter((k) => k.startsWith(K.LOG_PREFIX) && all[k])
      .map((k) => all[k])
      .filter((e) => (opts.all ? (e.decidedAt || 0) >= cutoff : e.sessionId === opts.sessionId))
      .sort((a, b) => (a.decidedAt || 0) - (b.decidedAt || 0));

    if (!entries.length) {
      if (opts.auto && endKey) await chrome.storage.local.set({ [endKey]: { ...(all[endKey] || {}), exported: true } });
      return { ok: false, reason: "no log entries" };
    }

    const lines = S.buildCsvLines(entries);
    const parts = S.splitCsvParts(lines.header, lines.rows, MAX_CSV_PART_BYTES);
    const stamp = S.fileTimestamp(new Date());
    let firstName = "";
    for (let i = 0; i < parts.length; i++) {
      const partTag = parts.length > 1 ? `_part${i + 1}of${parts.length}` : "";
      const filename = `Caspio_review_log${opts.all ? "_all" : ""}${partTag}_${stamp}.csv`;
      if (!firstName) firstName = filename;
      /* Service Worker 中无法使用 URL.createObjectURL，故用 data: URL 交给 chrome.downloads；
       * saveAs:false 直接保存到默认下载目录。"\uFEFF" 是 UTF-8 BOM。 */
      await chrome.downloads.download({
        url: "data:text/csv;charset=utf-8;base64," + S.toBase64Utf8("\uFEFF" + parts[i]),
        filename,
        saveAs: false,
        conflictAction: "uniquify"
      });
    }

    if (endKey && all[endKey]) {
      await chrome.storage.local.set({ [endKey]: { ...all[endKey], exported: true } });
    }
    console.log(`[Caspio Assistant] 已导出审核日志 ${entries.length} 条: ${firstName}${parts.length > 1 ? `（共 ${parts.length} 个文件）` : ""}`);
    return { ok: true, count: entries.length, filename: firstName, files: parts.length };
  });
}

/**
 * 清理超过保留期的日志条目与会话结束标记（在导出锁内调用）。
 * 仍有对应待执行操作的日志不会被清理（保留期远长于正常提交耗时，这里只是兜底判断）。
 *
 * @param {Object} all - storage 全量快照
 */
async function pruneOldLogs(all) {
  const cutoff = Date.now() - S.LOG_RETENTION_DAYS * 24 * 3600 * 1000;
  const activeLogKeys = new Set(
    Object.keys(all).filter((k) => k.startsWith(K.OP_PREFIX) && all[k]).map((k) => all[k].logKey)
  );
  const stale = Object.keys(all).filter((k) => {
    const v = all[k];
    if (!v) return false;
    if (k.startsWith(K.LOG_PREFIX)) return (v.decidedAt || 0) < cutoff && !activeLogKeys.has(k);
    if (k.startsWith(K.SESSION_END_PREFIX)) return (v.endedAt || 0) < cutoff;
    return false;
  });
  if (stale.length) await chrome.storage.local.remove(stale);
}
