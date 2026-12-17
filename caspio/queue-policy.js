/**
 * 提交队列的调度规则与故障策略（纯逻辑）
 *
 * 本文件不访问 DOM、不调用 chrome API，所有输入都由调用方传入，因此可以在 Node 下直接单元测试
 * （见 tests/unit/queue-policy.test.js）。caspio/scheduler.js 负责把它接到真实的页面与网络上。
 *
 * ====== 要解决的问题（均来自真实故障） ======
 *
 * 1. 系统性故障会逐条判失败。
 *    2026-10-22 的审核日志里第 29~32 条连续 Failed，每条都试满 3 次；2026-11-03 的 WAF 事故里
 *    令牌过期后连续 18 条 Failed。原因是旧版把每条操作当成独立事件：AJAX 两次、UI 一次，
 *    都失败就判 Failed 并删除操作键，然后对下一条重复同样的过程。v1.6.0 只为 WAF 这一种原因加了暂停，
 *    会话过期、断网、休眠唤醒等其他系统性原因仍会逐条烧光。
 *    → 现在的做法：失败先分类。只和这条记录有关的直接判 Failed；其余的保留为 Pending 并暂停队列，
 *      按退避间隔拿一条操作出来“探测”，探测成功就恢复。
 *
 * 2. 一次失败就永久降速。
 *    旧版的 ajaxDegraded 一旦置位，整个页面生命周期内都改为串行（并发 1）。偶发的一次超时、
 *    甚至“记录不在当前页”这种与并发毫无关系的失败都会触发。
 *    → 现在连续成功若干轮后恢复并发。
 *
 * ====== 名词 ======
 * - 一“轮”：对一条操作的一次完整尝试（AJAX 最多两次 + 必要时 UI 一次），由 scheduler 的 runOperation 完成。
 * - 定案：把操作最终判为 Failed 并从队列移除。
 */
(function (root, factory) {
  const shared = root.CaspioShared || (typeof require === "function" ? require("../shared/common.js") : null);
  const api = factory(shared);
  root.CaspioQueuePolicy = api;
  if (typeof module === "object" && module && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : self, function (S) {
  "use strict";

  const F = S.FAILURE;

  /**
   * 从待执行操作中选出本次可以启动的操作。
   *
   * 选取规则：
   * - pending 已按键名排序（即创建先后，FIFO），按此顺序遍历；
   * - 跳过已在提交中的操作；
   * - 同一 recordId 若已有操作在提交中、或有更早的操作排在前面，则后面的本次不启动。
   *   这保证同一记录的多次审批严格按先后顺序落库（最后一次选择生效），不会并发写同一行；
   * - 最多启动 (limit - 已在提交中的数量) 条。
   *
   * @param {Array<{key:string, recordId:string}>} pending - 待执行操作（FIFO 顺序）
   * @param {Map<string,string>} inFlight - 提交中的操作：键 → recordId
   * @param {number} limit - 并发上限
   * @param {(op: {key:string}) => number} [rank] - 可选的排序权重（越小越优先，相同则保持 FIFO）。
   *   探测时用它优先挑“失败轮数最少”的操作，避免总拿同一条可能本身有问题的记录去探测。
   * @returns {Array<{key:string, recordId:string}>} 本次应启动的操作
   */
  function pickRunnable(pending, inFlight, limit, rank) {
    const slots = Math.max(0, limit - inFlight.size);
    if (!slots) return [];

    const blockedRecords = new Set(inFlight.values());
    let candidates = [];
    for (const op of pending) {
      if (inFlight.has(op.key)) continue;
      if (blockedRecords.has(op.recordId)) continue;
      blockedRecords.add(op.recordId);
      candidates.push(op);
    }

    if (typeof rank === "function") {
      /* 稳定排序：权重相同的保持原有的 FIFO 顺序 */
      candidates = candidates
        .map((op, i) => ({ op, i, r: rank(op) }))
        .sort((a, b) => (a.r - b.r) || (a.i - b.i))
        .map((x) => x.op);
    }
    return candidates.slice(0, slots);
  }

  /**
   * 按 HTTP 状态码给失败分类。
   * 408 / 425 / 429 / 5xx 属于“稍后重试很可能成功”的瞬时故障；其余（401、403、404 等）视为 Caspio 侧异常。
   *
   * @param {number} status
   * @returns {string} FAILURE.TRANSIENT 或 FAILURE.SYSTEM
   */
  function classifyHttpStatus(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500 ? F.TRANSIENT : F.SYSTEM;
  }

  /**
   * 创建故障策略对象。一个 Caspio 页面一个实例，状态只存在于内存中（页面刷新后重置）。
   *
   * 状态说明：
   * - pause：null 表示正常运行；否则 { reason, detail, manual, since, probes, nextProbeAt }。
   *     manual=false（自动暂停，reason 为 "network" 或 "caspio"）：到 nextProbeAt 时放行一条操作作为探测；
   *     manual=true（手动暂停，reason 为 "waf" 或 "no-table"）：不自动探测，等外部条件满足后调用 resume。
   * - failures：每条尚未定案的失败操作的记录 { rounds, proven, epoch }。
   *     rounds 已失败的轮数；proven 其中有多少轮是在“别的操作成功之后”失败的（证明系统是通的，
   *     问题出在这条记录自己身上）；epoch 上次失败时的成功计数，用来判断 proven。
   * - streak：自上次成功以来失败过且尚未定案的不同操作。有两条以上说明不是单条记录的问题。
   * - loneFails：自上次成功以来，被“孤证规则”定案为 Failed 的操作数（见 onFailure）。
   *
   * @param {Object} [options]
   * @param {number} [options.maxConcurrency=3] - 正常情况下的并发上限
   * @param {number} [options.restoreAfterSuccesses=5] - 降为串行后，连续成功多少轮恢复并发
   * @param {number} [options.maxSystemRounds=3] - 孤证规则：只有这一条在失败时，SYSTEM 类失败最多重试几轮
   * @param {number} [options.provenSystemRounds=1] - SYSTEM 类失败被“证明”是记录自身问题几次后定案
   * @param {number} [options.provenTransientRounds=3] - TRANSIENT 类失败被证明几次后定案
   * @param {number[]} [options.backoffMs] - 探测退避间隔（毫秒），用完后一直用最后一个
   * @returns {Object} 策略对象
   */
  function createFailurePolicy(options) {
    const opts = Object.assign({
      maxConcurrency: 3,
      restoreAfterSuccesses: 5,
      maxSystemRounds: 3,
      provenSystemRounds: 1,
      provenTransientRounds: 3,
      backoffMs: [2000, 5000, 15000, 30000, 60000]
    }, options || {});

    let successEpoch = 0;
    const failures = new Map();
    const streak = new Set();
    let loneFails = 0;
    let pause = null;
    let degradedLeft = 0;

    /** 把一条操作从失败跟踪中移除；若它是造成自动暂停的唯一原因，同时解除暂停。 */
    function settle(opKey) {
      failures.delete(opKey);
      streak.delete(opKey);
      if (pause && !pause.manual && streak.size === 0) pause = null;
    }

    return {
      /**
       * 一轮提交成功。清空连续失败记录、解除自动暂停，并向“恢复并发”推进一步。
       * 其他操作的失败记录（rounds / epoch）保留：它们之后若再失败，就能据此判定为记录自身的问题。
       *
       * @param {string} opKey - 操作键
       */
      onSuccess(opKey) {
        successEpoch += 1;
        failures.delete(opKey);
        streak.clear();
        loneFails = 0;
        if (pause && !pause.manual) pause = null;
        if (degradedLeft > 0) degradedLeft -= 1;
      },

      /**
       * 一轮提交失败，决定这条操作的去向。
       *
       * 判定顺序：
       * 1. RECORD 类：只和这条记录有关 → 定案，不影响队列。
       * 2. “被证明”规则：这条操作上次失败之后，有别的操作成功过，现在它又失败了。系统明明是通的，
       *    说明问题在它自己。SYSTEM 类被证明 1 次即定案；TRANSIENT 类（超时、断网）更可能是巧合，
       *    要被证明 3 次才定案。
       * 3. “孤证”规则：SYSTEM 类失败、只有它一条在失败、并且自上次成功以来还没有别的操作被这条规则定案，
       *    那么重试满 maxSystemRounds 轮后定案——避免一条有问题的记录永远挂在队列里。
       *    “还没有别的操作被这条规则定案”这个条件很重要：审批人节奏慢时队列里通常只有一条操作，
       *    若没有这个条件，一次真正的系统故障仍会把操作一条接一条地判 Failed（只是每条慢一点）。
       *    有了它，一次故障最多定案一条，之后的操作都保留为 Pending 直到恢复。
       * 4. 其余情况：保留操作，进入（或延长）自动暂停，按退避间隔安排下一次探测。
       *    TRANSIENT 类永远不会被规则 3 定案——断网多久，操作就保留多久。
       *
       * @param {string} opKey - 操作键
       * @param {string} kind - 失败分类（FAILURE.*）
       * @param {string} detail - 失败原因（英文，显示在状态条的提示里）
       * @param {number} now - 当前毫秒时间戳
       * @returns {"fail"|"retry"} "fail"=定案为 Failed；"retry"=保留为 Pending 等待重试
       */
      onFailure(opKey, kind, detail, now) {
        if (kind === F.RECORD) {
          settle(opKey);
          return "fail";
        }

        const rec = failures.get(opKey) || { rounds: 0, proven: 0, epoch: successEpoch };
        if (rec.rounds > 0 && successEpoch > rec.epoch) rec.proven += 1;
        rec.rounds += 1;
        rec.epoch = successEpoch;

        const provenLimit = kind === F.TRANSIENT ? opts.provenTransientRounds : opts.provenSystemRounds;
        if (rec.proven >= provenLimit) {
          settle(opKey);
          return "fail";
        }

        let othersFailing = false;
        for (const k of streak) {
          if (k !== opKey) { othersFailing = true; break; }
        }
        if (kind === F.SYSTEM && rec.rounds >= opts.maxSystemRounds && !othersFailing && loneFails === 0) {
          loneFails += 1;
          settle(opKey);
          return "fail";
        }

        failures.set(opKey, rec);
        streak.add(opKey);

        /* 手动暂停（WAF / 等待结果表）期间不改写暂停状态，它们有各自的恢复条件 */
        if (!(pause && pause.manual)) {
          const probes = pause ? pause.probes + 1 : 0;
          const delay = opts.backoffMs[Math.min(probes, opts.backoffMs.length - 1)];
          pause = {
            reason: kind === F.TRANSIENT ? "network" : "caspio",
            detail: detail || "",
            manual: false,
            since: pause ? pause.since : now,
            probes,
            nextProbeAt: now + delay
          };
        }
        return "retry";
      },

      /**
       * 记录一次 AJAX 尝试失败：把并发降为 1，连续成功 restoreAfterSuccesses 轮后恢复。
       * 并发本身可能就是失败原因（服务器不接受并发、会话冲突），所以先降下来。
       * 调用方只应对“可能与并发有关”的失败调用它；WAF 质询、记录不在当前页等情况不应调用。
       */
      noteAjaxFailure() {
        degradedLeft = opts.restoreAfterSuccesses;
      },

      /**
       * 当前允许的 AJAX 并发数。
       * @returns {number}
       */
      concurrency() {
        return degradedLeft > 0 ? 1 : opts.maxConcurrency;
      },

      /**
       * 当前是否允许启动新的提交。
       *
       * @param {number} now - 当前毫秒时间戳
       * @returns {{mode:"run"}|{mode:"probe"}|{mode:"wait", ms:number}|{mode:"hold", reason:string}}
       *   run=正常运行；probe=暂停中但到了探测时间，只放行一条；wait=暂停中，还需等待 ms 毫秒；
       *   hold=手动暂停，等待外部条件（用户刷新页面、结果表出现）。
       */
      gate(now) {
        if (!pause) return { mode: "run" };
        if (pause.manual) return { mode: "hold", reason: pause.reason };
        if (now >= pause.nextProbeAt) return { mode: "probe" };
        return { mode: "wait", ms: pause.nextProbeAt - now };
      },

      /**
       * 进入手动暂停（覆盖已有的自动暂停）。
       * @param {string} reason - "waf"（需要用户刷新页面过安全检查）或 "no-table"（页面上还没有结果表）
       * @param {string} detail - 附加说明
       * @param {number} now - 当前毫秒时间戳
       */
      pauseManual(reason, detail, now) {
        if (pause && pause.manual && pause.reason === reason) return;
        pause = { reason, detail: detail || "", manual: true, since: now, probes: 0, nextProbeAt: Infinity };
      },

      /**
       * 解除暂停。
       * @param {string} [reason] - 只在当前暂停原因与之相同时才解除；省略则无条件解除
       * @returns {boolean} 是否确实解除了暂停
       */
      resume(reason) {
        if (!pause) return false;
        if (reason && pause.reason !== reason) return false;
        pause = null;
        return true;
      },

      /**
       * 让自动暂停立即进入探测（浏览器报告网络恢复、或用户点了 “Try again” 时调用），并重置退避。
       */
      probeNow() {
        if (pause && !pause.manual) {
          pause.nextProbeAt = 0;
          pause.probes = 0;
        }
      },

      /**
       * 当前是否因指定原因暂停。
       * @param {string} reason
       * @returns {boolean}
       */
      pausedFor(reason) {
        return !!pause && pause.reason === reason;
      },

      /**
       * 某条操作已经失败的轮数（未失败过为 0）。探测时用它做排序权重。
       * @param {string} opKey
       * @returns {number}
       */
      roundsOf(opKey) {
        const rec = failures.get(opKey);
        return rec ? rec.rounds : 0;
      },

      /**
       * 当前暂停状态的只读副本，供状态条显示。
       * @returns {{reason:string, detail:string, manual:boolean, since:number, probes:number, nextProbeAt:number}|null}
       */
      pauseInfo() {
        return pause ? Object.assign({}, pause) : null;
      }
    };
  }

  return { pickRunnable, classifyHttpStatus, createFailurePolicy };
});
