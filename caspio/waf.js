/**
 * Caspio 内容脚本 · AWS WAF 安全质询的静默恢复
 *
 * 背景（2026-11-03 真实故障）：Caspio 的负载均衡前面挂着 AWS WAF。浏览器在整页加载时通过
 * 质询页获得 aws-waf-token cookie，令牌有有效期；过期（或触发频率规则）后，所有 fetch/XHR
 * 都会被 WAF 拦截，返回 HTTP 202、空响应体、响应头 x-amzn-waf-action: challenge。
 * 这种空响应对 XHR 而言无法“解题”，只有一次 text/html 的页面导航才能运行质询脚本、换取新令牌。
 *
 * 处理策略：
 * 1. AJAX 引擎识别 WAF 响应头，返回带 waf 标记的失败；
 * 2. 遇到 challenge 时，用隐藏 iframe 导航到同一 DataPage，让质询脚本在 iframe 里静默运行、
 *    刷新同域 cookie，然后重试原操作——无需用户干预；
 * 3. 静默恢复失败（或是需要人工的 captcha、或恢复后很快又被拦）时，暂停队列：操作保留在待提交
 *    队列中、不判定 Failed，状态条提示用户刷新页面；刷新后页面导航会完成质询，队列自动续传。
 *
 * v2.0.0：“暂停”不再是本文件私有的一个布尔变量，而是调度器故障策略里的一种手动暂停（原因 "waf"），
 * 与断网、Caspio 异常等其他暂停原因共用同一套机制与状态条展示。
 */
(function (CA) {
  "use strict";

  /** 进行中的静默恢复（单飞：并发的多条操作同时遇到质询时共享同一次恢复）。 */
  let recovery = null;

  /** 上次静默恢复完成的时间戳；用于冷却，防止“恢复 → 又被拦 → 再恢复”的死循环。 */
  let lastRecoveryAt = 0;

  /** 冷却时间：恢复后 60 秒内再次被拦，说明静默恢复无效，转为提示用户刷新。 */
  const RECOVERY_COOLDOWN_MS = 60 * 1000;

  /** 隐藏 iframe 完成质询的超时；质询通常 1~3 秒，25 秒足够宽松。 */
  const IFRAME_TIMEOUT_MS = 25 * 1000;

  /**
   * 遇到 WAF 拦截时尝试静默恢复（刷新 aws-waf-token）。
   *
   * 单飞：多条并发提交同时被拦时，只启动一次 iframe 恢复，其余等待同一结果。
   * 以下情况不尝试静默恢复，直接暂停队列并提示用户刷新页面：
   * - 已处于 WAF 暂停状态；
   * - 动作不是 challenge（如 captcha 需要人工答题，隐藏 iframe 解不了）；
   * - 距上次恢复不足冷却时间（说明恢复无效，继续尝试只会死循环）。
   *
   * @param {string} action - x-amzn-waf-action 响应头的值（challenge / captcha / …）
   * @returns {Promise<boolean>} true=令牌已刷新，可重试；false=已暂停队列
   */
  async function recover(action) {
    const policy = CA.scheduler.policy;
    if (policy.pausedFor("waf")) return false;
    if (recovery) return recovery;
    if (String(action).toLowerCase() !== "challenge" || Date.now() - lastRecoveryAt < RECOVERY_COOLDOWN_MS) {
      block(action);
      return false;
    }
    recovery = (async () => {
      console.warn(`[Caspio Assistant][WAF] 请求被 AWS WAF 质询 (${action})，尝试用隐藏 iframe 静默刷新令牌…`);
      CA.statusBar.refresh();
      const ctx = CA.state.ajaxCtx;
      const endpoint = (ctx && ctx.endpoint) || location.href.split("#")[0];
      const ok = await solveChallengeInIframe(endpoint);
      lastRecoveryAt = Date.now();
      if (ok) console.log("[Caspio Assistant][WAF] ✅ 质询已通过，继续提交");
      else block(action);
      return ok;
    })().finally(() => {
      recovery = null;
      CA.statusBar.refresh();
    });
    return recovery;
  }

  /**
   * 进入 WAF 暂停状态：调度器停止启动新提交，状态条提示用户刷新页面。
   * @param {string} action - WAF 动作，仅用于日志与提示
   */
  function block(action) {
    const policy = CA.scheduler.policy;
    if (policy.pausedFor("waf")) return;
    policy.pauseManual("waf", String(action || ""), Date.now());
    console.warn(`[Caspio Assistant][WAF] 静默恢复不可用 (${action})，已暂停提交队列，等待用户刷新页面`);
    CA.statusBar.refresh();
  }

  /**
   * 用户点了 “Try again”：清除冷却，使下一次遇到质询时可以再做一次静默恢复。
   * 解除暂停与唤醒调度器由调用方（状态条）统一处理。
   */
  function resetCooldown() {
    lastRecoveryAt = 0;
  }

  /**
   * 读取 aws-waf-token cookie 的当前值（该 cookie 由质询脚本通过 JS 写入，通常可读）。
   * @returns {string} 不存在或不可读时返回空串
   */
  function readTokenCookie() {
    const m = document.cookie.match(/(?:^|;\s*)aws-waf-token=([^;]*)/);
    return m ? m[1] : "";
  }

  /**
   * 在隐藏的同源 iframe 中导航到 DataPage，让 AWS WAF 的质询页运行并刷新同域 cookie。
   *
   * 原理：WAF 对 fetch 只返回空的 202；而对 Accept: text/html 的页面导航会返回质询页，
   * 质询脚本（静默计算，无需用户操作）完成后写入新的 aws-waf-token 并重新加载页面。
   * iframe 与本页同源，cookie 共享，质询通过后本页的 fetch 即可恢复。
   * 本扩展的内容脚本未开启 all_frames，不会注入到该 iframe 中，不会产生第二个提交队列。
   *
   * 成功判定（任一满足）：
   * - aws-waf-token cookie 的值发生了变化；
   * - iframe 加载完成且页面中不含质询脚本特征（说明已拿到真实 DataPage）。
   * 判定为成功后立即移除 iframe（同时停止其中 Caspio 页面的脚本）。
   * 若质询页特征识别不准而提前判定成功，调用方的重试会再次被拦，冷却机制会转为提示用户刷新。
   *
   * 轮询与超时用 CA.sleep：它们是“定时器回调里再设定时器”的链式定时器，本页面又通常在后台，
   * 用本地 setInterval 会被 Chrome 压到每分钟触发一次，恢复就要白等一分钟。
   *
   * @param {string} url - 要导航的 DataPage 地址
   * @returns {Promise<boolean>} 是否在超时前完成质询
   */
  function solveChallengeInIframe(url) {
    return new Promise((resolve) => {
      const tokenBefore = readTokenCookie();
      const iframe = document.createElement("iframe");
      /* 不用 display:none / visibility:hidden：部分质询脚本在不可见文档中可能不运行，故放到视口外 */
      iframe.style.cssText = "position:fixed;left:-10000px;top:-10000px;width:400px;height:300px;border:0;opacity:0;pointer-events:none;";
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;

      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        iframe.remove();
        resolve(ok);
      };
      const tokenChanged = () => {
        const now = readTokenCookie();
        return !!now && now !== tokenBefore;
      };

      CA.sleep(IFRAME_TIMEOUT_MS).then(() => finish(tokenChanged()));
      /* cookie 可能在质询页重载前就已写入，轮询它比只等 load 事件更快 */
      (async () => {
        while (!done) {
          await CA.sleep(500);
          if (!done && tokenChanged()) finish(true);
        }
      })();

      iframe.addEventListener("load", () => {
        if (done) return;
        if (tokenChanged()) { finish(true); return; }
        let html = "";
        try {
          html = iframe.contentDocument && iframe.contentDocument.documentElement
            ? iframe.contentDocument.documentElement.innerHTML : "";
        } catch (e) {
          return; /* 读不到文档（理论上同源不会发生），等 cookie 变化或超时 */
        }
        if (!html) return;
        /* 仍是质询页：等它的脚本跑完后自动重载 */
        if (/AwsWafIntegration|awswaf|challenge\.js|captcha\.js/i.test(html)) return;
        finish(true);
      });
      iframe.src = url;
      document.body.appendChild(iframe);
    });
  }

  CA.waf = {
    recover,
    resetCooldown,
    /** 是否正在进行静默恢复（状态条据此显示 “Re-verifying with Caspio…”）。 */
    isRecovering: () => !!recovery
  };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {});
