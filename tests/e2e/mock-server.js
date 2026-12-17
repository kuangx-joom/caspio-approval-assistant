/**
 * 端到端测试用的模拟服务器
 *
 * 一个本地 HTTP 服务器同时扮演两种角色，按请求的 Host 头区分：
 * - *.caspio.com   → 模拟的 Caspio DataPage（结果表、GetRowData / UpdateRow、AWS WAF 质询、内联编辑界面）；
 * - 其他任何主机名 → 模拟的商家网站（审阅目标页）。
 * 测试启动 Chromium 时用 --host-resolver-rules 把这些主机名都解析到 127.0.0.1。
 *
 * 模拟的依据是扩展代码实际依赖的那些约定（均来自真实页面的抓包与代码中的选择器）：
 * - 初始 HTML 只是一个空壳，结果表由脚本稍后渲染（renderDelayMs 可调）；
 * - 每行有 a.cbResultSetActionsLinks[title^="Edit"]，href 中带 appSession / PageID /
 *   cbCurrentPageSize / Mod0RecordID；单元格内有 <span data-tabular-html-cell-label>列名:</span>；
 * - 内联脚本文本中有 "dpFolderKey":"…" 、"antiForgeryToken":"…" 等初始化参数；
 * - AJAX 为 multipart/form-data 的 POST，响应为 {"rows":{"pk_id<记录ID>":{字段:{inp,out}}}}；
 * - 服务器按 CurrentRecordIndex 定位行（序号与记录对不上时返回的是别的记录）；
 * - UpdateRow 中没有回传的可编辑字段会被清空（真实 Caspio 的破坏性行为，测试据此验证扩展确实原样回传了）。
 *
 * 这是对 Caspio 行为的模拟而不是 Caspio 本身：它能验证扩展的流程、状态机与各模块之间的配合，
 * 不能代替在真实 DataPage 上的验证。
 */
"use strict";

const http = require("http");

/** 两个 DataPage 的部署 ID 与可编辑字段，与 caspio/config.js 保持一致。 */
const DATAPAGES = {
  "111d6000ed43124f32b24bd99611": {
    approvalField: "CatmanApproval",
    approvalLabel: "Catman Approval",
    options: ["Approved without KAM", "Approved with KAM", "Declined"],
    editable: ["CatmanApproval", "TargetMarket", "LeadSource", "Note", "BusinessLine"]
  },
  "111d6000f90d0b783d8f420784b1": {
    approvalField: "TargetMarket",
    approvalLabel: "Target Market",
    options: ["OK (approved)", "Declined"],
    editable: ["Origin", "KeyCategory", "TargetMarket", "DeclineReason", "Note"]
  }
};

const FORM_ID = "_7ff826731d4785";
const APP_SESSION = "MOCKSESSION0123456789ABCDEF";
const FOLDER_KEY = "MOCKFOLDERKEY0123456789";
const REQUEST_TOKEN = "MOCKANTIFORGERYTOKEN";

/**
 * 解析 multipart/form-data 请求体（只处理文本字段，足够覆盖扩展与模拟页面发出的请求）。
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {Object<string,string>}
 */
function parseMultipart(body, contentType) {
  const fields = {};
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!match) return fields;
  const boundary = "--" + (match[1] || match[2]);
  for (const part of body.toString("utf8").split(boundary)) {
    const sep = part.indexOf("\r\n\r\n");
    if (sep === -1) continue;
    const name = /name="([^"]*)"/i.exec(part.slice(0, sep));
    if (!name) continue;
    fields[name[1]] = part.slice(sep + 4).replace(/\r\n$/, "");
  }
  return fields;
}

/** HTML 转义。 */
function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 创建模拟服务器。
 * @returns {Promise<Object>} 服务器对象：{ port, state, seed(), caspioUrl(), shopUrl(), close(), ... }
 */
async function createMockServer() {
  const state = {
    /** 结果表在页面加载后多少毫秒才渲染出来（模拟 Caspio 通过 AJAX 加载结果）。 */
    renderDelayMs: 0,
    /**
     * AJAX 行为：
     * - ok            正常；
     * - http500       一律返回 HTTP 500；
     * - notjson       返回 HTML（模拟会话过期后的登录页）；
     * - refuse-ext    UpdateRow 不保存，除非请求来自模拟页面自己的内联编辑界面（用来逼扩展回退到 UI 引擎）；
     * - refuse-all    UpdateRow 一律不保存；
     * - waf-challenge 返回 202 + x-amzn-waf-action: challenge，直到浏览器带上新的 aws-waf-token；
     * - waf-captcha   同上但动作为 captcha（扩展无法静默恢复）。
     */
    ajaxMode: "ok",
    /** 每个 AJAX 请求额外延迟的毫秒数。 */
    ajaxDelayMs: 0,
    /** 当前有效的 WAF 令牌；浏览器 cookie 与之相同才放行（仅 waf-* 模式下检查）。 */
    wafToken: "token-0",
    /** 记录：id → 各字段的值，另有 url（商家链接）与 duplicates（历史重复信息的 HTML）。 */
    records: new Map(),
    /** 记录在结果表中的顺序。 */
    order: [],
    /** 收到的全部 AJAX 请求（测试用它断言扩展到底发了什么）。 */
    requests: [],
    /** 商家站点收到的页面请求：{host, url}。 */
    shopHits: []
  };

  /** 把一条记录转成 Caspio 行数据的形状。 */
  function rowJson(id) {
    const rec = state.records.get(String(id));
    const row = { PK_ID: String(id) };
    for (const [field, value] of Object.entries(rec.fields)) row[field] = { inp: value, out: value };
    return { ["pk_id" + id]: row };
  }

  /** 处理一个 Caspio AJAX 请求，返回 { status, headers, body }。 */
  function handleAjax(dpId, fields, cookies) {
    state.requests.push({ dpId, action: fields.AjaxAction, fields, at: Date.now() });
    const json = (obj) => ({ status: 200, headers: { "content-type": "application/javascript" }, body: JSON.stringify(obj) });

    if (state.ajaxMode === "waf-challenge" || state.ajaxMode === "waf-captcha") {
      if (cookies["aws-waf-token"] !== state.wafToken) {
        return {
          status: 202,
          headers: { "x-amzn-waf-action": state.ajaxMode === "waf-captcha" ? "captcha" : "challenge" },
          body: ""
        };
      }
    }
    if (state.ajaxMode === "http500") return { status: 500, headers: {}, body: "Internal Server Error" };
    if (state.ajaxMode === "notjson") return { status: 200, headers: { "content-type": "text/html" }, body: "<html><body>Please log in</body></html>" };

    const dp = DATAPAGES[dpId];
    if (!dp || fields.cbUniqueFormId !== FORM_ID || fields.dpFolderKey !== FOLDER_KEY) {
      return json({ rows: {}, responseText: "Invalid form identifiers" });
    }
    const idByIndex = state.order[Number(fields.CurrentRecordIndex) - 1];

    if (fields.AjaxAction === "GetRowData") {
      if (fields.appSession !== APP_SESSION) return json({ rows: {}, responseText: "Session expired" });
      /* 与真实 Caspio 一样按行序号定位：序号错位时返回的是别的记录 */
      return json({ rows: idByIndex ? rowJson(idByIndex) : {}, responseText: "" });
    }

    if (fields.AjaxAction === "UpdateRow") {
      if (fields.RequestToken !== REQUEST_TOKEN) return json({ rows: {}, responseText: "Invalid request token" });
      const recordId = fields.Mod0recordID;
      if (!idByIndex || String(idByIndex) !== String(recordId)) {
        return json({ rows: {}, responseText: "Record index does not match record id" });
      }
      const fromMockUi = fields.MockUi === "1";
      const refuse = state.ajaxMode === "refuse-all" || (state.ajaxMode === "refuse-ext" && !fromMockUi);
      if (!refuse) {
        const rec = state.records.get(String(recordId));
        for (const field of dp.editable) {
          /* 没有回传的可编辑字段被清空 */
          rec.fields[field] = Object.prototype.hasOwnProperty.call(fields, "InlineEdit" + field) ? fields["InlineEdit" + field] : "";
        }
      }
      return json({ rows: rowJson(recordId), responseText: "" });
    }
    return json({ rows: {}, responseText: "Unknown action" });
  }

  /** 模拟 DataPage 的 HTML 空壳。 */
  function caspioShell(dpId, origin) {
    const init = {
      appSession: APP_SESSION,
      dpFolderKey: FOLDER_KEY,
      antiForgeryToken: REQUEST_TOKEN,
      stylePublicId: "MOCKSTYLE",
      proxyUrl: `${origin}/dp/${dpId}`
    };
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Mock DataPage ${dpId}</title></head>
<body><div id="app">Loading…</div>
<script>var dataPageReady = ${JSON.stringify(init)}; var MOCK = ${JSON.stringify({ dpId, formId: FORM_ID, renderDelayMs: state.renderDelayMs, dp: DATAPAGES[dpId] })};</script>
<script src="/mock-caspio.js"></script></body></html>`;
  }

  /**
   * 模拟 DataPage 的页面脚本：延迟渲染结果表，并实现一个最小的内联编辑界面
   * （点击 Edit → 审批下拉框 + Update 按钮；点击下拉框弹出 #dropbox-body，里面是 .Option 选项）。
   */
  const CASPIO_PAGE_SCRIPT = `
(function () {
  var dp = MOCK.dp;
  function cell(label, html) {
    return '<td><span data-tabular-html-cell-label class="cbResultSetLabel">' + label + ':</span>' + html + '</td>';
  }
  function renderRow(r) {
    var editHref = location.origin + '/dp/' + MOCK.dpId + '?appSession=' + dataPageReady.appSession +
      '&PageID=2&cbCurrentPageSize=500&Mod0RecordID=' + r.id;
    return '<tr data-id="' + r.id + '">' +
      cell('Company', r.fields.Company) +
      cell('Store', '<a class="store-link" href="' + r.url + '" target="_blank">' + r.url + '</a>') +
      cell(dp.approvalLabel, r.fields[dp.approvalField] || '') +
      cell('Duplicates: what happened before', r.duplicates) +
      '<td><a class="cbResultSetActionsLinks" title="Edit" data-cb-name="InlineEdit" href="' + editHref + '">Edit</a></td></tr>';
  }
  function render(rows) {
    document.getElementById('app').innerHTML =
      '<table id="cbTable' + MOCK.formId + '"><tbody>' + rows.map(renderRow).join('') + '</tbody></table>';
  }
  function load() {
    fetch('/api/rows').then(function (r) { return r.json(); }).then(function (rows) {
      window.__rows = rows;
      setTimeout(function () { render(rows); }, MOCK.renderDelayMs);
    });
  }

  /* ---- 内联编辑 ---- */
  document.addEventListener('click', function (event) {
    var edit = event.target.closest && event.target.closest('a.cbResultSetActionsLinks');
    if (!edit) return;
    event.preventDefault();
    var tr = edit.closest('tr');
    var id = tr.getAttribute('data-id');
    var index = Array.prototype.indexOf.call(tr.parentNode.children, tr) + 1;
    fetch('/api/rows').then(function (r) { return r.json(); }).then(function (rows) {
      var rec = rows.filter(function (x) { return String(x.id) === id; })[0];
      var td = tr.children[2];
      var html = '<span data-tabular-html-cell-label class="cbResultSetLabel">' + dp.approvalLabel + ':</span>' +
        '<select name="InlineEdit' + dp.approvalField + '"><option value=""></option>' +
        dp.options.map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join('') + '</select>';
      dp.editable.forEach(function (f) {
        if (f !== dp.approvalField) html += '<input type="hidden" name="InlineEdit' + f + '" value="' + String(rec.fields[f] || '').replace(/"/g, '&quot;') + '">';
      });
      html += '<input type="button" name="Mod0InlineEdit" value="Update">';
      td.innerHTML = html;
      var select = td.querySelector('select');
      select.value = rec.fields[dp.approvalField] || '';
      select.addEventListener('mousedown', function (e) {
        e.preventDefault();
        if (document.getElementById('dropbox-body')) return;
        var box = document.createElement('div');
        box.id = 'dropbox-body';
        dp.options.forEach(function (o) {
          var opt = document.createElement('div');
          opt.className = 'Option'; opt.title = o; opt.textContent = o;
          opt.addEventListener('click', function () { select.value = o; box.remove(); });
          box.appendChild(opt);
        });
        document.body.appendChild(box);
      });
      td.querySelector('input[name="Mod0InlineEdit"]').addEventListener('click', function () {
        var fd = new FormData();
        fd.append('cbUniqueFormId', MOCK.formId);
        fd.append('dpFolderKey', dataPageReady.dpFolderKey);
        fd.append('RequestToken', dataPageReady.antiForgeryToken);
        fd.append('AjaxAction', 'UpdateRow');
        fd.append('CurrentRecordIndex', String(index));
        fd.append('Mod0recordID', id);
        fd.append('MockUi', '1');
        td.querySelectorAll('[name^="InlineEdit"]').forEach(function (el) { fd.append(el.name, el.value); });
        fetch(location.origin + '/dp/' + MOCK.dpId, { method: 'POST', body: fd }).then(function (r) { return r.json(); }).then(function (json) {
          var row = json.rows['pk_id' + id];
          var value = row ? row[dp.approvalField].inp : '';
          td.innerHTML = '<span data-tabular-html-cell-label class="cbResultSetLabel">' + dp.approvalLabel + ':</span>' + value;
        });
      });
    });
  }, true);

  load();
})();`;

  /** 模拟商家页面。查询参数：csp=1 严格内容安全策略；hydrate=1 整页重渲染；nostore=1 禁用往返缓存。 */
  function shopPage(host, url) {
    const path = url.pathname;
    const hydrate = url.searchParams.get("hydrate") === "1"
      ? `<script>
           /* 模拟整页水合的前端框架：重写 <body>，并删掉 <html> 下它不认识的子节点，同时覆盖 <html> 的 class */
           setTimeout(function () {
             var fresh = document.createElement('body');
             fresh.innerHTML = '<h1 id="shop">hydrated ${esc(host)}</h1>';
             document.documentElement.replaceChild(fresh, document.body);
             Array.prototype.slice.call(document.documentElement.children).forEach(function (el) {
               if (el.tagName !== 'HEAD' && el.tagName !== 'BODY') el.remove();
             });
             document.documentElement.className = 'app-root';
             window.__hydrated = true;
           }, 300);
         </script>`
      : "";
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(host)}${esc(path)}</title>
<style>div, span, button { color: rgb(1, 2, 3) !important; } html > div { display: none !important; }</style></head>
<body><h1 id="shop">${esc(host)}${esc(path)}</h1>
<p><a id="about" href="/about">About this shop</a></p>
<p style="height: 1500px">Long page content</p>${hydrate}</body></html>`;
  }

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();
    const url = new URL(req.url, `http://${req.headers.host}`);
    const origin = `http://${req.headers.host}`;
    const cookies = {};
    String(req.headers.cookie || "").split(";").forEach((pair) => {
      const i = pair.indexOf("=");
      if (i > 0) cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    });
    const send = (status, headers, body) => { res.writeHead(status, headers); res.end(body); };

    /* ---------- Caspio ---------- */
    if (host.endsWith(".caspio.com")) {
      if (url.pathname === "/mock-caspio.js") return send(200, { "content-type": "text/javascript" }, CASPIO_PAGE_SCRIPT);
      if (url.pathname === "/api/rows") {
        const rows = state.order.map((id) => ({ id, ...state.records.get(String(id)) }));
        return send(200, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(rows));
      }
      const dpMatch = /^\/dp\/([a-z0-9]+)/i.exec(url.pathname);
      if (dpMatch && req.method === "POST") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const fields = parseMultipart(Buffer.concat(chunks), req.headers["content-type"]);
          const out = handleAjax(dpMatch[1], fields, cookies);
          setTimeout(() => send(out.status, out.headers, out.body), state.ajaxDelayMs);
        });
        return;
      }
      if (dpMatch) {
        /* 页面导航：真实环境里 WAF 的质询页会在这里运行并写入新的 aws-waf-token（JS 可读，非 HttpOnly） */
        return send(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": `aws-waf-token=${state.wafToken}; Path=/`
        }, caspioShell(dpMatch[1], origin));
      }
      return send(200, { "content-type": "text/html; charset=utf-8" },
        "<!DOCTYPE html><html><head><title>Caspio (not a DataPage)</title></head><body><h1>Some other Caspio page</h1></body></html>");
    }

    /* ---------- 商家站点 ---------- */
    state.shopHits.push({ host, url: req.url });
    if (url.pathname === "/hang") return; /* 永不应答：模拟迟迟打不开的页面 */
    /* 204 No Content：浏览器会中止这次导航并停在原页面（与链接触发文件下载时的表现相同） */
    if (url.pathname === "/nocontent") return send(204, {}, "");
    if (url.pathname === "/favicon.ico") return send(404, {}, "");
    const headers = { "content-type": "text/html; charset=utf-8" };
    if (url.searchParams.get("csp") === "1") headers["content-security-policy"] = "default-src 'none'; style-src 'self'; script-src 'none'";
    if (url.searchParams.get("nostore") === "1") headers["cache-control"] = "no-store";
    return send(200, headers, shopPage(host, url));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  /** 另找一个当前没有程序监听的端口，用来模拟“连接被拒绝”的失效链接。 */
  const deadPort = await new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });

  return {
    port,
    deadPort,
    state,
    DATAPAGES,
    /** DataPage 地址。which: 1 = Catman 审批页，2 = Initial application sorting。 */
    caspioUrl(which) {
      const id = Object.keys(DATAPAGES)[(which || 1) - 1];
      return `http://c1.caspio.com:${port}/dp/${id}`;
    },
    /** 一个不是 DataPage 的 Caspio 页面。 */
    otherCaspioUrl() {
      return `http://c1.caspio.com:${port}/account/settings`;
    },
    shopUrl(name, pathAndQuery) {
      return `http://${name}.test:${port}${pathAndQuery || "/"}`;
    },
    deadUrl() {
      return `http://dead.test:${deadPort}/`;
    },
    /**
     * 重置状态并填入记录。
     * @param {Array<{url:string, duplicates?:string, fields?:Object}>} specs - 每条记录的商家链接等
     * @returns {string[]} 记录 ID 列表（从 1001 起）
     */
    seed(specs) {
      state.renderDelayMs = 0;
      state.ajaxMode = "ok";
      state.ajaxDelayMs = 0;
      state.wafToken = "token-0";
      state.records = new Map();
      state.order = [];
      state.requests = [];
      state.shopHits = [];
      specs.forEach((spec, i) => {
        const id = String(1001 + i);
        state.records.set(id, {
          url: spec.url,
          duplicates: spec.duplicates == null ? "NULL" : spec.duplicates,
          fields: Object.assign({
            Company: `Company ${i + 1} 测试公司`,
            CatmanApproval: "",
            TargetMarket: "",
            LeadSource: `Lead ${i + 1}`,
            Note: `Note for ${id}`,
            BusinessLine: "Electronics",
            Origin: "CN",
            KeyCategory: "Home",
            DeclineReason: ""
          }, spec.fields || {})
        });
        state.order.push(id);
      });
      return state.order.slice();
    },
    /** 取某条记录当前在“服务器”上的字段值。 */
    record(id) {
      return state.records.get(String(id)).fields;
    },
    /** 指定动作的 AJAX 请求列表。 */
    requestsOf(action) {
      return state.requests.filter((r) => r.action === action);
    },
    close() {
      return new Promise((resolve) => {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        server.close(() => resolve());
      });
    }
  };
}

module.exports = { createMockServer, DATAPAGES };
