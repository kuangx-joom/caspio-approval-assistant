/**
 * Caspio 内容脚本 · 调度器与单条操作的提交流程
 *
 * 调度器是“按需补位”的：每当有新操作写入（storage.onChanged）、某条提交完成、或暂停后到了探测时间，
 * 都会调用一次 processQueue，把空出来的并发名额补上。它的全部输入都在内存里
 * （storage 镜像、故障策略、页面 DOM），所以是一个同步函数，没有重入问题，也不读取 storage。
 *
 * 两档提交引擎：
 * - 档位 2（首选）AJAX 直连：最多同时提交 AJAX_CONCURRENCY 条不同记录；
 * - 档位 1（回退）UI 模拟：需要独占页面 DOM，只能串行。
 *
 * 失败处理由 caspio/queue-policy.js 的故障策略决定（详见该文件开头的说明）：
 * 只和某条记录有关的失败直接判 Failed；其余失败保留操作、暂停队列、按退避间隔探测，恢复后继续。
 */
(function (CA, S, QP) {
  "use strict";

  const F = S.FAILURE;

  /**
   * AJAX 档位的最大并发提交数。
   *
   * 取 3 的理由：UpdateRow 在服务器端约 1.3s，3 路并发即可让有效吞吐降到每条约 0.6s，
   * 足以跟上绝大多数审批人的判断速度；再往上加，对 Caspio 服务器压力增大而边际收益有限。
   * 若 Caspio 服务器对同一会话的请求串行处理，并发只是不提速，不会出错。
   */
  const AJAX_CONCURRENCY = 3;

  /** 故障策略：暂停 / 探测 / 并发升降。状态只存在于本页面内存中。 */
  const policy = QP.createFailurePolicy({ maxConcurrency: AJAX_CONCURRENCY });

  /** 正在提交中的操作：键 → recordId。用于控制并发数，并保证同一记录的操作不会同时提交。 */
  const inFlight = new Map();

  /**
   * 本页面生命周期内已经处理完（成功或判定失败）的操作键。
   * 操作键的删除要经过 storage 再通过 onChanged 回到镜像，中间有一小段时间镜像里还留着它；
   * 用这个集合防止同一操作在这段时间内被再次调度。
   */
  const completedKeys = new Set();

  /**
   * 每条操作在之前各轮里的失败原因（键 → 原因列表）。
   * 一条操作可能经过多轮才成功（暂停、探测、恢复），最终写日志时要把之前各轮的原因一并记下
   * （“Recovered after: …”），否则事后看日志只知道它成功了，不知道中间出过什么问题。
   * 只保留最近若干条，避免长时间故障时无限增长。
   */
  const errorHistory = new Map();
  const ERROR_HISTORY_LIMIT = 6;

  /** 已安排的探测定时器的到期时间（0 表示没有），避免重复安排。 */
  let probeArmedFor = 0;

  /** 正在等待结果表出现的 Promise（null 表示没有在等）。 */
  let tableWatch = null;

  /**
   * 归属于本页面、尚未处理完的操作（FIFO 顺序），并顺带更新 CA.state.pendingCount。
   * @returns {Array<{key:string, recordId:string, choice:string, sessionId?:string, logKey?:string}>}
   */
  function pendingOps() {
    const pending = CA.store.pendingMine().filter((op) => !completedKeys.has(op.key));
    CA.state.pendingCount = pending.length;
    return pending;
  }

  /**
   * 调度：在并发上限与暂停状态允许的范围内，为尚未开始的操作启动提交。
   * 可以随意多次调用，多余的调用什么也不做。
   */
  function processQueue() {
    if (!S.isExtensionContextValid() || !CA.state.ready) return;
    try {
      const pending = pendingOps();

      if (!pending.length) {
        if (!inFlight.size) {
          /* 队列清空：下一轮重新提取页面上下文，避免令牌随页面状态变化而过期；
           * 并检查是否有已结束且已全部处理完的审阅会话需要自动导出日志 */
          if (CA.state.ajaxCtx !== undefined) console.log("[Caspio Assistant] 队列已清空");
          CA.state.ajaxCtx = undefined;
          CA.statusBar.maybeExportFinishedSessions();
        }
        return;
      }

      /* 页面上还没有结果表（刚加载完、或停在检索表单上）：操作留在队列里，表格出现后自动继续。
       * 旧版在页面加载 400ms 后就开始处理，表格还没渲染出来时会把操作误判为“记录不在当前页”而失败。 */
      if (tableWatch) return; /* 表格刚出现、还在等它稳定下来；稳定后 holdForResultsTable 会再次调度 */
      if (!CA.dom.hasResultsTable()) {
        holdForResultsTable();
        return;
      }

      const gate = policy.gate(Date.now());
      if (gate.mode === "hold") return;          /* WAF 暂停：等用户刷新页面或点 Try again */
      if (gate.mode === "wait") {                /* 自动暂停：到探测时间再来 */
        armProbeTimer(gate.ms);
        return;
      }

      const cfg = CA.config.getCurrentConfig();
      const ajaxCfg = CA.ajax.getAjaxConfig(cfg);
      if (ajaxCfg && CA.state.ajaxCtx === undefined) {
        CA.state.ajaxCtx = CA.ajax.extractPageContext(cfg); /* 提取失败返回 null，本轮清空前不再重试 */
      }
      const useAjax = !!(ajaxCfg && CA.state.ajaxCtx);

      /* 探测时只放行一条，并优先选失败轮数最少的操作：如果问题出在某条记录自己身上，
       * 换一条来探测才能看出系统其实是通的。UI 模拟需要独占页面 DOM，只能串行。 */
      const probing = gate.mode === "probe";
      const limit = probing ? 1 : (useAjax ? policy.concurrency() : 1);
      const picked = QP.pickRunnable(pending, inFlight, limit, probing ? (op) => policy.roundsOf(op.key) : null);

      for (const op of picked) {
        inFlight.set(op.key, op.recordId);
        runOperation(op, cfg, useAjax ? ajaxCfg : null).finally(() => {
          inFlight.delete(op.key);
          processQueue(); /* 名额空出，补位 */
        });
      }
    } catch (error) {
      console.error("[Caspio Assistant] 调度异常:", error);
    } finally {
      CA.statusBar.refresh();
    }
  }

  /**
   * 进入“等待结果表”的暂停，并在表格出现且稳定后自动恢复。
   */
  function holdForResultsTable() {
    policy.pauseManual("no-table", "", Date.now());
    if (tableWatch) return;
    console.log("[Caspio Assistant] 页面上还没有结果表，待提交操作暂缓处理");
    tableWatch = CA.dom.waitForResultsTableSettled().then(() => {
      tableWatch = null;
      policy.resume("no-table");
      CA.state.ajaxCtx = undefined; /* 表格是新渲染的，令牌与行序号都要重新提取 */
      processQueue();
    });
  }

  /**
   * 安排一次“到点探测”。同一到期时间只安排一次；用 CA.sleep 计时，页面在后台时也准时。
   * @param {number} ms - 距探测时间的毫秒数
   */
  function armProbeTimer(ms) {
    const now = Date.now();
    const due = now + ms;
    if (probeArmedFor > now && probeArmedFor <= due + 50) return;
    probeArmedFor = due;
    CA.sleep(ms + 20).then(() => {
      if (probeArmedFor === due) probeArmedFor = 0;
      processQueue();
    });
  }

  /**
   * 立即重试（状态条的 “Try again”、浏览器报告网络恢复时调用）。
   * WAF 暂停：解除暂停并清除冷却；自动暂停：立即进入探测。
   */
  function retryNow() {
    if (policy.pausedFor("waf")) {
      CA.waf.resetCooldown();
      policy.resume("waf");
    } else {
      policy.probeNow();
    }
    processQueue();
  }

  /**
   * AJAX 失败后是否值得换 UI 引擎再试。
   * - 没有 AJAX 结果（AJAX 不可用）：UI 是唯一途径；
   * - SYSTEM 类失败（返回了非预期内容、按行序号取到了别的记录、保存后的值对不上）：
   *   UI 引擎直接点击真实的行，是一条独立的路径，可能成功；
   * - RECORD 类（记录不在当前页）与 TRANSIENT 类（断网、超时）：UI 引擎同样会失败，
   *   还要白等 10 秒编辑框超时，所以不试。
   *
   * @param {Object|null} result - 最近一次 AJAX 结果
   * @returns {boolean}
   */
  function shouldTryUi(result) {
    return !result || result.kind === F.SYSTEM;
  }

  /**
   * UI 引擎互斥锁：UI 模拟要点击 Edit、操作下拉框、点击 Update，两条同时进行会互相干扰。
   * AJAX 并发时若有多条同时回退到 UI，在此排队串行执行。
   */
  let uiLock = Promise.resolve();
  function withUiLock(fn) {
    const run = uiLock.then(fn, fn);
    uiLock = run.catch(() => {});
    return run;
  }

  /**
   * 对单条操作执行一轮提交，并根据结果更新审核日志、表格行标记与队列状态。
   *
   * 一轮的尝试顺序（审批写入是幂等的，重复写同一值无害，因此每一步失败都可以安全重试）：
   * 0. 预检：审批值必须是本 DataPage 的合法选项；记录必须在当前页面上。不满足直接判 Failed；
   * 1. AJAX 直连，最多两次（提交后用服务器返回的行数据核对审批值，核对不上视为失败）。
   *    第一次失败后把并发降为 1（并发本身可能就是失败原因）；遇到 WAF 质询先静默恢复再重试；
   * 2. 必要时改用 UI 模拟（见 shouldTryUi）。
   *
   * 一轮结束后的三种去向：
   * - 成功 → 日志 Saved，标记表格行，删除操作键；
   * - 定案失败 → 日志 Failed，标记表格行，删除操作键，用户可在状态条点 “Retry failed”；
   * - 保留重试 → 日志仍为 Pending（Error 列注明原因），操作键保留，队列暂停并按退避间隔探测。
   *   WAF 静默恢复失败也属于这一类，只是它等的是用户刷新页面而不是自动探测。
   *
   * @param {{key:string, recordId:string, choice:string, logKey?:string}} op - 操作
   * @param {Object} cfg - DataPage 配置
   * @param {Object|null} ajaxCfg - 生效的 AJAX 元数据；null 表示直接走 UI
   * @returns {Promise<void>} 永不 reject
   */
  async function runOperation(op, cfg, ajaxCfg) {
    console.log(`[Caspio Assistant] 处理操作: recordId=${op.recordId}, choice=${op.choice}`);
    let attempts = 0;
    /* 每次尝试的失败原因都保留（“AJAX #1: … | AJAX #2: … | UI: …”），只记最后一次会把根因盖掉 */
    const errors = [];
    let result = null;
    let method = "";
    /* true 表示被 WAF 拦截且静默恢复失败：本条不判定失败，留在队列里等页面刷新后续传 */
    let wafHold = false;

    try {
      if (!CA.config.isValidChoice(cfg, op.choice)) {
        /* 只可能出现在 v1.x 遗留的操作或配置被改动之后；绝不能把不属于本页面的值写进审批字段 */
        result = { ok: false, kind: F.RECORD, reason: `"${op.choice}" is not an approval option of this Caspio page` };
        errors.push(result.reason);
      } else if (!CA.dom.findEditLinkByRecordId(op.recordId)) {
        result = { ok: false, kind: F.RECORD, reason: "Record not found on the current Caspio page (it may have been filtered out or the page was reloaded)" };
        errors.push(result.reason);
      } else {
        /* ---- 档位 2：AJAX 直连（必要时重试一次） ---- */
        if (ajaxCfg && CA.state.ajaxCtx) {
          for (let i = 0; i < 2; i++) {
            attempts++;
            method = "AJAX";
            result = await CA.ajax.submit(CA.state.ajaxCtx, ajaxCfg, op);
            if (result.ok) break;
            errors.push(`AJAX #${i + 1}: ${result.reason}`);
            console.warn(`[Caspio Assistant][AJAX] recordId=${op.recordId} 第 ${attempts} 次提交失败: ${result.reason}`);
            if (result.waf) {
              /* WAF 质询：重试和 UI 回退都会被同样拦截（Caspio 自身请求也走同一个 WAF），
               * 所以先刷新令牌；成功则进入下一次尝试，失败则暂停。与并发无关，不降并发。 */
              if (!(await CA.waf.recover(result.waf))) { wafHold = true; break; }
              continue;
            }
            if (result.kind === F.RECORD) break;
            policy.noteAjaxFailure();
            /* 瞬时故障：稍等一下再试第二次，给网络抖动一点恢复时间 */
            if (result.kind === F.TRANSIENT && i === 0) await CA.sleep(1000);
          }
        }

        /* ---- 档位 1：UI 模拟；用互斥锁保证同一时刻只有一条在操作 DOM ---- */
        if (!wafHold && !(result && result.ok) && shouldTryUi(result)) {
          attempts++;
          method = "UI";
          result = await withUiLock(() => CA.ui.submit(cfg, op));
          if (!result.ok) errors.push(`UI: ${result.reason}`);
        }
      }
    } catch (error) {
      console.error("[Caspio Assistant] 提交操作异常:", error);
      result = { ok: false, kind: F.SYSTEM, reason: "Unexpected error: " + (error && error.message ? error.message : error) };
      errors.push(result.reason);
    }

    /* 本轮的原因，以及连同之前各轮在内的全部原因 */
    const errorText = errors.join(" | ") || "Unknown error";
    const allErrors = (errorHistory.get(op.key) || []).concat(errors).slice(-ERROR_HISTORY_LIMIT);
    const allErrorText = allErrors.join(" | ") || "Unknown error";

    try {
      /* ---- WAF 暂停：保留操作键，不判定 Failed ---- */
      if (wafHold) {
        await CA.store.updateLog(op.logKey, {
          status: "Pending",
          method,
          addAttempts: attempts,
          error: "Paused by Caspio security check; will resume after the Caspio page is reloaded. " + errorText
        });
        console.warn(`[Caspio Assistant][WAF] recordId=${op.recordId} 已暂停，等待页面刷新后续传`);
        return;
      }

      /* ---- 成功 ---- */
      if (result && result.ok) {
        policy.onSuccess(op.key);
        const savedValue = result.savedValue != null && result.savedValue !== "" ? result.savedValue : op.choice;
        await CA.store.updateLog(op.logKey, {
          status: "Saved",
          method,
          addAttempts: attempts,
          savedAt: Date.now(),
          savedValue: result.savedValue != null ? result.savedValue : "",
          company: result.company || "",
          /* 成功前若有失败尝试（含之前各轮），保留其原因（Status 仍为 Saved），便于分析重试规律 */
          error: allErrors.length ? "Recovered after: " + allErrorText : ""
        });
        CA.dom.markRow(op.recordId, cfg, "saved", savedValue);
        await finalize(op);
        return;
      }

      /* ---- 失败：由故障策略决定定案还是保留 ----
       * final 表示操作键已被 UI 引擎删除（已经点过 Update），无法再自动重试，只能定案；
       * 此时按 RECORD 类上报，让策略把这条操作从失败跟踪里清掉，不让它继续占着暂停状态 */
      const kind = result && result.final ? F.RECORD : ((result && result.kind) || F.SYSTEM);
      const verdict = policy.onFailure(op.key, kind, result ? result.reason : errorText, Date.now());

      if (verdict === "fail") {
        await CA.store.updateLog(op.logKey, { status: "Failed", method, addAttempts: attempts, savedAt: null, error: allErrorText });
        CA.dom.markRow(op.recordId, cfg, "failed", op.choice);
        S.sendMessage({ action: "caspioOperationFailed", recordId: op.recordId, reason: allErrorText });
        await finalize(op);
        return;
      }

      errorHistory.set(op.key, allErrors);
      await CA.store.updateLog(op.logKey, {
        status: "Pending",
        method,
        addAttempts: attempts,
        error: "Not saved yet; it will be retried automatically. " + errorText
      });
      console.warn(`[Caspio Assistant] recordId=${op.recordId} 本轮未成功，已保留在队列中等待重试: ${errorText}`);
    } catch (error) {
      console.error("[Caspio Assistant] 记录提交结果时出错:", error);
    }
  }

  /**
   * 一条操作处理完毕（成功或定案失败）：删除操作键并记入 completedKeys，防止被重复调度。
   * @param {{key:string}} op
   * @returns {Promise<void>}
   */
  async function finalize(op) {
    completedKeys.add(op.key);
    errorHistory.delete(op.key);
    await CA.store.removeOperation(op.key);
  }

  CA.scheduler = { policy, processQueue, pendingOps, retryNow };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared, globalThis.CaspioQueuePolicy);
