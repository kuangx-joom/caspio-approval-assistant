/**
 * Caspio 内容脚本 · 档位 2：AJAX 直连引擎
 *
 * 抓包分析发现：本类 Caspio DataPage 的内联编辑提交本质是两个 AJAX 请求
 * （AjaxAction=GetRowData 取回该行现有值，AjaxAction=UpdateRow 提交），根本不需要整页刷新。
 * 本引擎直接用 fetch 复现这两个请求，绕过 UI 与整页刷新。
 * 抓包实测 Caspio 服务器耗时：GetRowData ≈0.4s、UpdateRow ≈1.3s，单条串行约 1.7~1.9s。
 *
 * 仅在该 DataPage 的配置里声明了 ajax 元数据（可编辑字段集合）、或运行时已发现可编辑字段时启用，
 * 以避免误伤未验证的页面；令牌缺失时返回 null，由调度器改走 UI 引擎。
 *
 * v2.0.0：请求构造与核对逻辑与 v1.6.0 完全一致，只是给每种失败加上了分类（kind），
 * 供调度器决定是直接判失败、换 UI 引擎重试、还是暂停队列等待恢复（见 caspio/queue-policy.js）。
 */
(function (CA, S, QP) {
  "use strict";

  const F = S.FAILURE;

  /** 单个 Caspio AJAX 请求的超时（毫秒）。实测 UpdateRow 约 1.3s，30s 足够宽松且能及时释放卡住的名额。 */
  const AJAX_TIMEOUT_MS = 30000;

  /* 诊断日志节流标志：上下文与行字段结构在同一页面生命周期内不变，各只打印一次即可，
   * 避免逐条审批时刷屏。告警类日志不受此限制，始终打印。 */
  let ctxLogged = false;
  let rowFieldsLogged = false;

  /**
   * 计算当前 DataPage 生效的 AJAX 元数据。
   * 优先用硬编码配置，其次用（持久化的）运行时发现字段。都没有时返回 null（只能走 UI）。
   *
   * @param {Object} cfg - DataPage 配置
   * @returns {{approvalField:string, editableFields:string[]}|null}
   */
  function getAjaxConfig(cfg) {
    if (cfg.ajax && Array.isArray(cfg.ajax.editableFields) && cfg.ajax.editableFields.length) {
      return { approvalField: cfg.ajax.approvalField, editableFields: cfg.ajax.editableFields };
    }
    const id = CA.config.getDataPageId();
    const fields = id && CA.store.fieldsMap[id];
    if (fields && fields.length) {
      /* 审批字段名由内联编辑下拉框 name 去掉 InlineEdit 前缀推导，如 InlineEditCatmanApproval → CatmanApproval */
      const approvalField = (cfg.inlineEditField || "").replace(/^InlineEdit/, "");
      return { approvalField, editableFields: fields };
    }
    return null;
  }

  /**
   * 从当前页面 DOM/脚本中提取 AJAX 请求所需的会话级令牌与页面参数。
   *
   * 这些令牌只存在于运行时页面中，本函数尽力从多个来源提取，并把结果打印到控制台（探测日志），
   * 便于在真实页面上验证。任一关键令牌缺失则返回 null → 调度器回退到 UI 引擎。
   *
   * @param {Object} cfg - 当前 DataPage 配置
   * @returns {Object|null} 提取到的上下文，或 null（不可用）
   */
  function extractPageContext(cfg) {
    try {
      const appKey = CA.config.getDataPageId();

      /* cbUniqueFormId：取自结果表格 id 的后缀，如 cbTable_7ff826731d4785 → _7ff826731d4785 */
      let cbUniqueFormId = null;
      const table = document.querySelector('table[id^="cbTable"]');
      if (table) cbUniqueFormId = table.id.replace(/^cbTable/, "");

      /* 汇总所有 <script> 文本，便于正则提取 dataPageReady 初始化参数 */
      const scriptBlob = Array.from(document.scripts).map((s) => s.textContent || "").join("\n");
      const readInit = (name) => {
        const m = scriptBlob.match(new RegExp('"' + name + '"\\s*:\\s*"([^"]*)"'));
        return m ? m[1] : null;
      };

      /* appSession 优先从 Edit 链接 href 读取（最贴近当前页状态），回退到初始化脚本 */
      let appSession = null;
      const anyEdit = document.querySelector('a.cbResultSetActionsLinks[href*="appSession="]');
      if (anyEdit) {
        const m = anyEdit.href.match(/[?&]appSession=([^&]+)/);
        if (m) appSession = decodeURIComponent(m[1]);
      }
      if (!appSession) appSession = readInit("appSession");

      const dpFolderKey = readInit("dpFolderKey");
      /* UpdateRow 的 RequestToken 即初始化脚本中的 antiForgeryToken */
      const requestToken = readInit("antiForgeryToken");
      const stylePublicId = readInit("stylePublicId");
      const proxyUrl = readInit("proxyUrl") || location.href.split("?")[0];

      /* PageID / cbCurrentPageSize：优先从 Edit 链接 href 读取，回退到配置/缺省 */
      let pageId = (cfg.ajax && cfg.ajax.pageId) || "2";
      let pageSize = "500";
      if (anyEdit) {
        const mp = anyEdit.href.match(/[?&]PageID=(\d+)/);
        if (mp) pageId = mp[1];
        const ms = anyEdit.href.match(/[?&]cbCurrentPageSize=(\d+)/);
        if (ms) pageSize = ms[1];
      }

      /* 搜索条件：从页面表单里序列化 Caspio 的检索参数（NumCriteria / FieldNameN / ValueN_M 等）。
       * UpdateRow 抓包中包含这些参数；缺失时也尝试提交（更新以 recordId 为准）。 */
      const searchParams = collectSearchCriteria();

      const ctx = {
        appKey,
        cbUniqueFormId,
        appSession,
        dpFolderKey,
        requestToken,
        stylePublicId,
        proxyUrl,
        pageId,
        pageSize,
        searchParams,
        endpoint: proxyUrl /* AJAX 目标 URL（不含 rnd） */
      };

      /* ---- 探测日志（每次页面加载只打一次） ---- */
      if (!ctxLogged) {
        console.log("[Caspio Assistant][AJAX] 页面上下文提取结果:", {
          appKey,
          cbUniqueFormId,
          appSession: appSession ? appSession.slice(0, 12) + "…(" + appSession.length + ")" : null,
          dpFolderKey: dpFolderKey ? dpFolderKey.slice(0, 12) + "…" : null,
          requestToken,
          stylePublicId,
          pageId,
          pageSize,
          searchParamCount: Object.keys(searchParams).length
        });
      }

      /* 关键令牌校验：任一缺失则判定 AJAX 不可用，回退到 UI 引擎 */
      const missing = [];
      if (!appKey) missing.push("appKey");
      if (!cbUniqueFormId) missing.push("cbUniqueFormId");
      if (!appSession) missing.push("appSession");
      if (!dpFolderKey) missing.push("dpFolderKey");
      if (!requestToken) missing.push("requestToken(antiForgeryToken)");
      if (missing.length) {
        console.warn("[Caspio Assistant][AJAX] 缺少关键令牌，禁用 AJAX 直连，回退到 UI 模拟:", missing);
        return null;
      }

      if (!ctxLogged) {
        console.log("[Caspio Assistant][AJAX] ✅ 上下文完整，启用 AJAX 直连");
        ctxLogged = true;
      }
      return ctx;
    } catch (e) {
      console.warn("[Caspio Assistant][AJAX] 提取页面上下文异常，回退到 UI 模拟:", e);
      return null;
    }
  }

  /**
   * 从页面表单中序列化 Caspio 检索条件参数。
   * 匹配形如 NumCriteria / GlobalOperator / FieldNameN / OperatorN /
   * NumCriteriaDetailsN / ComparisonTypeN_M / ValueN_M / MatchNullN_M 的隐藏字段。
   *
   * @returns {Object<string,string>}
   */
  function collectSearchCriteria() {
    const params = {};
    const re = /^(NumCriteria|GlobalOperator|FieldName\d+|Operator\d+|NumCriteriaDetails\d+|ComparisonType\d+_\d+|Value\d+_\d+|MatchNull\d+_\d+)$/;
    document.querySelectorAll("input[name], select[name]").forEach((el) => {
      if (re.test(el.name) && !(el.name in params)) {
        params[el.name] = el.value;
      }
    });
    return params;
  }

  /**
   * 从 GetRowData / UpdateRow 响应中取出指定记录的行数据。
   * @param {Object|null} json - 响应 JSON
   * @param {string} recordId - 记录 ID
   * @returns {Object|null} rows["pk_id<recordId>"]，不存在返回 null
   */
  function pickRow(json, recordId) {
    const rows = (json && json.rows) || {};
    return rows["pk_id" + String(recordId)] || null;
  }

  /**
   * 概括一个 Caspio 响应“实际返回了什么”，用于失败原因（写入审核日志的 Error 列）。
   *
   * 排查价值：若响应里是另一条记录（如按行序号定位错位），这里会列出其记录 ID；
   * 若 Caspio 返回了提示信息（responseText，如校验错误），截取前 160 个字符（去掉 HTML 标签）。
   *
   * @param {Object|null} json - 响应 JSON
   * @returns {string} 英文描述，如 “Caspio returned record(s) 39150; message: …”
   */
  function describeResponse(json) {
    if (!json) return "empty response";
    const ids = Object.keys(json.rows || {}).map((k) => k.replace(/^pk_id/, ""));
    const parts = [ids.length ? `Caspio returned record(s) ${ids.slice(0, 5).join(", ")}` : "Caspio returned no records"];
    const msg = String(json.responseText || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (msg) parts.push(`message: ${msg.slice(0, 160)}`);
    return parts.join("; ");
  }

  /**
   * 读取 Caspio 行数据中某个字段的原始值。字段形如 {inp, out, inline}，取 inp（提交用的原值）。
   * @param {*} cell - 字段数据
   * @returns {string} 不存在时返回空串
   */
  function cellValue(cell) {
    if (cell == null) return "";
    if (typeof cell === "object") return cell.inp != null ? String(cell.inp) : "";
    return String(cell);
  }

  /**
   * 把请求阶段抛出的错误转换成失败结果。
   * @param {Error} error - postAjax 抛出的错误（带 kind，WAF 拦截时带 wafAction）
   * @param {string} prefix - 英文原因前缀，说明失败发生在哪一步
   * @returns {{ok:false, kind:string, waf:string|null, reason:string}}
   */
  function requestFailure(error, prefix) {
    return { ok: false, kind: error.kind || F.SYSTEM, waf: error.wafAction || null, reason: prefix + error.message };
  }

  const AjaxEngine = {
    /**
     * 提交单条审批，并核对服务器上的保存结果。
     *
     * 流程：定位行序号 → GetRowData 取回该行现有可编辑字段值 →
     * 只替换审批字段 → UpdateRow 提交 → 核对响应中该行的审批字段值。
     *
     * 提交后核对：UpdateRow 的响应会带回该行保存后的完整数据（rows["pk_id<记录ID>"]）。
     * 只有回读值与用户选择一致才算成功；响应里没有该行时再用一次 GetRowData 回读核对。
     * 服务器实际没有保存（并发冲突、行定位错误、令牌失效返回了别的页面数据）时不会被误判为成功。
     *
     * ctx 在并发提交之间只读共享：抓包显示 Caspio 自身页面在连续请求中始终复用页面初始的 appSession，
     * 无需逐条接力，所以这里不把响应里返回的新 appSession 写回 ctx。
     *
     * 由于审批写入幂等（重复写同一值无害），任何失败都可由调用方安全重试或交给 UI 引擎。
     *
     * @param {Object} ctx - extractPageContext 得到的上下文（只读，可在并发提交间共享）
     * @param {{approvalField:string, editableFields:string[]}} ajaxCfg - 生效的 AJAX 元数据
     * @param {{recordId:string, choice:string}} op - 操作
     * @returns {Promise<{ok:true, savedValue:string, company:string}|{ok:false, kind:string, reason:string, waf?:string|null}>}
     *   成功时带回服务器上的审批值与公司名（供审核日志使用）；失败时带英文原因（写入日志 CSV）与分类：
     *   - RECORD：记录不在当前页（重试无意义）；
     *   - TRANSIENT：断网、超时、HTTP 5xx（稍后重试即可，换 UI 引擎也没用）；
     *   - SYSTEM：Caspio 返回了非预期内容、或保存后的值对不上（可以换 UI 引擎再试）。
     *   若失败是 AWS WAF 拦截所致，waf 为 x-amzn-waf-action 的值（如 "challenge"），供调用方走恢复流程。
     *   注意：UpdateRow 被 WAF 拦截时请求未到达 Caspio 源站，不存在“已保存但未确认”的情况。
     */
    async submit(ctx, ajaxCfg, op) {
      const recordIndex = CA.dom.computeRecordIndex(op.recordId);
      if (recordIndex == null) {
        return { ok: false, kind: F.RECORD, reason: "Record not found on the current Caspio page (it may have been filtered out or the page was reloaded)" };
      }

      /* 1) GetRowData：取回该行当前可编辑字段值 */
      let rowData, readJson;
      try {
        ({ row: rowData, json: readJson } = await this.getRowData(ctx, op.recordId, recordIndex));
      } catch (e) {
        return requestFailure(e, `Reading the record failed (row position ${recordIndex}): `);
      }
      if (!rowData) {
        return { ok: false, kind: F.SYSTEM, reason: `Caspio did not return this record when reading it (row position ${recordIndex}; ${describeResponse(readJson)})` };
      }

      /* 2) UpdateRow：只改审批字段，其余可编辑字段原样回传 */
      let json;
      try {
        json = await this.updateRow(ctx, ajaxCfg, op, recordIndex, rowData);
      } catch (e) {
        return requestFailure(e, "Saving failed: ");
      }

      /* 3) 核对：优先用 UpdateRow 响应里的行数据；没有时用 GetRowData 回读 */
      let saved = pickRow(json, op.recordId);
      if (!saved) {
        try {
          saved = (await this.getRowData(ctx, op.recordId, recordIndex)).row;
        } catch (e) {
          return requestFailure(e, `Could not read the record back after saving (row position ${recordIndex}): `);
        }
      }
      if (!saved) {
        return { ok: false, kind: F.SYSTEM, reason: `Could not read the record back after saving (row position ${recordIndex}; save response: ${describeResponse(json)})` };
      }
      const savedValue = cellValue(saved[ajaxCfg.approvalField]);
      if (savedValue.trim() !== String(op.choice).trim()) {
        return { ok: false, kind: F.SYSTEM, reason: `Value was not saved: Caspio shows "${savedValue}" instead of "${op.choice}"` };
      }

      console.log(`[Caspio Assistant][AJAX] ✅ 已提交并核对 recordId=${op.recordId} → "${savedValue}" (index=${recordIndex})`);
      return { ok: true, savedValue, company: cellValue(saved.Company) || cellValue(rowData.Company) };
    },

    /**
     * 发送 GetRowData 请求，解析该行字段对象（rows["pk_id"+id]）。
     * 请求失败时抛出 Error（message 为英文原因）。
     * @returns {Promise<{row: Object|null, json: Object}>} row 为该行数据（响应中没有该行时为 null），
     *   json 为完整响应（用于在失败原因中说明服务器实际返回了什么）
     */
    async getRowData(ctx, recordId, recordIndex) {
      const fd = new FormData();
      fd.append("cbUniqueFormId", ctx.cbUniqueFormId);
      fd.append("CurrentRecordIndex", String(recordIndex));
      fd.append("AjaxAction", "GetRowData");
      fd.append("GridMode", "False");
      fd.append("dpFolderKey", ctx.dpFolderKey);
      fd.append("js", "true");
      fd.append("ClientQueryString", "");
      fd.append("appSession", ctx.appSession);
      fd.append("PageID", ctx.pageId);
      fd.append("PrevPageID", ctx.pageId);
      fd.append("cpipage", "1");
      fd.append("Mod0InlineEdit", "True");
      fd.append("Mod0RecordID", recordId);
      fd.append("cbCurrentPageSize", ctx.pageSize);
      fd.append("AjaxActionHostName", location.origin);
      fd.append("cbAjaxReferrer", ctx.endpoint);
      fd.append("cbParamList", "");

      const json = await this.postAjax(ctx, fd);
      const row = pickRow(json, recordId);
      if (row && !rowFieldsLogged) {
        console.log("[Caspio Assistant][AJAX] GetRowData ok, 行字段结构:", Object.keys(row));
        rowFieldsLogged = true;
      }
      return { row: row || null, json };
    },

    /**
     * 发送 UpdateRow 请求，返回解析后的响应 JSON（由调用方核对保存结果）。
     * 请求失败（HTTP 错误、超时、响应非 JSON）时抛出 Error。
     */
    async updateRow(ctx, ajaxCfg, op, recordIndex, rowData) {
      const fd = new FormData();
      fd.append("cbUniqueFormId", ctx.cbUniqueFormId);
      fd.append("AppKey", ctx.appKey);
      fd.append("PrevPageID", ctx.pageId);
      fd.append("cbPageType", "Results");
      fd.append("ClientQueryString", "");
      fd.append("pathname", ctx.endpoint);
      fd.append("RequestToken", ctx.requestToken);

      /* 检索条件（若页面存在则回传，保持与 Caspio 原生提交一致） */
      for (const [k, v] of Object.entries(ctx.searchParams)) {
        fd.append(k, v == null ? "" : v);
      }

      fd.append("CPIpage", "1");
      fd.append("cbCurrentPageSize", ctx.pageSize);

      /* 回传可编辑字段：只改审批字段，其余用 GetRowData 返回的 .inp 原值。
       *
       * 防清空关键逻辑：非审批字段仅在 GetRowData 确实返回了该字段时才回传其原值；
       * 若某个（可能来自运行时发现的）字段在 rowData 中不存在，则跳过而非回传空串，
       * 从而杜绝把真实数据清空的风险（运行时误采到的非数据列会因此被自动过滤）。 */
      const approvalField = ajaxCfg.approvalField;
      /* 审批字段始终提交为用户选择的值 */
      fd.append("InlineEdit" + approvalField, op.choice);
      for (const field of ajaxCfg.editableFields) {
        if (field === approvalField) continue;
        const cell = rowData[field];
        if (cell === undefined) continue; /* 未知字段：跳过，避免清空 */
        const value = cell && typeof cell === "object" ? (cell.inp != null ? cell.inp : "") : (cell != null ? cell : "");
        fd.append("InlineEdit" + field, value);
      }

      fd.append("InlineEditDoAction", "1");
      fd.append("Mod0InlineEditPageID", ctx.pageId);
      fd.append("JumpToSelectBottom" + ctx.cbUniqueFormId, "1");
      fd.append("PageID", ctx.pageId);
      fd.append("cbPageName", "Results");
      fd.append("Mod0InlineEdit", "1");
      /* 注意大小写：UpdateRow 用小写 record（Mod0recordID），与 GetRowData 的 Mod0RecordID 不同 */
      fd.append("Mod0recordID", op.recordId);
      fd.append("CurrentRecordIndex", String(recordIndex));
      fd.append("AjaxAction", "UpdateRow");
      fd.append("GridMode", "False");
      fd.append("dpFolderKey", ctx.dpFolderKey);
      fd.append("js", "true");
      fd.append("AjaxActionHostName", location.origin);
      fd.append("cbAjaxReferrer", ctx.endpoint);
      fd.append("cbParamList", "");

      return await this.postAjax(ctx, fd);
    },

    /**
     * 发送一个 Caspio AJAX POST（multipart/form-data，带 cookie），解析 JSON 响应。
     * 响应体为 JSON 文本（application/javascript），少数场景可能是 base64，做兼容处理。
     *
     * 超时：请求超过 AJAX_TIMEOUT_MS 未完成即中止。没有超时的话，一个卡住的请求会永久占用
     * 一个并发名额，多个卡住时整个队列停滞、待提交数不再下降。
     * 这里用普通的 setTimeout 即可：它是一次性定时器（不是定时器回调里再设的“链式”定时器），
     * 页面在后台时最多被对齐到整秒，不会被压到每分钟一次。
     *
     * @returns {Promise<Object>} 解析后的 JSON
     * @throws {Error} HTTP 非 200、超时、网络错误或响应无法解析为 JSON 时抛出，message 为英文原因；
     *   error.kind 为失败分类；被 AWS WAF 拦截时 error.wafAction 为拦截动作
     */
    async postAjax(ctx, formData) {
      const url = ctx.endpoint + "?rnd=" + Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AJAX_TIMEOUT_MS);

      let text;
      try {
        const resp = await fetch(url, {
          method: "POST",
          body: formData,
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest" },
          signal: controller.signal
        });
        /* AWS WAF 拦截：HTTP 202 + 空响应体 + x-amzn-waf-action 头（同源请求可直接读取该头）。
         * 必须在 resp.ok 判断之前识别——202 属于 2xx，否则会落到“不是 JSON”的笼统错误里。 */
        const wafAction = resp.headers.get("x-amzn-waf-action");
        if (wafAction) {
          const err = new Error(`blocked by Caspio security check (AWS WAF: ${wafAction})`);
          err.wafAction = wafAction;
          err.kind = F.SYSTEM;
          throw err;
        }
        if (!resp.ok) {
          console.warn("[Caspio Assistant][AJAX] HTTP 非 200:", resp.status);
          const err = new Error("HTTP " + resp.status);
          err.kind = QP.classifyHttpStatus(resp.status);
          throw err;
        }
        text = (await resp.text()).trim();
      } catch (e) {
        if (e && (e.wafAction || e.kind)) throw e; /* 上面已经分类过的错误原样抛出 */
        /* 其余都是请求没有得到完整应答：超时、断网、连接被重置——稍后重试即可 */
        const err = new Error(e && e.name === "AbortError"
          ? `no response from Caspio within ${AJAX_TIMEOUT_MS / 1000} s`
          : (e && e.message ? e.message : String(e)));
        err.kind = F.TRANSIENT;
        throw err;
      } finally {
        clearTimeout(timer);
      }

      /* 兼容 base64 包裹（SearchForm 类响应会 base64，UpdateRow/GetRowData 一般为裸 JSON） */
      if (text && text[0] !== "{") {
        try {
          const decoded = atob(text);
          if (decoded && decoded.trim()[0] === "{") text = decoded;
        } catch (e) {
          /* 非 base64，保持原样 */
        }
      }
      try {
        return JSON.parse(text);
      } catch (e) {
        console.warn("[Caspio Assistant][AJAX] 响应无法解析为 JSON，前 120 字符:", text.slice(0, 120));
        const err = new Error("unexpected response from Caspio (not JSON)");
        err.kind = F.SYSTEM;
        throw err;
      }
    }
  };

  CA.ajax = {
    getAjaxConfig,
    extractPageContext,
    submit: (ctx, ajaxCfg, op) => AjaxEngine.submit(ctx, ajaxCfg, op),
    /* 以下导出仅供排查与测试使用 */
    pickRow,
    describeResponse,
    cellValue
  };
})(globalThis.CaspioAssistant = globalThis.CaspioAssistant || {}, globalThis.CaspioShared, globalThis.CaspioQueuePolicy);
