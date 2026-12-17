/**
 * Caspio 内容脚本 · 结果表的读取、定位、标记，以及 DOM 等待工具
 *
 * 本文件只和 Caspio 页面的 DOM 打交道，不涉及 storage 与网络。
 */
(function (CA, S) {
  "use strict";

  /** Caspio 结果表每行操作列里的链接（Edit 等）都带这个类名。 */
  const ACTION_LINK = "a.cbResultSetActionsLinks";
  /** 行内的 Edit 链接。 */
  const EDIT_LINK = 'a.cbResultSetActionsLinks[title^="Edit"]';

  /* ====== 表格扫描 ====== */

  /**
   * 页面上是否已经有结果表（至少有一个行操作链接）。
   *
   * Caspio DataPage 的初始 HTML 只是一个加载脚本的空壳，结果表由脚本通过 AJAX 取回后才渲染出来。
   * 页面刚加载完（或正停在检索表单上）时表格并不存在，此时不能把“找不到记录”当成失败。
   *
   * @returns {boolean}
   */
  function hasResultsTable() {
    return !!document.querySelector(ACTION_LINK);
  }

  /**
   * 等待结果表出现并稳定下来（一段时间内 DOM 不再变化）。
   *
   * 只等“出现”不够：表格若是分批插入的，第一行刚出现时后面的记录还不在页面上，
   * 此时去找某条记录会误判为“记录不在当前页”。所以要等 DOM 安静 quietMs 毫秒。
   * 不设超时——结果表一直不出现（例如页面停在检索表单上）就一直等，操作保留在队列里。
   *
   * @param {number} [quietMs=400] - DOM 需要保持不变的时长
   * @returns {Promise<void>} 永不 reject
   */
  function waitForResultsTableSettled(quietMs) {
    const quiet = quietMs || 400;
    return new Promise((resolve) => {
      let lastMutation = Date.now();
      let checking = false;
      let done = false;

      /* 表格出现后，循环等待直到 DOM 安静下来；期间表格又消失则退出循环，等下一次变化再检查 */
      const check = async () => {
        if (checking || done || !hasResultsTable()) return;
        checking = true;
        while (!done) {
          await CA.sleep(quiet);
          if (!hasResultsTable()) break;
          if (Date.now() - lastMutation >= quiet) {
            done = true;
            observer.disconnect();
            resolve();
          }
        }
        checking = false;
      };

      const observer = new MutationObserver(() => {
        lastMutation = Date.now();
        check();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      check();
    });
  }

  /**
   * 扫描所有表格行，提取含外部链接与 Edit 按钮的行。
   * @returns {Array<{targetUrl: string, recordId: string, duplicates?: string, company?: string}>}
   */
  function scanAllRows() {
    const items = [];
    const rows = document.querySelectorAll("tr");

    for (const row of rows) {
      const editLink = row.querySelector(EDIT_LINK);
      if (!editLink) continue;

      /* 取该行第一个指向 Caspio 之外的 http/https 链接作为审阅目标（mailto: 等非网页链接不算） */
      let targetUrl = null;
      for (const a of row.querySelectorAll("a")) {
        targetUrl = S.externalHttpUrl(a.href);
        if (targetUrl) break;
      }
      if (!targetUrl) continue;

      const recordId = extractRecordId(editLink.href);
      if (recordId) {
        const item = { targetUrl, recordId };
        /* 仅当该 DataPage 存在 Duplicates 列时才写入字段（空串表示该行无重复记录），
         * 列不存在时不写入，目标页据此区分“无重复”与“该页面无此列”两种情况。 */
        const duplicates = extractDuplicatesInfo(row);
        if (duplicates !== null) item.duplicates = duplicates;
        /* 公司名仅用于审核日志（CSV）中辨识记录；页面没有该列时留空，日志会改用 GetRowData 返回的值 */
        const company = readCellByLabel(row, (t) => /^\s*Company\s*:?\s*$/i.test(t));
        if (company) item.company = company;
        items.push(item);
      }
    }

    return items;
  }

  /**
   * 从数据行中读取 “Duplicates: what happened before” 列的文本。
   *
   * 业务背景：Caspio 会为每条申请计算历史重复情况，格式形如
   * “PHONE_DUP x2 -> 1 approved, 1 declined, last 14.10.2026”，无重复时单元格为空（NULL）。
   * 重复类型不止手机号（已见 PHONE_DUP / COMPANY_DUP / STORE_DUP / WECHAT_DUP / BL_DUP），
   * 同一申请命中多种类型时单元格内为多行（<br> 分隔），返回值以换行符分隔各行。
   * 审批人需要在外部页面审阅时一眼看到该信息，因此在建队列时随行一并采集。
   *
   * @param {HTMLTableRowElement} row - 数据行
   * @returns {string|null} 列不存在返回 null；列存在但为空（含字面量 NULL）返回 ""；否则返回去空白后的文本
   */
  function extractDuplicatesInfo(row) {
    /* 列名有两种：英文页面为 “Duplicates: what happened before”，
     * Freelancer 页面（/dp/111d6000f90d0b783d8f420784b1）为俄文 “Дубли: что было раньше”。
     * 注意：JS 正则的 \b 只认 ASCII 单词字符，紧跟在西里尔字母后永远不成立，故俄文分支不加 \b。 */
    const value = readCellByLabel(row, (t) => /^\s*(Duplicates\b|Дубли)/i.test(t));
    if (value === null) return null;
    return /^null$/i.test(value) ? "" : value;
  }

  /**
   * 按列名标签查找数据行中的单元格。
   *
   * Caspio 结果表每个单元格内都带有 <span data-tabular-html-cell-label>列名:</span>值 的结构
   * （用于响应式布局），按标签文本匹配比按列序号定位更稳健——列顺序调整、增删列都不影响识别。
   *
   * @param {HTMLTableRowElement} row - 数据行
   * @param {(labelText: string) => boolean} match - 标签文本匹配函数
   * @returns {{cell: HTMLTableCellElement, label: HTMLElement}|null} 未找到返回 null
   */
  function findCellByLabel(row, match) {
    const labels = row.querySelectorAll("span[data-tabular-html-cell-label]");
    for (const label of labels) {
      if (!match(label.textContent || "")) continue;
      const cell = label.closest("td");
      return cell ? { cell, label } : null;
    }
    return null;
  }

  /**
   * 读取单元格的值（去掉列名标签部分）。
   *
   * @param {HTMLTableRowElement} row - 数据行
   * @param {(labelText: string) => boolean} match - 标签文本匹配函数
   * @returns {string|null} 列不存在返回 null；否则返回去空白后的文本（&nbsp; 视为空白），
   *   单元格内的多行（<br> 分隔）以换行符连接
   */
  function readCellByLabel(row, match) {
    const found = findCellByLabel(row, match);
    if (!found) return null;

    /* 在副本上处理，避免改动 Caspio 页面本身：去掉列名标签，把 <br> 与块级元素边界转为换行。
     * 不能直接用 textContent——它会丢掉 <br>，导致 Duplicates 列的多条记录
     * （如 PHONE_DUP … / COMPANY_DUP … / BL_DUP …）首尾相连成一行。 */
    const clone = found.cell.cloneNode(true);
    const label = clone.querySelector("span[data-tabular-html-cell-label]");
    if (label) label.remove();
    clone.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
    clone.querySelectorAll("div, p, li").forEach((el) => el.append("\n"));

    /* &nbsp;（U+00A0）视为空白；逐行 trim 并去掉空行，多行之间用 \n 连接 */
    return (clone.textContent || "")
      .replace(/\u00a0/g, " ")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  }

  /** 从 Edit 链接 URL 中提取 Mod0RecordID。 */
  function extractRecordId(href) {
    try {
      return new URL(href).searchParams.get("Mod0RecordID");
    } catch (e) {
      return null;
    }
  }

  /** 通过 RecordID 查找 Edit 链接。未找到返回 null。 */
  function findEditLinkByRecordId(recordId) {
    const id = String(recordId);
    for (const link of document.querySelectorAll(EDIT_LINK)) {
      if (extractRecordId(link.href) === id) return link;
    }
    /* 兼容 title 在内层 img 上的页面：改用 data-cb-name="InlineEdit" 再匹配一次 */
    for (const link of document.querySelectorAll('a.cbResultSetActionsLinks[data-cb-name="InlineEdit"]')) {
      if (extractRecordId(link.href) === id) return link;
    }
    return null;
  }

  /**
   * 计算某 recordId 在当前页数据行中的 1-based 序号（Caspio 的 CurrentRecordIndex）。
   *
   * Caspio 的每条记录在结果表中会出现两个 Edit 链接（普通行 + 编辑态隐藏行），
   * 因此需按出现顺序去重后再取序号。经抓包验证：31922→1、31910→13。
   *
   * @param {string} recordId
   * @returns {number|null}
   */
  function computeRecordIndex(recordId) {
    const target = String(recordId);
    const seen = new Set();
    for (const a of document.querySelectorAll('a.cbResultSetActionsLinks[href*="Mod0RecordID="]')) {
      const id = extractRecordId(a.href);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (id === target) return seen.size;
    }
    return null;
  }

  /* ====== Caspio 表格行标记 ====== */

  /**
   * 在 Caspio 结果表中标记某条记录的提交结果。
   *
   * 原因：AJAX 直连不经过页面 UI，Caspio 表格不会自动刷新，用户看表格会以为“没保存”。
   * 这里把服务器回读的审批值写进该行的审批单元格（若该列在行内可见），并给整行着色、
   * 在操作列追加一个结果徽标，让用户在 Caspio 页面上也能直接核对每条的保存结果。
   * 仅改动显示，不影响 Caspio 的数据与后续内联编辑（内联编辑会通过 GetRowData 重新取数）。
   *
   * @param {string} recordId - 记录 ID
   * @param {Object} cfg - DataPage 配置（需要 approvalLabel）
   * @param {"saved"|"failed"} state - 结果
   * @param {string} value - 已保存的值（saved）或用户的选择（failed）
   */
  function markRow(recordId, cfg, state, value) {
    const editLink = findEditLinkByRecordId(recordId);
    const row = editLink && editLink.closest("tr");
    if (!row) return;

    if (state === "saved" && cfg.approvalLabel) {
      const label = cfg.approvalLabel.toLowerCase();
      const found = findCellByLabel(row, (t) => t.toLowerCase().includes(label));
      if (found) {
        /* 保留列名标签 span，替换其后的值 */
        while (found.label.nextSibling) found.label.nextSibling.remove();
        found.cell.appendChild(document.createTextNode(value));
      }
    }

    row.style.backgroundColor = state === "saved" ? "#e6f4ea" : "#fdecea";

    const actionCell = editLink.closest("td") || row.lastElementChild;
    let badge = row.querySelector(".caspio-assistant-row-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "caspio-assistant-row-badge";
      actionCell.appendChild(badge);
    }
    badge.textContent = state === "saved" ? `✓ Saved: ${value}` : `✗ Not saved: ${value}`;
    badge.title = state === "saved"
      ? "Saved to Caspio by Caspio Approval Assistant"
      : "Caspio Approval Assistant could not save this decision. See the review log for details.";
    Object.assign(badge.style, {
      display: "inline-block",
      marginLeft: "6px",
      padding: "2px 6px",
      borderRadius: "4px",
      fontSize: "11px",
      fontWeight: "700",
      whiteSpace: "nowrap",
      color: "#ffffff",
      backgroundColor: state === "saved" ? "#28a745" : "#dc3545"
    });
  }

  /* ====== DOM 等待工具 ====== */

  /**
   * 等待条件成立（DOM 变化驱动）。
   *
   * 用 MutationObserver 而不是定时轮询：Caspio 标签页通常在后台，Chrome 会把后台页的定时器
   * 限制为每秒最多一次（隐藏超过 5 分钟后甚至每分钟一次），轮询会严重拖慢每条 UI 提交。
   * MutationObserver 回调属于微任务，不受此限制，DOM 一变化就能立即重新判断。
   * 超时仍用 setTimeout 兜底；它只在条件始终不成立时才会触发，受降速影响也无碍正常路径。
   *
   * @param {Function} predicate - 返回 boolean；抛错视为 false
   * @param {number} timeout - 超时毫秒
   * @returns {Promise<boolean>} 条件是否在超时前成立
   */
  function waitForCondition(predicate, timeout) {
    return new Promise((resolve) => {
      const check = () => {
        try { return !!predicate(); } catch (e) { return false; }
      };
      if (check()) { resolve(true); return; }

      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(result);
      };
      const observer = new MutationObserver(() => { if (check()) finish(true); });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      const timer = setTimeout(() => finish(check()), timeout);
    });
  }

  /**
   * 等待元素出现。
   * @param {string} selector
   * @param {number} timeout - 超时毫秒
   * @returns {Promise<Element|null>} 超时返回 null
   */
  async function waitForElement(selector, timeout) {
    await waitForCondition(() => document.querySelector(selector), timeout);
    return document.querySelector(selector);
  }

  /**
   * 等待元素消失。
   * @param {string} selector
   * @param {number} timeout - 超时毫秒
   * @returns {Promise<boolean>} 元素是否在超时前消失
   */
  function waitForGone(selector, timeout) {
    return waitForCondition(() => !document.querySelector(selector), timeout);
  }

  /** 模拟完整鼠标点击序列：mousedown → mouseup → click。 */
  function simulateMouseClick(element) {
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  }

  CA.dom = {
    EDIT_LINK,
    hasResultsTable,
    waitForResultsTableSettled,
    scanAllRows,
    findCellByLabel,
    readCellByLabel,
    extractRecordId,
    findEditLinkByRecordId,
    computeRecordIndex,
    markRow,
    waitForCondition,
    waitForElement,
    waitForGone,
    simulateMouseClick
  };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
