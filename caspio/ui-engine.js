/**
 * Caspio 内容脚本 · 档位 1：UI 模拟引擎（回退）
 *
 * 用模拟点击的方式完成一次内联编辑：点击 Edit → 在审批下拉框里选值 → 点击 Update。
 * 只在 AJAX 直连不可用（缺少令牌、该 DataPage 未登记可编辑字段）或 AJAX 提交后核对不通过时使用。
 * UI 模拟要独占页面 DOM，调度器保证同一时刻只有一条操作在这里执行。
 *
 * v2.0.0：操作步骤与 v1.6.0 完全一致，只是给每种失败加上了分类（kind）与“是否已不可重试”（final）标记。
 */
(function (CA, S) {
  "use strict";

  const F = S.FAILURE;

  /**
   * 从当前打开的内联编辑表单中采集全部可编辑字段名（去掉 InlineEdit 前缀），
   * 持久化到可编辑字段表，供后续记录改走 AJAX 直连。
   *
   * 采集范围为编辑态内 name 以 InlineEdit 开头的 select/input/textarea；动作标志类字段
   * （如 InlineEditDoAction）会在 AJAX updateRow 与 GetRowData 字段取交集时被自动过滤，
   * 故此处采得宽一些无妨。与上次采集结果一致时不重复写存储。
   */
  function harvestEditableFields() {
    const id = CA.config.getDataPageId();
    if (!id) return;

    const set = new Set();
    document.querySelectorAll('select[name^="InlineEdit"], input[name^="InlineEdit"], textarea[name^="InlineEdit"]').forEach((el) => {
      const field = el.name.replace(/^InlineEdit/, "");
      /* 排除已知的动作/控制类字段名 */
      if (/^(DoAction|PageID)$/i.test(field)) return;
      if (field) set.add(field);
    });

    if (!set.size) return;
    const fields = Array.from(set);
    const prev = CA.store.fieldsMap[id];
    const changed = !prev || prev.length !== fields.length || fields.some((f) => !prev.includes(f));
    if (changed) {
      CA.store.saveDiscoveredFields(id, fields);
      console.log("[Caspio Assistant][AJAX] 已发现并持久化可编辑字段(后续记录启用 AJAX 直连):", fields);
    }
  }

  /**
   * 通过模拟点击 Caspio 自定义下拉组件选择值。
   *
   * @param {HTMLSelectElement} selectElement - 审批下拉框
   * @param {string} value - 要选择的审批值
   * @returns {Promise<"ok"|"no-dropdown"|"no-option">} no-dropdown=下拉面板没有弹出；no-option=面板里没有这个选项
   */
  async function selectCaspioDropdownValue(selectElement, value) {
    CA.dom.simulateMouseClick(selectElement);

    let dropboxBody = await CA.dom.waitForElement("#dropbox-body", 5000);
    if (!dropboxBody) {
      selectElement.focus();
      await CA.sleep(100);
      CA.dom.simulateMouseClick(selectElement);
      dropboxBody = await CA.dom.waitForElement("#dropbox-body", 5000);
      if (!dropboxBody) return "no-dropdown";
    }
    return (await selectOptionFromDropbox(dropboxBody, value)) ? "ok" : "no-option";
  }

  /**
   * 在 dropbox-body 中查找并点击目标选项。用事件驱动等待选项渲染完成。
   * @returns {Promise<boolean>} 是否找到并点击了选项
   */
  async function selectOptionFromDropbox(dropboxBody, value) {
    await CA.dom.waitForCondition(() => dropboxBody.querySelectorAll(".Option").length > 0, 1500);

    let targetOption = null;
    for (const option of dropboxBody.querySelectorAll(".Option")) {
      if (option.title === value || option.textContent.trim() === value) {
        targetOption = option;
        break;
      }
    }
    if (!targetOption) {
      console.error(`[Caspio Assistant][UI] 未找到匹配选项: "${value}"`);
      return false;
    }
    CA.dom.simulateMouseClick(targetOption);
    return true;
  }

  /**
   * 用模拟 UI 的方式提交单条审批。
   *
   * 要点：
   * - 用事件驱动等待（MutationObserver）而不是固定延时；
   * - 在点击 Update 之前删除操作键，并先把日志写成“已通过 UI 提交、未核对”：
   *   有的 DataPage 点 Update 会整页刷新，脚本随之中断。若不先删键，刷新后同一条操作会被再次处理，
   *   再次点 Update、再次刷新，形成死循环；先写日志则保证它不会永远停在 Pending。
   *   因此点击 Update 之后的任何失败都带 final:true——操作键已经不在了，无法再自动重试，
   *   只能判定 Failed 交给用户用 “Retry failed” 处理；
   * - 点击 Update 后等待编辑态关闭（下拉框消失）作为完成信号；编辑态未关闭视为失败；
   * - 若审批列在行内可见，再核对单元格中的值。
   *
   * @param {Object} cfg - DataPage 配置
   * @param {{key:string, recordId:string, choice:string, logKey?:string}} op
   * @returns {Promise<{ok:true, savedValue:string}|{ok:false, kind:string, reason:string, final?:boolean}>}
   *   失败原因为英文，写入审核日志
   */
  async function submit(cfg, op) {
    /* 操作键是否已被删除（即是否已经走到“点击 Update”这一步）：决定意外出错时结果是否带 final */
    let keyRemoved = false;
    try {
      const editLink = CA.dom.findEditLinkByRecordId(op.recordId);
      if (!editLink) {
        console.error(`[Caspio Assistant][UI] 未找到 RecordID=${op.recordId} 的 Edit 按钮`);
        return { ok: false, kind: F.RECORD, reason: "Record not found on the current Caspio page (it may have been filtered out or the page was reloaded)" };
      }

      editLink.click();

      const field = cfg.inlineEditField;
      const selectElement = await CA.dom.waitForElement(`select[name="${field}"]`, 10000);
      if (!selectElement) {
        console.error("[Caspio Assistant][UI] 审批下拉框未出现");
        return { ok: false, kind: F.SYSTEM, reason: "Caspio inline edit form did not open" };
      }

      /* 顺便发现该 DataPage 的可编辑字段（供后续记录改走 AJAX 直连）。
       * 编辑态下所有可编辑列都渲染为 name="InlineEdit<Field>" 的控件；这里只做“广采”，
       * 真正的过滤在 AJAX updateRow 里与 GetRowData 字段取交集完成，故不必精确。 */
      harvestEditableFields();

      const selected = await selectCaspioDropdownValue(selectElement, op.choice);
      if (selected === "no-dropdown") {
        console.error("[Caspio Assistant][UI] 审批下拉面板未弹出");
        return { ok: false, kind: F.SYSTEM, reason: "Caspio approval dropdown did not open" };
      }
      if (selected !== "ok") {
        console.error("[Caspio Assistant][UI] 无法选择审批值");
        return { ok: false, kind: F.RECORD, reason: `Option "${op.choice}" could not be selected in the Caspio dropdown` };
      }

      /* 等待选择生效：自定义下拉容器关闭即视为已应用 */
      await CA.dom.waitForGone("#dropbox-body", 1500);

      const updateButton = document.querySelector('input[name="Mod0InlineEdit"][value="Update"]');
      if (!updateButton) {
        console.error("[Caspio Assistant][UI] 未找到 Update 按钮");
        return { ok: false, kind: F.SYSTEM, reason: "Caspio Update button not found" };
      }

      /* 见函数注释：先写日志、删操作键，再点 Update */
      await CA.store.updateLog(op.logKey, { status: "Saved", method: "UI", error: "Submitted via Caspio UI; result not verified" });
      await CA.store.removeOperation(op.key);
      keyRemoved = true;

      console.log(`[Caspio Assistant][UI] 提交审批: ${op.choice} (RecordID: ${op.recordId})`);
      /* 若该 DataPage 的 Update 触发整页刷新，属预期行为，不应被 beforeunload 离开确认拦截 */
      CA.state.expectingReload = true;
      try {
        updateButton.click();
        /* 等待编辑态关闭（提交完成、行退出编辑），作为完成信号 */
        const closed = await CA.dom.waitForGone(`select[name="${field}"]`, 8000);
        if (!closed) {
          return { ok: false, kind: F.SYSTEM, final: true, reason: "Caspio did not confirm the update (edit form still open after 8 s)" };
        }
      } finally {
        CA.state.expectingReload = false;
      }

      /* 核对：审批列在行内可见时读取单元格值；不可见（如设为分组列）则无法核对，按已提交处理 */
      const link = CA.dom.findEditLinkByRecordId(op.recordId);
      const tr = link && link.closest("tr");
      if (tr && cfg.approvalLabel) {
        const label = cfg.approvalLabel.toLowerCase();
        const shown = CA.dom.readCellByLabel(tr, (t) => t.toLowerCase().includes(label));
        if (shown !== null && shown.trim() !== String(op.choice).trim()) {
          return { ok: false, kind: F.SYSTEM, final: true, reason: `Value was not saved: Caspio shows "${shown}" instead of "${op.choice}"` };
        }
      }
      return { ok: true, savedValue: op.choice };
    } catch (error) {
      console.error("[Caspio Assistant][UI] 执行失败:", error);
      return { ok: false, kind: F.SYSTEM, final: keyRemoved, reason: "UI automation error: " + (error && error.message ? error.message : error) };
    }
  }

  CA.ui = { submit };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared);
