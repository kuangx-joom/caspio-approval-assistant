/**
 * 端到端测试的公共设施
 *
 * 用 Playwright 驱动一个真实的 Chromium，加载本仓库这个未打包的扩展，配合 mock-server.js
 * 模拟的 Caspio 与商家站点，跑完整的审阅流程。
 *
 * 依赖（都不是本仓库的 npm 依赖，测试找不到它们时会自动跳过）：
 * - playwright-core：依次尝试 环境变量 PLAYWRIGHT_CORE_PATH → 本地 node_modules →
 *   全局安装的 @playwright/cli 自带的那一份；
 * - Chromium：环境变量 CHROMIUM_PATH → Playwright 缓存目录（%LOCALAPPDATA%/ms-playwright）里最新的一份。
 *   必须是 Chromium 而不是正式版 Chrome：新版 Chrome 已不支持用命令行参数加载未打包扩展。
 *
 * 工具栏在“封闭的” Shadow DOM 里，页面脚本（以及 Playwright 的普通选择器）都够不着它——
 * 这正是设计意图（被审阅的网站不能自己去点审批按钮）。测试通过 Chrome DevTools 协议读取它的内容，
 * 并按按钮的实际屏幕坐标发真实的鼠标点击，顺带验证了工具栏确实可见、可点。
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const EXTENSION_DIR = path.resolve(__dirname, "..", "..");
const HOST_ID = "caspio-approval-overlay-host";

/** 加载 playwright-core；找不到返回 null。 */
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    "playwright-core",
    "playwright",
    process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules", "@playwright", "cli", "node_modules", "playwright-core")
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = require(candidate);
      if (mod && mod.chromium) return mod;
    } catch (e) {
      /* 试下一个 */
    }
  }
  return null;
}

/** 查找可用的 Chromium 可执行文件；找不到返回 null（交给 Playwright 用它自己的默认值）。 */
function findChromium() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "ms-playwright"));
  if (!cache || !fs.existsSync(cache)) return null;
  const builds = fs.readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const build of builds) {
    for (const rel of [["chrome-win64", "chrome.exe"], ["chrome-win", "chrome.exe"], ["chrome-linux", "chrome"],
      ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"]]) {
      const exe = path.join(cache, build, ...rel);
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

const playwright = loadPlaywright();
const chromiumPath = findChromium();

/** 端到端测试是否可以运行；不能运行时 skipReason 说明原因。 */
const available = !!playwright;
const skipReason = available ? "" : "playwright-core was not found (set PLAYWRIGHT_CORE_PATH or run: npm i -D playwright-core)";

/** 轮询等待条件成立。 */
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + (timeoutMs || 10000);
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      lastError = e;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for: ${label || "condition"}` +
    (lastError ? ` (last error: ${lastError.message})` : "") +
    (last !== undefined && typeof last !== "function" ? ` (last value: ${JSON.stringify(last)})` : ""));
}

/* ====== 通过 DevTools 协议读取 / 点击工具栏 ====== */

function attr(node, name) {
  const a = node.attributes || [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === name) return a[i + 1];
  return undefined;
}
function hasClass(node, cls) {
  return String(attr(node, "class") || "").split(/\s+/).includes(cls);
}
function findNode(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of [].concat(node.shadowRoots || [], node.children || [])) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}
function findAll(node, predicate, out) {
  const list = out || [];
  if (!node) return list;
  if (predicate(node)) list.push(node);
  for (const child of [].concat(node.shadowRoots || [], node.children || [])) findAll(child, predicate, list);
  return list;
}
function textOf(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.nodeValue || "";
  return (node.children || []).map(textOf).join("");
}

/**
 * 在一个 CDP 会话里定位工具栏并执行回调。
 * @returns {Promise<*>} 回调的返回值；页面上没有工具栏时返回 null
 */
async function withOverlay(page, callback) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const host = findNode(root, (n) => attr(n, "id") === HOST_ID);
    if (!host || !host.shadowRoots || !host.shadowRoots.length) return null;
    const bar = findNode(host.shadowRoots[0], (n) => hasClass(n, "cao-bar"));
    if (!bar) return null;
    return await callback(cdp, bar, host, root);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * 读取工具栏当前显示的内容。
 * @returns {Promise<null|{text:string, buttons:string[], chip:string, chipClass:string,
 *   dupBanner:string, hasDupNone:boolean, hostParent:string}>} 没有工具栏时返回 null
 */
function readOverlay(page) {
  return withOverlay(page, async (cdp, bar, host, root) => {
    const chip = findNode(bar, (n) => hasClass(n, "cao-pending"));
    const banner = findNode(bar, (n) => hasClass(n, "cao-dup-banner"));
    const html = findNode(root, (n) => n.nodeName === "HTML");
    return {
      text: textOf(bar).replace(/\s+/g, " ").trim(),
      buttons: findAll(bar, (n) => n.nodeName === "BUTTON").map((b) => textOf(b).trim()),
      chip: chip ? textOf(chip).trim() : "",
      chipClass: chip ? attr(chip, "class") : "",
      dupBanner: banner ? textOf(banner).replace(/\s+/g, " ").trim() : "",
      hasDupNone: !!findNode(bar, (n) => hasClass(n, "cao-dup-none")),
      /* 宿主应当直接挂在 <html> 下 */
      hostIsChildOfHtml: !!html && (html.children || []).some((c) => c.nodeId === host.nodeId),
      htmlClass: html ? attr(html, "class") || "" : ""
    };
  }).catch(() => null);
}

/** 等待工具栏满足条件，返回满足条件时的内容。 */
function waitOverlay(page, predicate, timeoutMs, label) {
  return waitFor(async () => {
    const overlay = await readOverlay(page);
    return overlay && predicate(overlay) ? overlay : null;
  }, timeoutMs || 15000, label || "overlay state");
}

/** 等待页面上没有工具栏。 */
function waitNoOverlay(page, timeoutMs) {
  return waitFor(async () => (await readOverlay(page)) === null, timeoutMs || 10000, "overlay to disappear");
}

/**
 * 点击工具栏上指定文字的按钮：取按钮的实际屏幕坐标，发一次真实（isTrusted）的鼠标点击。
 *
 * 直接用 DevTools 协议的 Input.dispatchMouseEvent，而不是 Playwright 的 page.mouse.click：
 * 后者在点击之后会等待“由这次点击引发的导航”完成，而审批按钮引发的导航有可能迟迟不提交
 * （“下一页打不开”正是要测试的场景之一），那样 page.mouse.click 就永远不返回。
 */
async function clickOverlay(page, buttonText) {
  const clicked = await withOverlay(page, async (cdp, bar) => {
    const btn = findAll(bar, (n) => n.nodeName === "BUTTON").find((b) => textOf(b).trim() === buttonText);
    if (!btn) throw new Error(`Overlay button not found: "${buttonText}" (have: ${findAll(bar, (n) => n.nodeName === "BUTTON").map((b) => textOf(b).trim()).join(" | ")})`);
    const { model } = await cdp.send("DOM.getBoxModel", { nodeId: btn.nodeId });
    const q = model.content;
    const point = { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    return true;
  });
  if (!clicked) throw new Error(`No overlay on the page when clicking "${buttonText}"`);
}

/**
 * 不经过 DevTools 协议、改由扩展自己读取审阅标签页上的工具栏。
 *
 * 用途：标签页有一个迟迟不提交的导航挂起时，Chromium 不会应答发给该页面的 DevTools 命令
 * （页面本身仍在正常运行），readOverlay 会一直等下去。这里让 Service Worker 用
 * chrome.scripting.executeScript 在该标签页里执行一段函数，并用 chrome.dom.openOrClosedShadowRoot
 * 取得封闭的 Shadow DOM（这个接口只对扩展开放，页面脚本用不了）。
 *
 * @param {Object} h - launch() 返回的句柄
 * @returns {Promise<null|{text:string, buttons:Array<{text:string, x:number, y:number}>}>}
 *   按钮带有屏幕坐标，供 clickAt 使用
 */
async function readOverlayViaExtension(h) {
  const workers = h.context.serviceWorkers();
  return workers[workers.length - 1].evaluate(async (hostId) => {
    const session = (await chrome.storage.local.get("caspioSession")).caspioSession;
    if (!session || session.targetTabId == null) return null;
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: session.targetTabId },
      args: [hostId],
      func: (id) => {
        const host = document.getElementById(id);
        const root = host && chrome.dom.openOrClosedShadowRoot(host);
        const bar = root && root.querySelector(".cao-bar");
        if (!bar) return null;
        return {
          text: bar.textContent.replace(/\s+/g, " ").trim(),
          buttons: Array.from(bar.querySelectorAll("button")).map((b) => {
            const r = b.getBoundingClientRect();
            return { text: b.textContent.trim(), x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })
        };
      }
    });
    return injection ? injection.result : null;
  }, HOST_ID);
}

/** 在页面的指定坐标发一次真实的鼠标点击（输入事件由浏览器进程分发，导航挂起时也能送达）。 */
async function clickAt(page, x, y) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** 读取工具栏主体的若干计算样式，用来确认样式确实生效、且没有被页面样式污染。 */
function overlayStyles(page) {
  return withOverlay(page, async (cdp, bar) => {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const pick = async (nodeId, names) => {
      const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
      const out = {};
      for (const p of computedStyle) if (names.includes(p.name)) out[p.name] = p.value;
      return out;
    };
    const firstButton = findNode(bar, (n) => n.nodeName === "BUTTON");
    const { model } = await cdp.send("DOM.getBoxModel", { nodeId: bar.nodeId });
    return {
      bar: await pick(bar.nodeId, ["display", "background-image", "color", "position"]),
      button: firstButton ? await pick(firstButton.nodeId, ["color", "background-color"]) : null,
      top: model.border[1],
      height: model.height,
      width: model.width
    };
  });
}

/**
 * 在页面的“扩展内容脚本的隔离世界”里执行表达式。
 * 用来以该标签页的身份向后台发消息（例如伪造一条过期的决定），验证后台自己的核对逻辑。
 */
async function evalInContentScript(page, expression) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const contexts = [];
    cdp.on("Runtime.executionContextCreated", (e) => contexts.push(e.context));
    await cdp.send("Runtime.enable");
    const ctx = await waitFor(() => contexts.find((c) =>
      c.auxData && c.auxData.type === "isolated" && String(c.origin || "").startsWith("chrome-extension://")), 5000, "content script context");
    const result = await cdp.send("Runtime.evaluate", { contextId: ctx.id, expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error("content script evaluation failed: " + JSON.stringify(result.exceptionDetails));
    return result.result.value;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/* ====== 启动浏览器 ====== */

/**
 * 启动一个加载了扩展的全新浏览器（全新的用户数据目录，storage 为空）。
 *
 * @param {Object} server - createMockServer() 的返回值
 * @param {{stubDownloads?:boolean}} [options] - stubDownloads（默认 true）：把 chrome.downloads.download
 *   换成只记录参数的桩，避免真的往磁盘写文件；传 false 时下载会落到本次测试的临时目录里
 * @returns {Promise<Object>} 测试用的句柄
 */
async function launch(server, options) {
  const opts = Object.assign({ stubDownloads: true }, options || {});
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "caspio-e2e-"));
  const downloadsDir = path.join(userDataDir, "e2e-downloads");
  fs.mkdirSync(downloadsDir, { recursive: true });
  /* 把浏览器的默认下载目录指到临时目录，确保测试绝不会往用户真实的“下载”文件夹里写文件 */
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadsDir, prompt_for_download: false, directory_upgrade: true }
  }));

  const context = await playwright.chromium.launchPersistentContext(userDataDir, {
    executablePath: chromiumPath || undefined,
    headless: true,
    downloadsPath: downloadsDir,
    viewport: { width: 1280, height: 800 },
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--host-resolver-rules=MAP *.caspio.com 127.0.0.1, MAP *.test 127.0.0.1"
    ]
  });

  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 20000 });
  const extensionId = new URL(sw.url()).host;

  /** 取当前的 Service Worker（它可能被浏览器回收后重启，句柄会变）。 */
  const worker = async () => {
    const workers = context.serviceWorkers();
    if (workers.length) return workers[workers.length - 1];
    return context.waitForEvent("serviceworker", { timeout: 20000 });
  };

  const handle = {
    context,
    extensionId,
    downloadsDir,

    /** 读取扩展的全部 chrome.storage.local 内容。 */
    async storage() {
      return (await worker()).evaluate(() => chrome.storage.local.get(null));
    },
    /** 写入 chrome.storage.local（用于预置旧版本遗留的数据）。 */
    async setStorage(items) {
      return (await worker()).evaluate((x) => chrome.storage.local.set(x), items);
    },
    /** 审核日志条目（按决定时间排序）。 */
    async logs() {
      const all = await handle.storage();
      return Object.keys(all).filter((k) => k.startsWith("caspioLog:")).sort().map((k) => all[k]);
    },
    /** 待执行操作。 */
    async ops() {
      const all = await handle.storage();
      return Object.keys(all).filter((k) => k.startsWith("caspioOp:")).sort().map((k) => Object.assign({ key: k }, all[k]));
    },
    /** 被桩记录下来的下载请求：[{filename, csv}]。 */
    async downloads() {
      const calls = await (await worker()).evaluate(() => self.__e2eDownloads || []);
      return calls.map((c) => ({
        filename: c.filename,
        csv: Buffer.from(String(c.url).split("base64,")[1] || "", "base64").toString("utf8")
      }));
    },

    /** 打开模拟的 Caspio DataPage 并等待结果表渲染出来。 */
    async openCaspio(which, waitForTable) {
      const page = await context.newPage();
      page.on("dialog", (d) => d.accept().catch(() => {}));
      await page.goto(server.caspioUrl(which));
      if (waitForTable !== false) await page.waitForSelector("a.cbResultSetActionsLinks", { timeout: 15000 });
      return page;
    },

    /**
     * 在 Caspio 页面上点击某条记录的商家链接，开始审阅会话。
     * @returns {Promise<Page>} 浏览器新开的审阅标签页
     */
    async startReview(caspioPage, recordId) {
      const [popup] = await Promise.all([
        context.waitForEvent("page", { timeout: 15000 }),
        caspioPage.click(`tr[data-id="${recordId}"] a.store-link`)
      ]);
      return popup;
    },

    /** Caspio 页面顶部状态条的文字（没有状态条时为空串）。 */
    async statusBar(caspioPage) {
      return caspioPage.evaluate(() => {
        const bar = document.getElementById("caspio-assistant-status");
        return bar ? bar.textContent : "";
      });
    },

    async close() {
      await context.close().catch(() => {});
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };

  if (opts.stubDownloads) {
    await sw.evaluate(() => {
      self.__e2eDownloads = [];
      chrome.downloads.download = (options) => {
        self.__e2eDownloads.push({ filename: options.filename, url: options.url });
        return Promise.resolve(self.__e2eDownloads.length);
      };
    });
  }
  return handle;
}

module.exports = {
  available,
  skipReason,
  launch,
  waitFor,
  readOverlay,
  waitOverlay,
  waitNoOverlay,
  clickOverlay,
  readOverlayViaExtension,
  clickAt,
  overlayStyles,
  evalInContentScript,
  EXTENSION_DIR
};
