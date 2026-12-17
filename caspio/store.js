/**
 * Caspio 内容脚本 · storage 内存镜像与日志更新
 *
 * ====== 为什么要有内存镜像 ======
 * 旧版的调度器、状态条、自动导出检查都用 chrome.storage.local.get(null) 取数：每次都把 storage 里的
 * 全部内容（最多数百条任务项 + 14 天的审核日志，可达数 MB）跨进程读出再反序列化。用户每做一个决定，
 * Caspio 页面要这样全量读 6~9 次。
 *
 * 现在只在页面加载时全量读一次，之后靠 chrome.storage.onChanged 事件里带的增量维护一份内存镜像：
 * - ops：全部待执行操作（caspioOp:*）。数量很少，全部镜像；
 * - logs：只镜像“最近一轮会话”的日志条目（状态条统计与 “Retry failed” 只需要这些）；
 * - sessionEnds：会话结束标记（自动导出判断用）；
 * - lastSessionId / session / fieldsMap：对应的单值键。
 * 调度器与状态条从镜像同步取数，热路径上不再有任何 storage 读取。
 */
(function (CA, S) {
  "use strict";

  const K = S.KEYS;

  const store = {
    /** 待执行操作：键 → {recordId, choice, sessionId, logKey, dataPageId, caspioTabId, createdAt} */
    ops: new Map(),
    /** 最近一轮会话的日志条目：键 → 条目 */
    logs: new Map(),
    /** 会话结束标记：sessionId → {endedAt, exported} */
    sessionEnds: new Map(),
    /** 最近一轮审阅会话 ID */
    lastSessionId: null,
    /** 当前会话游标（没有进行中的会话时为 null） */
    session: null,
    /**
     * 运行时发现的可编辑字段表，按 DataPage 部署 ID 缓存：{ [pageId]: string[] }。
     *
     * 关键设计：本表持久化到 chrome.storage.local。只要在某个 DataPage 上做过一次内联编辑
     * （首条走 UI 时会自动采集字段），之后无论逐条审批、跨会话、还是页面刷新，都能立刻
     * 启用 AJAX 直连，而不必每次都先慢跑一条 UI。
     *
     * 注意：若某 DataPage 的可编辑列日后发生增删，缓存可能过时。任何一次 UI 回退都会重新
     * 采集并覆盖本表；AJAX 提交时也会与 GetRowData 字段取交集，已知字段缺失则跳过而非清空。
     */
    fieldsMap: {}
  };

  /**
   * 镜像加载完成之前通过 onChanged 收到的变化：键 → 新值（undefined 表示已删除）。
   *
   * 全量快照是异步返回的，在它返回之前可能已经收到了若干变化事件。这些事件先缓存在这里，
   * 快照返回后把它们叠加到快照上再统一建立镜像——事件里的值不会比快照旧，所以叠加后一定是最新状态。
   * （不能在事件到达时直接应用：那时 lastSessionId 还没加载，日志条目会因为“不属于最近一轮会话”被丢掉。）
   * 加载完成后置为 null，此后事件直接应用到镜像。
   */
  let bufferedBeforeLoad = new Map();

  /**
   * 把一个键的新值应用到镜像。
   * @param {string} key
   * @param {*} value - undefined 表示该键已被删除
   * @returns {string|null} 受影响的类别："op" / "log" / "end" / "session" / "lastSession"；与镜像无关的键返回 null
   */
  function applyOne(key, value) {
    if (key.startsWith(K.OP_PREFIX)) {
      if (value === undefined || !value || !value.recordId) store.ops.delete(key);
      else store.ops.set(key, value);
      return "op";
    }
    if (key.startsWith(K.LOG_PREFIX)) {
      if (value && store.lastSessionId && value.sessionId === store.lastSessionId) store.logs.set(key, value);
      else store.logs.delete(key);
      return "log";
    }
    if (key.startsWith(K.SESSION_END_PREFIX)) {
      const sessionId = key.slice(K.SESSION_END_PREFIX.length);
      if (value === undefined) store.sessionEnds.delete(sessionId);
      else store.sessionEnds.set(sessionId, value);
      return "end";
    }
    if (key === K.LAST_SESSION_ID) {
      const next = value || null;
      if (next !== store.lastSessionId) {
        /* 新一轮会话开始：旧会话的日志不再需要；新会话的日志会随着用户做决定通过 onChanged 陆续到达 */
        store.lastSessionId = next;
        store.logs.clear();
      }
      return "lastSession";
    }
    if (key === K.SESSION) {
      store.session = value || null;
      return "session";
    }
    if (key === K.FIELDS_MAP) {
      store.fieldsMap = value || {};
      return null;
    }
    return null;
  }

  /**
   * 页面加载时全量读取一次 storage，建立镜像。
   * @returns {Promise<void>}
   */
  store.load = async function load() {
    const all = await S.storageGet(null);
    const buffered = bufferedBeforeLoad || new Map();
    bufferedBeforeLoad = null;
    for (const [key, value] of buffered) {
      if (value === undefined) delete all[key];
      else all[key] = value;
    }
    /* lastSessionId 必须先于日志处理：日志只镜像属于最近一轮会话的条目 */
    applyOne(K.LAST_SESSION_ID, all[K.LAST_SESSION_ID]);
    for (const key of Object.keys(all)) {
      if (key !== K.LAST_SESSION_ID) applyOne(key, all[key]);
    }
    if (Object.keys(store.fieldsMap).length) {
      console.log("[Caspio Assistant][AJAX] 已加载持久化可编辑字段表:", Object.keys(store.fieldsMap));
    }
  };

  /**
   * 把一次 storage.onChanged 事件的变化应用到镜像。
   *
   * @param {Object} changes - onChanged 的 changes 参数：{ [key]: {oldValue, newValue} }
   * @returns {{opUpserted:boolean, statusChanged:boolean, endsChanged:boolean}}
   *   opUpserted：有操作键被写入（新增或改写归属）→ 需要唤醒调度器；
   *   statusChanged：状态条依赖的数据有变化；
   *   endsChanged：会话结束标记有变化 → 需要检查是否该自动导出日志。
   */
  store.applyChanges = function applyChanges(changes) {
    const result = { opUpserted: false, statusChanged: false, endsChanged: false };
    const keys = Object.keys(changes);
    if (bufferedBeforeLoad) {
      /* 镜像尚未加载：只缓存，加载完成后初始化流程会统一唤醒调度器并刷新状态条 */
      for (const key of keys) bufferedBeforeLoad.set(key, changes[key].newValue);
      return result;
    }
    /* 同一批变化里若同时有“最近会话 ID”和日志条目，先处理前者 */
    keys.sort((a, b) => (a === K.LAST_SESSION_ID ? -1 : 0) - (b === K.LAST_SESSION_ID ? -1 : 0));
    for (const key of keys) {
      const kind = applyOne(key, changes[key].newValue);
      if (!kind) continue;
      result.statusChanged = true;
      if (kind === "op" && changes[key].newValue !== undefined) result.opUpserted = true;
      if (kind === "end") result.endsChanged = true;
    }
    return result;
  };

  /**
   * 归属于本标签页、本页面的待执行操作，按键名排序（即按创建先后，FIFO）。
   *
   * 归属规则见 background.js 的 handleRegisterCaspioTab：操作创建时标记了 dataPageId 与 caspioTabId，
   * 只有两者都与本页面吻合才处理。这样另开的 Caspio 标签页不会来消费（并判失败）别人的操作。
   *
   * @returns {Array<{key:string, recordId:string, choice:string, sessionId?:string, logKey?:string}>}
   */
  store.pendingMine = function pendingMine() {
    const pageKey = CA.config.getPageKey();
    const tabId = CA.state.myTabId;
    if (tabId == null) return [];
    const list = [];
    for (const [key, op] of store.ops) {
      if (op.dataPageId !== pageKey || op.caspioTabId !== tabId) continue;
      list.push({ key, recordId: String(op.recordId), choice: op.choice, sessionId: op.sessionId, logKey: op.logKey });
    }
    list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return list;
  };

  /**
   * 删除一条已处理的操作键。只删自己的键，不会影响后台同时写入的新操作；对不存在的键调用也安全（幂等）。
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  store.removeOperation = function removeOperation(key) {
    return S.storageRemove(key);
  };

  /**
   * 更新一条审核日志条目（合并字段）。
   *
   * 日志条目由后台在用户做出决定时创建；此后只有处理该条操作的提交流程会写它
   * （同一条目同一时刻至多一个操作在处理），因此这里的读改写不存在并发覆盖。
   * 这里直接读该键的最新值而不用镜像：单键读取很便宜，且镜像只保存最近一轮会话的日志。
   * 条目不存在（例如旧版遗留的操作没有日志）时不新建，直接忽略。
   *
   * @param {string|undefined} logKey - 日志键
   * @param {Object} patch - 要合并的字段；其中 addAttempts 表示在原尝试次数上累加
   *   （自动重试与 “Retry failed” 时同一条目的尝试次数需要累计，而不是被本轮次数覆盖）
   * @returns {Promise<boolean>} 是否写入成功（条目不存在视为成功）
   */
  store.updateLog = async function updateLog(logKey, patch) {
    if (!logKey) return true;
    const current = (await S.storageGet(logKey))[logKey];
    if (!current) return true;
    const { addAttempts, ...rest } = patch;
    const next = { ...current, ...rest };
    if (addAttempts) next.attempts = (current.attempts || 0) + addAttempts;
    /* 公司名只在原条目为空时补写（来自 GetRowData），不覆盖建队列时从表格读到的值 */
    if (current.company) next.company = current.company;
    return S.storageSet({ [logKey]: next });
  };

  /**
   * 把旧版（≤ v1.3.0）遗留的 caspioOperations 数组迁移为逐条操作键，然后删除旧数组。
   *
   * 迁移键使用全零时间戳前缀，保证排在所有新操作之前，维持原有的先后顺序。
   * 迁移出的操作没有归属信息，随后注册标签页时由后台按“审批值是否是本页面的合法选项”认领。
   *
   * @returns {Promise<void>}
   */
  store.migrateLegacyOperations = async function migrateLegacyOperations() {
    const stored = await S.storageGet(K.LEGACY_OPERATIONS);
    const legacy = stored[K.LEGACY_OPERATIONS];
    if (!Array.isArray(legacy)) return;
    const entries = {};
    legacy.forEach((op, i) => {
      if (op && op.recordId) {
        entries[K.OP_PREFIX + "00000000000000-legacy-" + String(i).padStart(4, "0")] =
          { recordId: op.recordId, choice: op.choice, createdAt: 0 };
      }
    });
    const count = Object.keys(entries).length;
    /* 先写新键，写成功了才删旧数组，中途失败也不会丢操作 */
    if (count && !(await S.storageSet(entries))) return;
    await S.storageRemove(K.LEGACY_OPERATIONS);
    if (count) console.log(`[Caspio Assistant] 已迁移旧版待提交操作 ${count} 条`);
  };

  /**
   * 保存运行时发现的可编辑字段表。
   * @param {string} dataPageId
   * @param {string[]} fields
   */
  store.saveDiscoveredFields = function saveDiscoveredFields(dataPageId, fields) {
    store.fieldsMap = { ...store.fieldsMap, [dataPageId]: fields };
    S.storageSet({ [K.FIELDS_MAP]: store.fieldsMap });
  };

  CA.store = store;

  /* ====== 不受后台标签页降速影响的计时 ====== */

  /**
   * 等待指定时间。
   *
   * Caspio 标签页在审阅期间一直在后台。Chrome 会把后台页面的定时器限制为每秒最多一次，
   * 隐藏超过 5 分钟后连续的定时器甚至被压到每分钟一次——“2 秒后重试”可能变成一分钟后才重试。
   * 因此同时用两种方式计时，谁先到算谁：
   * - 本地 setTimeout：页面在前台时准时；
   * - 请 Service Worker 代为计时（它的定时器不降速）：页面在后台时由它保证准时。
   * Service Worker 单次最长计时 25 秒，更长的等待在这里分段请求。
   *
   * @param {number} ms - 等待毫秒数
   * @returns {Promise<void>} 永不 reject
   */
  CA.sleep = function sleep(ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(localTimer);
        resolve();
      };
      const localTimer = setTimeout(finish, ms);
      (async () => {
        let remaining = ms;
        while (remaining > 0 && !done) {
          const chunk = Math.min(remaining, 20000);
          const answered = await S.sendMessage({ action: "sleep", ms: chunk });
          if (!answered) return; /* Service Worker 不可用：交给本地定时器 */
          remaining -= chunk;
        }
        finish();
      })();
    });
  };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
