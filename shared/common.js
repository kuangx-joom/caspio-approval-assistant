/**
 * 共享模块
 *
 * 被以下四类环境共同加载，因此不能在顶层访问 DOM，也不能在加载时调用 chrome API：
 * - Service Worker（background.js 通过 importScripts 引入）
 * - Caspio 页面内容脚本与目标页内容脚本（manifest 的 js 数组中排在最前）
 * - 扩展自带的兜底页（fallback.html 通过 <script> 引入）
 * - Node 单元测试（tests/unit 通过 require 引入）
 *
 * 为什么要有这个文件：v1.x 中 storage 键名前缀、默认审批选项、扩展上下文检查等内容
 * 在 background.js / caspio-content.js / target-content.js 里各写了一份，三处必须手工保持一致，
 * 改一处漏一处就会出现“后台写的键内容脚本读不到”这类静默故障。现在只此一份。
 *
 * 导出方式：挂到全局对象的 CaspioShared 上（内容脚本运行在隔离世界，不会泄漏给页面脚本），
 * 同时在 CommonJS 环境下赋给 module.exports 供测试使用。
 */
(function (root, factory) {
  const api = factory();
  root.CaspioShared = api;
  if (typeof module === "object" && module && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  /* ====== storage 键名 ====== */

  /**
   * chrome.storage.local 中用到的全部键名 / 键名前缀。
   *
   * - OP_PREFIX            caspioOp:<序号>            单条待执行审批操作（每条独占一个键，按键名排序即 FIFO）
   * - LOG_PREFIX           caspioLog:<序号>           审核日志条目（每个决定一条，含提交结果）
   * - SESSION_END_PREFIX   caspioSessionEnd:<会话ID>  会话结束标记 {endedAt, exported}
   * - QUEUE_STATE_PREFIX   caspioQueueState:<页面键>  Caspio 页面写入的提交队列状态摘要，供目标页工具栏显示
   * - SESSION              caspioSession              当前审阅会话的“游标”（很小，每个决定改写一次）
   * - SESSION_ITEMS        caspioSessionItems         当前会话的全部任务项（最多数百条，会话期间只写一次）
   * - LAST_SESSION_ID      caspioLastSessionId        最近一轮会话 ID（Caspio 页面状态条统计用）
   * - FIELDS_MAP           discoveredFieldsMap        运行时发现的可编辑字段表（按 DataPage 缓存）
   * - LEGACY_TASK_QUEUE    taskQueue                  v1.x 的会话数据（升级时迁移后删除）
   * - LEGACY_OPERATIONS    caspioOperations           v1.3 及更早的操作数组（升级时迁移后删除）
   *
   * v2.0.0 把原来的 taskQueue 拆成 SESSION + SESSION_ITEMS 两个键：旧版每个决定都要把含数百条
   * 任务项的整个对象读出、改一个数字、再整体写回，并且每次页面加载都整体发给内容脚本。
   * 拆开后热路径上只读写几百字节的游标。
   */
  const KEYS = Object.freeze({
    OP_PREFIX: "caspioOp:",
    LOG_PREFIX: "caspioLog:",
    SESSION_END_PREFIX: "caspioSessionEnd:",
    QUEUE_STATE_PREFIX: "caspioQueueState:",
    SESSION: "caspioSession",
    SESSION_ITEMS: "caspioSessionItems",
    LAST_SESSION_ID: "caspioLastSessionId",
    FIELDS_MAP: "discoveredFieldsMap",
    LEGACY_TASK_QUEUE: "taskQueue",
    LEGACY_OPERATIONS: "caspioOperations"
  });

  /** 审核日志保留天数：超过的条目在导出时清理，避免 storage 无限增长。 */
  const LOG_RETENTION_DAYS = 14;

  /**
   * 提交失败的分类。分类决定后续处理方式（详见 caspio/queue-policy.js）：
   * - RECORD     只和这一条记录有关（记录不在当前页、审批值不是合法选项等）→ 直接判定 Failed，不影响队列；
   * - TRANSIENT  瞬时故障（断网、超时、HTTP 5xx）→ 保留为 Pending，退避后自动重试，永不自动判 Failed；
   * - SYSTEM     Caspio 侧异常（返回了非预期内容、编辑框打不开等）→ 可能是系统性的，先暂停队列并探测。
   */
  const FAILURE = Object.freeze({ RECORD: "record", TRANSIENT: "transient", SYSTEM: "system" });

  /**
   * 缺省审批选项（页面一 Catman 审批的三个选项）。
   * 会话没有带 config（理论上不会发生）时目标页工具栏与后台校验都回退到它。
   */
  const DEFAULT_OPTIONS = Object.freeze([
    Object.freeze({ text: "Approved without KAM", value: "Approved without KAM", className: "cao-btn cao-btn-approve" }),
    Object.freeze({ text: "Approved with KAM", value: "Approved with KAM", className: "cao-btn cao-btn-approve-kam" }),
    Object.freeze({ text: "Declined", value: "Declined", className: "cao-btn cao-btn-decline" })
  ]);

  /* ====== 序号 ====== */

  /**
   * 创建序号生成器。序号格式：<14 位补零毫秒时间戳>-<4 位补零计数>。
   *
   * 补零保证“按字符串排序即按时间先后排序”，Caspio 页面依此按 FIFO 处理操作键。
   * 计数器使同一毫秒内生成的多个序号也唯一且有序；进程重启后计数器归零，
   * 但时间戳已经不同，不影响唯一性与顺序。
   *
   * @param {() => number} [now] - 取当前毫秒时间戳的函数，测试时可注入固定时钟
   * @returns {() => string} 每次调用返回一个新序号
   */
  function createSequencer(now) {
    const clock = typeof now === "function" ? now : Date.now;
    let counter = 0;
    return function nextSequence() {
      counter = (counter + 1) % 10000;
      return String(clock()).padStart(14, "0") + "-" + String(counter).padStart(4, "0");
    };
  }

  /* ====== URL 工具 ====== */

  /**
   * 判断主机名是否属于 Caspio。
   * 旧版用 hostname.endsWith("caspio.com")，会把 notcaspio.com 这类域名也算进去。
   *
   * @param {string} hostname
   * @returns {boolean}
   */
  function isCaspioHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "caspio.com" || h.endsWith(".caspio.com");
  }

  /**
   * 若 href 是指向 Caspio 之外的 http/https 地址，返回其规范化后的绝对地址，否则返回 null。
   *
   * 只接受 http/https：表格行里可能有 mailto: / tel: 之类的链接，它们的 hostname 为空，
   * 旧版会把它们当成“外部链接”选为审阅目标，而标签页无法导航到这类地址，会卡住整个流程。
   *
   * @param {string} href
   * @returns {string|null}
   */
  function externalHttpUrl(href) {
    try {
      const url = new URL(href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      if (isCaspioHost(url.hostname)) return null;
      return url.href;
    } catch (e) {
      return null;
    }
  }

  /**
   * 从路径中解析 Caspio DataPage 的部署 ID（/dp/<id>）。
   * @param {string} pathname
   * @returns {string|null} 解析失败返回 null
   */
  function dataPageIdFromPath(pathname) {
    const match = String(pathname || "").match(/\/dp\/([a-z0-9]+)/i);
    return match ? match[1] : null;
  }

  /**
   * 由路径得到“页面键”：用来标记一条审批操作属于哪个 Caspio 页面。
   *
   * 正常情况下就是 DataPage 的部署 ID；极少数不带 /dp/<id> 的 Caspio 页面用 "path:<小写路径>" 兜底，
   * 保证页面键永远非空（空值留给“v1.x 遗留、没有归属信息的操作”这一种情况）。
   *
   * @param {string} pathname
   * @returns {string}
   */
  function pageKeyFromPath(pathname) {
    return dataPageIdFromPath(pathname) || "path:" + String(pathname || "/").toLowerCase();
  }

  /**
   * 判断两个地址是否指向同一个文档（忽略 # 片段）。任一地址非法则返回 false。
   * @param {string} a
   * @param {string} b
   * @returns {boolean}
   */
  function sameDocumentUrl(a, b) {
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      ua.hash = "";
      ub.hash = "";
      return ua.href === ub.href;
    } catch (e) {
      return false;
    }
  }

  /* ====== 时间与 CSV ====== */

  /** 两位补零。 */
  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /**
   * 时间戳格式化为本地时间 “YYYY-MM-DD HH:mm:ss”；空值返回空串。
   * @param {number|null|undefined} ts
   * @returns {string}
   */
  function formatDateTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  /**
   * 文件名时间后缀 “YYYY-MM-DD_HHMMSS”（本地时间）。
   * @param {Date} d
   * @returns {string}
   */
  function fileTimestamp(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  }

  /**
   * CSV 单元格转义：统一加双引号、内部双引号翻倍；
   * 以 = + - @ 制表符 回车 开头的文本前加单引号，防止 Excel 把公司名等内容当作公式执行（CSV 注入）。
   *
   * @param {*} value
   * @returns {string}
   */
  function csvCell(value) {
    let s = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  /** CSV 列定义：表头（英文，面向最终用户）与取值函数。列顺序与 v1.5.0 起的导出格式保持一致。 */
  const CSV_COLUMNS = [
    ["Session Started", (e) => formatDateTime(e.sessionStartedAt)],
    ["Session ID", (e) => e.sessionId],
    ["Position", (e) => (e.position ? `${e.position} / ${e.total}` : "")],
    ["Decided At", (e) => formatDateTime(e.decidedAt)],
    ["Record ID", (e) => e.recordId],
    ["Company", (e) => e.company],
    ["Target URL", (e) => e.targetUrl],
    ["Duplicates", (e) => e.duplicates],
    ["Decision", (e) => e.decision],
    ["Status", (e) => e.status],
    ["Method", (e) => e.method],
    ["Attempts", (e) => (e.attempts ? String(e.attempts) : "")],
    ["Saved At", (e) => formatDateTime(e.savedAt)],
    ["Value in Caspio", (e) => e.savedValue],
    ["Error", (e) => e.error]
  ];

  /**
   * 把日志条目转换成 CSV 的表头行与数据行（均不含换行符）。
   * @param {Object[]} entries - 审核日志条目
   * @returns {{header: string, rows: string[]}}
   */
  function buildCsvLines(entries) {
    return {
      header: CSV_COLUMNS.map((c) => csvCell(c[0])).join(","),
      rows: entries.map((e) => CSV_COLUMNS.map((c) => csvCell(c[1](e))).join(","))
    };
  }

  /**
   * 按字节上限把 CSV 拆成若干份，每份都带表头。
   *
   * 背景：Service Worker 里没有 URL.createObjectURL，只能用 data: URL 把 CSV 交给 chrome.downloads；
   * 而 Chrome 对 URL 长度有上限（约 2 MB）。导出 14 天内全部日志时若有数千行，单个 data: URL
   * 会超限导致下载失败。按行拆分后每份都远低于上限，条目再多也能导出。
   * 单行超过上限时该行仍独占一份（不会丢行）。
   *
   * @param {string} header - 表头行
   * @param {string[]} rows - 数据行
   * @param {number} maxBytes - 每份 CSV 文本（UTF-8）的最大字节数
   * @returns {string[]} 每个元素是一份完整的 CSV 文本（CRLF 换行，不含 BOM）；rows 为空时返回只有表头的一份
   */
  function splitCsvParts(header, rows, maxBytes) {
    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(header).length + 2;
    const parts = [];
    let current = [];
    let size = headerBytes;
    for (const row of rows) {
      const rowBytes = encoder.encode(row).length + 2;
      if (current.length && size + rowBytes > maxBytes) {
        parts.push([header].concat(current).join("\r\n"));
        current = [];
        size = headerBytes;
      }
      current.push(row);
      size += rowBytes;
    }
    parts.push([header].concat(current).join("\r\n"));
    return parts;
  }

  /**
   * 把文本按 UTF-8 编码后转为 base64。
   *
   * 用于 data: URL：旧版用 encodeURIComponent，中文每个字要 9 个字符、逗号引号换行各 3 个字符，
   * 体积膨胀到原文的 2~3 倍；base64 固定膨胀 1.33 倍，同样的 URL 长度上限下能多装一倍以上的内容。
   * 分块调用 String.fromCharCode 是为了避免一次展开过长的参数列表导致栈溢出。
   *
   * @param {string} text
   * @returns {string}
   */
  function toBase64Utf8(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  /* ====== 扩展上下文与安全封装（内容脚本 / 扩展页面使用） ====== */

  /**
   * 检查扩展上下文是否仍然有效。
   * 扩展被重新加载或更新后，旧页面上的内容脚本仍在运行但已失联，此时 chrome.runtime.id 为 undefined，
   * 再调用 chrome API 会抛出 “Extension context invalidated”。
   *
   * @returns {boolean}
   */
  function isExtensionContextValid() {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  /**
   * 向 Service Worker 发消息并等待应答。
   *
   * 永不 reject：上下文失效、Service Worker 没有应答、消息通道提前关闭等情况一律 resolve(null)，
   * 调用方只需判断返回值是否为 null。旧版的 safeSendMessage 不读取 chrome.runtime.lastError，
   * 后台出错时调用方完全无感（例如用户点了审批按钮但后台写入失败，工具栏会永远停在“加载中”）。
   *
   * @param {Object} message
   * @returns {Promise<*|null>} 后台的应答；失败返回 null
   */
  function sendMessage(message) {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) { resolve(null); return; }
      try {
        chrome.runtime.sendMessage(message, (response) => {
          /* 必须读取 lastError，否则 Chrome 会在控制台报 “Unchecked runtime.lastError” */
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(response === undefined ? null : response);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /**
   * Promise 化的 chrome.storage.local.get。上下文失效或读取出错时 resolve 空对象并在控制台报错。
   * @param {string|string[]|null} keys - 传 null 读取全部（开销大，只应在初始化等非热路径使用）
   * @returns {Promise<Object>}
   */
  function storageGet(keys) {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) { resolve({}); return; }
      try {
        chrome.storage.local.get(keys, (result) => {
          if (chrome.runtime.lastError) {
            console.error("[Caspio Assistant] storage 读取失败:", chrome.runtime.lastError.message);
            resolve({});
            return;
          }
          resolve(result || {});
        });
      } catch (e) {
        resolve({});
      }
    });
  }

  /**
   * Promise 化的 chrome.storage.local.set。
   *
   * 旧版不检查 lastError：写入失败（磁盘错误、超出配额）时调用方以为写成功了，
   * 后续逻辑建立在一份并不存在的数据上。现在失败会返回 false 并在控制台报错。
   *
   * @param {Object} items
   * @returns {Promise<boolean>} 是否写入成功
   */
  function storageSet(items) {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) { resolve(false); return; }
      try {
        chrome.storage.local.set(items, () => {
          if (chrome.runtime.lastError) {
            console.error("[Caspio Assistant] storage 写入失败:", chrome.runtime.lastError.message, Object.keys(items));
            resolve(false);
            return;
          }
          resolve(true);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  /**
   * Promise 化的 chrome.storage.local.remove。对不存在的键调用也安全（幂等）。
   * @param {string|string[]} keys
   * @returns {Promise<boolean>} 是否删除成功
   */
  function storageRemove(keys) {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) { resolve(false); return; }
      try {
        chrome.storage.local.remove(keys, () => {
          if (chrome.runtime.lastError) {
            console.error("[Caspio Assistant] storage 删除失败:", chrome.runtime.lastError.message);
            resolve(false);
            return;
          }
          resolve(true);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  /**
   * 列出 storage 中的全部键名（不读取值）。
   *
   * 优先用 chrome.storage.local.getKeys（Chrome 130+），它只返回键名；
   * 旧版本 Chrome 回退到 get(null) 再取键名（会连同所有值一起读出，开销大但结果一致）。
   *
   * @returns {Promise<string[]>}
   */
  function storageKeys() {
    return new Promise((resolve) => {
      if (!isExtensionContextValid()) { resolve([]); return; }
      try {
        if (typeof chrome.storage.local.getKeys === "function") {
          chrome.storage.local.getKeys((keys) => {
            if (chrome.runtime.lastError) { resolve([]); return; }
            resolve(keys || []);
          });
          return;
        }
      } catch (e) {
        /* 落到下面的回退路径 */
      }
      storageGet(null).then((all) => resolve(Object.keys(all)));
    });
  }

  return {
    KEYS,
    LOG_RETENTION_DAYS,
    FAILURE,
    DEFAULT_OPTIONS,
    CSV_COLUMNS,
    createSequencer,
    isCaspioHost,
    externalHttpUrl,
    dataPageIdFromPath,
    pageKeyFromPath,
    sameDocumentUrl,
    pad2,
    formatDateTime,
    fileTimestamp,
    csvCell,
    buildCsvLines,
    splitCsvParts,
    toBase64Utf8,
    isExtensionContextValid,
    sendMessage,
    storageGet,
    storageSet,
    storageRemove,
    storageKeys
  };
});
