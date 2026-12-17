/**
 * 端到端测试：完整的审阅流程与各类故障场景
 *
 * 运行：npm run test:e2e   （即 node --test "tests/e2e/*.test.js"；需要 playwright-core 与 Chromium，见 harness.js）
 * 每个用例都启动一个全新的浏览器（storage 为空），互不影响；用例之间共用同一个模拟服务器。
 */
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createMockServer } = require("./mock-server.js");
const H = require("./harness.js");

const opts = { skip: H.available ? false : H.skipReason, timeout: 180000 };
let server;

before(async () => {
  if (H.available) server = await createMockServer();
});
after(async () => {
  if (server) await server.close();
});

/**
 * 等到没有待执行操作为止，返回全部日志。
 * 必须先看到至少 minLogs 条日志：点击按钮之后，后台写入操作需要几毫秒，
 * 若此时就检查“队列是否为空”，会把“还没写进去”误判成“已经处理完”。
 */
async function waitQueueDrained(h, timeoutMs, minLogs) {
  await H.waitFor(async () => (await h.logs()).length >= (minLogs || 1) && (await h.ops()).length === 0,
    timeoutMs || 20000, "operation queue to drain");
  return h.logs();
}

test("完整流程：审批、跳过、全部结束后关闭审阅标签页并导出日志", opts, async (t) => {
  const ids = server.seed([
    { url: server.shopUrl("shop1"), duplicates: "PHONE_DUP x2 -&gt; 1 approved, 1 declined, last 14.10.2026<br>COMPANY_DUP x1 -&gt; 1 declined" },
    { url: server.shopUrl("shop2") },
    { url: server.shopUrl("shop3") }
  ]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);

  /* 第 1 条：进度、审批按钮、Duplicates 横幅（两行各自显示） */
  let overlay = await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"), 15000, "toolbar for item 1");
  assert.deepEqual(overlay.buttons, ["Approved without KAM", "Approved with KAM", "Declined", "Skip", "Stop"]);
  assert.match(overlay.dupBanner, /PHONE_DUP x2 -> 1 approved, 1 declined/);
  assert.match(overlay.dupBanner, /COMPANY_DUP x1 -> 1 declined/);
  assert.equal(overlay.hostIsChildOfHtml, true);
  assert.match(review.url(), /shop1\.test/);

  await H.clickOverlay(review, "Approved without KAM");

  /* 第 2 条：自动导航；该行 Duplicates 为 NULL → 显示 “No duplicates” */
  overlay = await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3"), 15000, "toolbar for item 2");
  assert.match(review.url(), /shop2\.test/);
  assert.equal(overlay.hasDupNone, true);
  assert.equal(overlay.dupBanner, "");
  await H.clickOverlay(review, "Declined");

  /* 第 3 条：跳过 → 全部结束，审阅标签页被关闭 */
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3"), 15000, "toolbar for item 3");
  const closed = review.waitForEvent("close", { timeout: 15000 });
  await H.clickOverlay(review, "Skip");
  await closed;

  /* 服务器上的结果：两条审批值已写入，其余可编辑字段原样保留（没有被清空） */
  const logs = await waitQueueDrained(h);
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved without KAM");
  assert.equal(server.record(ids[1]).CatmanApproval, "Declined");
  assert.equal(server.record(ids[2]).CatmanApproval, "");
  for (const id of ids.slice(0, 2)) {
    assert.equal(server.record(id).Note, `Note for ${id}`);
    assert.equal(server.record(id).BusinessLine, "Electronics");
    assert.equal(server.record(id).LeadSource.startsWith("Lead "), true);
  }

  /* 审核日志：2 条 Saved（AJAX，一次成功）+ 1 条 Skipped */
  assert.deepEqual(logs.map((l) => l.status), ["Saved", "Saved", "Skipped"]);
  assert.deepEqual(logs.map((l) => l.position), [1, 2, 3]);
  assert.equal(logs[0].method, "AJAX");
  assert.equal(logs[0].attempts, 1);
  assert.equal(logs[0].savedValue, "Approved without KAM");
  assert.equal(logs[0].company, "Company 1 测试公司");
  assert.equal(logs[0].error, "");

  /* Caspio 页面：状态条显示全部保存，行上有结果徽标，审批单元格显示已保存的值 */
  await H.waitFor(async () => (await h.statusBar(caspio)).includes("All 2 decisions saved"), 10000, "status bar done");
  const rowText = await caspio.evaluate((id) => document.querySelector(`tr[data-id="${id}"]`).textContent, ids[0]);
  assert.match(rowText, /✓ Saved: Approved without KAM/);
  assert.match(rowText, /Catman Approval:Approved without KAM/);

  /* 会话已结束并自动导出了一份 CSV：文件名带时间后缀，含 3 行数据与 BOM */
  const downloads = await H.waitFor(async () => {
    const d = await h.downloads();
    return d.length ? d : null;
  }, 10000, "automatic log export");
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^Caspio_review_log_\d{4}-\d{2}-\d{2}_\d{6}\.csv$/);
  assert.equal(downloads[0].csv.charCodeAt(0), 0xfeff);
  assert.equal(downloads[0].csv.trim().split("\r\n").length, 4);
  assert.match(downloads[0].csv, /"Company 1 测试公司"/);

  const all = await h.storage();
  assert.equal(all.caspioSession, undefined, "会话游标应已删除");
  assert.equal(all.caspioSessionItems, undefined);
  const endKey = Object.keys(all).find((k) => k.startsWith("caspioSessionEnd:"));
  assert.equal(all[endKey].exported, true);

  /* 每条审批恰好一次 GetRowData + 一次 UpdateRow，没有多余请求 */
  assert.equal(server.requestsOf("UpdateRow").length, 2);
  assert.equal(server.requestsOf("GetRowData").length, 2);
});

test("新一轮会话开始后旧工具栏作废；以旧标签页身份伪造的决定被后台拒绝", opts, async (t) => {
  const ids = server.seed([1, 2, 3, 4].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const reviewA = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(reviewA, (o) => o.text.includes("Review 1 / 4"));
  const sessionA = (await h.storage()).caspioSession.sessionId;

  /* 用户没有点 Stop，直接回到 Caspio 点了第 3 条的链接，开始新一轮 */
  await caspio.bringToFront();
  const reviewB = await h.startReview(caspio, ids[2]);
  await H.waitOverlay(reviewB, (o) => o.text.includes("Review 3 / 4"));
  const sessionB = (await h.storage()).caspioSession.sessionId;
  assert.notEqual(sessionA, sessionB);

  /* 旧标签页：工具栏自动变为“已被新会话取代”，不再有任何审批按钮 */
  const stale = await H.waitOverlay(reviewA, (o) => o.text.includes("newer review session"), 10000, "old toolbar to be invalidated");
  assert.deepEqual(stale.buttons, ["Close"]);

  /* 即使绕过界面、以旧标签页的身份直接给后台发消息，也必须被拒绝。
   * 第二条消息正是旧版的漏洞：旧版只看 currentIndex，会把这个决定记到新一轮的当前记录上。 */
  const send = (payload) => H.evalInContentScript(reviewA, `CaspioShared.sendMessage(${JSON.stringify(payload)})`);
  const r1 = await send({ action: "approvalSelected", choice: "Declined", sessionId: sessionA, index: 0, recordId: ids[0] });
  assert.equal(r1.status, "stale");
  const r2 = await send({ action: "approvalSelected", choice: "Declined", sessionId: sessionB, index: 2, recordId: ids[2] });
  assert.equal(r2.status, "stale");
  assert.match(r2.reason, /not the active review tab/);
  const r3 = await send({ action: "stopSession", sessionId: sessionA });
  assert.equal(r3.status, "stale", "旧标签页的 Stop 不应停掉新一轮会话");

  assert.equal((await h.ops()).length, 0);
  assert.equal((await h.logs()).length, 0);
  assert.equal(server.requestsOf("UpdateRow").length, 0);
  assert.equal((await h.storage()).caspioSession.sessionId, sessionB);

  /* 新标签页上的审批照常生效，并且记在正确的记录上 */
  await H.clickOverlay(reviewB, "Declined");
  await H.waitOverlay(reviewB, (o) => o.text.includes("Review 4 / 4"));
  await waitQueueDrained(h);
  assert.equal(server.record(ids[2]).CatmanApproval, "Declined");
  assert.equal(server.record(ids[0]).CatmanApproval, "");
});

test("后退到上一家的页面时不显示审批按钮；站内跳转再后退不受影响", opts, async (t) => {
  /* 第 1、2 条在同一个站点上（像两个 Amazon 卖家页面）：只按域名判断是分不出来的 */
  const ids = server.seed([
    { url: server.shopUrl("market", "/seller/1?nostore=1") },
    { url: server.shopUrl("market", "/seller/2") },
    { url: server.shopUrl("other") }
  ]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3") && o.buttons.includes("Declined"));

  /* 在这家店里点进子页面，再后退：始终是当前条目，审批按钮都在 */
  await review.click("#about");
  await H.waitFor(() => /\/about$/.test(review.url()), 10000, "in-site navigation");
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3") && o.buttons.includes("Declined"), 10000, "toolbar on sub-page");
  await review.goBack({ waitUntil: "commit" }).catch(() => {});
  await H.waitFor(() => /\/seller\/1/.test(review.url()), 10000, "back to seller 1");
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3") && o.buttons.includes("Declined"), 10000, "toolbar after in-site back");

  await H.clickOverlay(review, "Approved with KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"));
  assert.match(review.url(), /\/seller\/2/);

  /* 后退到第 1 条的页面：工具栏显示的是第 2 条，但页面是第 1 条的 → 不给审批按钮 */
  await review.goBack({ waitUntil: "commit" }).catch(() => {});
  await H.waitFor(() => /\/seller\/1/.test(review.url()), 10000, "back to seller 1 again");
  const stale = await H.waitOverlay(review, (o) => o.text.includes("not the current vendor"), 10000, "stale-page toolbar");
  assert.deepEqual(stale.buttons, ["Go to current vendor", "Stop"]);
  assert.match(stale.text, /Review 2 \/ 3/);

  /* 绕过界面直接发审批消息：后台也会因为“页面不属于当前条目”而拒绝 */
  const session = (await h.storage()).caspioSession;
  const forged = await H.evalInContentScript(review, `CaspioShared.sendMessage(${JSON.stringify({
    action: "approvalSelected", choice: "Declined", sessionId: session.sessionId, index: 1, recordId: ids[1]
  })})`);
  assert.equal(forged.status, "stale");
  assert.match(forged.reason, /does not belong to the current vendor/);
  assert.equal(server.record(ids[1]).CatmanApproval, "");

  /* “Go to current vendor” 回到第 2 条的页面，恢复正常 */
  await H.clickOverlay(review, "Go to current vendor");
  await H.waitFor(() => /\/seller\/2/.test(review.url()), 10000, "navigation to current vendor");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"));
  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && o.buttons.includes("Declined"));
  assert.match(review.url(), /other\.test/);

  /* 再后退（这次上一页可以从往返缓存恢复）：同样不给审批按钮；前进回来后恢复正常 */
  await review.goBack({ waitUntil: "commit" }).catch(() => {});
  await H.waitFor(() => /\/seller\/2/.test(review.url()), 10000, "back to seller 2");
  const stale2 = await H.waitOverlay(review, (o) => o.text.includes("not the current vendor"), 10000, "stale-page toolbar (bfcache)");
  assert.match(stale2.text, /Review 3 \/ 3/);
  await review.goForward({ waitUntil: "commit" }).catch(() => {});
  await H.waitFor(() => /other\.test/.test(review.url()), 10000, "forward to current vendor");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && o.buttons.includes("Declined"), 10000, "toolbar after forward");

  const logs = await waitQueueDrained(h);
  assert.deepEqual(logs.map((l) => [l.recordId, l.decision, l.status]), [
    [ids[0], "Approved with KAM", "Saved"],
    [ids[1], "Declined", "Saved"]
  ]);
});

test("另开的 Caspio 标签页（同页面、另一个 DataPage、非 DataPage 页面）不会消费或重复提交队列", opts, async (t) => {
  const ids = server.seed([1, 2, 3, 4].map((n) => ({ url: server.shopUrl("shop" + n) })));
  server.state.ajaxDelayMs = 400; /* 让操作在队列里多待一会儿，给其他标签页“抢”的机会 */
  const h = await H.launch(server);
  t.after(() => h.close());

  const owner = await h.openCaspio(1);
  const sameDataPage = await h.openCaspio(1);
  const otherDataPage = await h.openCaspio(2); /* 页面二列出的是同一批记录（同一张表的另一个视图） */
  const notDataPage = await h.context.newPage();
  await notDataPage.goto(server.otherCaspioUrl());

  await owner.bringToFront();
  const review = await h.startReview(owner, ids[0]);
  for (let i = 0; i < 4; i++) {
    await H.waitOverlay(review, (o) => o.text.includes(`Review ${i + 1} / 4`) && o.buttons.includes("Declined"));
    if (i === 3) {
      const closed = review.waitForEvent("close", { timeout: 15000 });
      await H.clickOverlay(review, "Approved without KAM");
      await closed;
    } else {
      await H.clickOverlay(review, "Approved without KAM");
    }
  }

  const logs = await waitQueueDrained(h, 30000);
  assert.deepEqual(logs.map((l) => l.status), ["Saved", "Saved", "Saved", "Saved"]);
  assert.deepEqual(logs.map((l) => l.attempts), [1, 1, 1, 1]);
  assert.deepEqual(logs.map((l) => l.error), ["", "", "", ""]);

  /* 每条恰好提交一次，全部来自发起会话的 DataPage；页面二的审批字段没有被写入别的页面的审批值 */
  const updates = server.requestsOf("UpdateRow");
  assert.equal(updates.length, 4);
  assert.ok(updates.every((u) => u.dpId === Object.keys(server.DATAPAGES)[0]));
  for (const id of ids) {
    assert.equal(server.record(id).CatmanApproval, "Approved without KAM");
    assert.equal(server.record(id).TargetMarket, "");
  }
  /* 无关的页面不显示这轮会话的状态条 */
  assert.equal(await h.statusBar(otherDataPage), "");
  assert.equal(await h.statusBar(notDataPage), "");
});

test("系统性故障：操作保留为 Pending 并暂停，恢复后自动提交，没有一条被判 Failed", opts, async (t) => {
  const ids = server.seed([1, 2, 3].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));

  server.state.ajaxMode = "http500"; /* Caspio 开始报错 */
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"));
  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3"));

  /* Caspio 页面：状态条显示已暂停；两条操作都还在队列里，日志仍是 Pending */
  await H.waitFor(async () => (await h.statusBar(caspio)).includes("Saving paused"), 15000, "paused status bar");
  assert.match(await h.statusBar(caspio), /2 pending/);
  let logs = await h.logs();
  assert.deepEqual(logs.map((l) => l.status), ["Pending", "Pending"]);
  assert.equal((await h.ops()).length, 2);

  /* 审阅标签页：工具栏上也能看到“已暂停”（用户审阅时看不到 Caspio 标签页） */
  const overlay = await H.waitOverlay(review, (o) => /2 pending · paused/.test(o.chip), 10000, "paused chip");
  assert.match(overlay.chipClass, /cao-pending-failed/);

  /* 多等几轮探测，确认始终没有被判 Failed，也没有改走会白等 10 秒的 UI 回退 */
  await new Promise((resolve) => setTimeout(resolve, 4000));
  logs = await h.logs();
  assert.deepEqual(logs.map((l) => l.status), ["Pending", "Pending"]);
  assert.ok(logs.some((l) => /retried automatically/.test(l.error)));
  assert.ok(logs.every((l) => l.method !== "UI"));

  server.state.ajaxMode = "ok"; /* Caspio 恢复 */
  logs = await waitQueueDrained(h, 40000);
  assert.deepEqual(logs.map((l) => l.status), ["Saved", "Saved"]);
  assert.ok(logs.some((l) => /^Recovered after: AJAX #1: .*HTTP 500/.test(l.error)));
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved without KAM");
  assert.equal(server.record(ids[1]).CatmanApproval, "Declined");
  await H.waitOverlay(review, (o) => o.chip === "Caspio: all saved", 10000, "chip back to all saved");
});

test("目标页打不开：转到兜底页，照常审批；会话第一条就打不开也一样", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1") }, { url: server.deadUrl() }, { url: server.shopUrl("shop3") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  await H.clickOverlay(review, "Approved without KAM");

  /* 第 2 条的链接连接被拒绝 → 扩展的兜底页，工具栏显示第 2 条 */
  await H.waitFor(() => review.url().startsWith(`chrome-extension://${h.extensionId}/fallback.html`), 20000, "fallback page");
  const overlay = await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"), 15000, "toolbar on fallback page");
  assert.deepEqual(overlay.buttons, ["Approved without KAM", "Approved with KAM", "Declined", "Skip", "Stop"]);
  const body = await review.evaluate(() => document.body.innerText);
  assert.match(body, /could not be loaded/);
  assert.ok(body.includes(server.deadUrl()));
  assert.match(body, /ERR_CONNECTION_REFUSED/);

  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3"));
  assert.match(review.url(), /shop3\.test/);
  await waitQueueDrained(h);
  assert.equal(server.record(ids[1]).CatmanApproval, "Declined");

  /* 新一轮会话直接从打不开的那条开始：新标签页还没机会握手，后台按 openerTabId 认领后转到兜底页 */
  await caspio.bringToFront();
  const review2 = await h.startReview(caspio, ids[1]);
  await H.waitFor(() => review2.url().startsWith("chrome-extension://"), 20000, "fallback page for first item");
  await H.waitOverlay(review2, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Skip"), 15000, "toolbar on first-item fallback");
  await H.clickOverlay(review2, "Skip");
  await H.waitOverlay(review2, (o) => o.text.includes("Review 3 / 3"));
  assert.match(review2.url(), /shop3\.test/);
});

test("WAF 质询：隐藏 iframe 静默恢复后重试成功", opts, async (t) => {
  const ids = server.seed([1, 2].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1); /* 页面加载时拿到 aws-waf-token=token-0 */
  server.state.wafToken = "token-1";    /* 令牌过期：WAF 现在只认 token-1 */
  server.state.ajaxMode = "waf-challenge";

  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2"));
  await H.clickOverlay(review, "Approved without KAM");

  const logs = await waitQueueDrained(h, 40000);
  assert.equal(logs[0].status, "Saved");
  assert.equal(logs[0].method, "AJAX");
  assert.equal(logs[0].attempts, 2);
  assert.match(logs[0].error, /^Recovered after: AJAX #1: .*security check \(AWS WAF: challenge\)/);
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved without KAM");
});

test("WAF 需要人工处理：暂停而不判失败；刷新页面后等结果表渲染出来再继续", opts, async (t) => {
  const ids = server.seed([1, 2].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  server.state.wafToken = "token-1";
  server.state.ajaxMode = "waf-captcha"; /* captcha 无法用隐藏 iframe 解决 */

  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2"));
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 2"));

  await H.waitFor(async () => (await h.statusBar(caspio)).includes("security check required"), 15000, "WAF blocked status bar");
  let logs = await h.logs();
  assert.equal(logs[0].status, "Pending");
  assert.match(logs[0].error, /Paused by Caspio security check/);
  assert.equal((await h.ops()).length, 1);
  await H.waitOverlay(review, (o) => /1 pending · paused/.test(o.chip), 10000, "paused chip (waf)");

  /* 用户回到 Caspio 标签页点 “Reload page”。页面导航换到了新令牌；结果表 1.5 秒后才渲染出来——
   * 旧版在页面加载 400ms 后就处理队列，会因为找不到行而把这条操作判为 Failed。 */
  server.state.renderDelayMs = 1500;
  await caspio.bringToFront();
  await Promise.all([
    caspio.waitForNavigation({ timeout: 15000 }),
    caspio.click('#caspio-assistant-status button:text-is("Reload page")')
  ]);
  await H.waitFor(async () => (await h.statusBar(caspio)).includes("waiting for the results list"), 10000, "waiting-for-table status");

  logs = await waitQueueDrained(h, 30000);
  assert.equal(logs[0].status, "Saved");
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved without KAM");
});

test("AJAX 保存后核对不上时回退到 UI 模拟并成功", opts, async (t) => {
  const ids = server.seed([1, 2].map((n) => ({ url: server.shopUrl("shop" + n) })));
  server.state.ajaxMode = "refuse-ext"; /* 服务器不接受扩展直发的 UpdateRow，只接受页面自己界面发的 */
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2"));
  await H.clickOverlay(review, "Approved with KAM");

  /* UI 引擎在点击 Update 之前就会删除操作键并预写一条“已提交、未核对”的日志，
   * 所以不能以“队列清空”为准，要等到最终结果（不再带“未核对”标注）写入 */
  const logs = await H.waitFor(async () => {
    const l = await h.logs();
    return l.length && l[0].status === "Saved" && l[0].method === "UI" && !/not verified/.test(l[0].error) ? l : null;
  }, 40000, "UI fallback to finish");
  assert.equal(logs[0].status, "Saved");
  assert.equal(logs[0].method, "UI");
  assert.equal(logs[0].attempts, 3);
  assert.match(logs[0].error, /^Recovered after: AJAX #1: Value was not saved.* \| AJAX #2: Value was not saved/);
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved with KAM");
  assert.equal(server.record(ids[0]).Note, `Note for ${ids[0]}`);
});

test("最终失败的决定显示为 Failed，“Retry failed” 重新提交后成功且尝试次数累计", opts, async (t) => {
  const ids = server.seed([1, 2].map((n) => ({ url: server.shopUrl("shop" + n) })));
  server.state.ajaxMode = "refuse-all"; /* 无论怎么提交，服务器都不保存 */
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2"));
  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 2"));

  let logs = await H.waitFor(async () => {
    const l = await h.logs();
    return l.length && l[0].status === "Failed" ? l : null;
  }, 40000, "decision to be marked Failed");
  assert.equal(logs[0].attempts, 3);
  assert.match(logs[0].error, /UI: Value was not saved/);
  await H.waitFor(async () => (await h.statusBar(caspio)).includes("1 of 1 decision could not be saved"), 10000, "failed status bar");
  await H.waitOverlay(review, (o) => /1 failed/.test(o.chip), 10000, "failed chip");
  assert.match(await caspio.evaluate((id) => document.querySelector(`tr[data-id="${id}"]`).textContent, ids[0]), /✗ Not saved: Declined/);

  server.state.ajaxMode = "ok";
  await caspio.click('#caspio-assistant-status button:text-is("Retry failed")');
  await H.waitFor(async () => (await h.logs())[0].status === "Saved", 20000, "retry to succeed");
  logs = await h.logs();
  assert.equal(logs[0].attempts, 4);
  assert.equal(logs[0].method, "AJAX");
  assert.equal(server.record(ids[0]).CatmanApproval, "Declined");
});

test("记录不在当前 Caspio 页面上：只判这一条失败，不重试、不降速、不影响其他记录", opts, async (t) => {
  const ids = server.seed([1, 2, 3].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  /* 会话建立之后第 1 条的行从页面上消失了（例如被筛选掉） */
  await caspio.evaluate((id) => document.querySelector(`tr[data-id="${id}"]`).remove(), ids[0]);
  server.state.order = server.state.order.filter((id) => id !== ids[0]);

  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"));
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3"));

  const logs = await waitQueueDrained(h);
  assert.equal(logs[0].status, "Failed");
  assert.match(logs[0].error, /Record not found on the current Caspio page/);
  assert.equal(logs[0].attempts, 0, "没有发起任何提交尝试");
  assert.equal(logs[1].status, "Saved");
  assert.equal(logs[1].attempts, 1);
  assert.equal(server.requestsOf("UpdateRow").length, 1);
  assert.equal((await h.statusBar(caspio)).includes("paused"), false);
});

test("审阅标签页被关闭：会话结束并导出已做决定的日志", opts, async (t) => {
  const ids = server.seed([1, 2, 3].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3"));
  await review.close();

  await H.waitFor(async () => !(await h.storage()).caspioSession, 10000, "session to end after the review tab was closed");
  await waitQueueDrained(h);
  const downloads = await H.waitFor(async () => {
    const d = await h.downloads();
    return d.length ? d : null;
  }, 10000, "log export after tab close");
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].csv.trim().split("\r\n").length, 2);
});

test("工具栏不受目标站影响：严格 CSP、恶意全局样式、整页重渲染", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1", "/?csp=1") }, { url: server.shopUrl("shop2", "/?hydrate=1") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2") && o.buttons.includes("Declined"));

  /* 目标站的 CSP 禁止内联样式，全局样式还试图把 <html> 下的 div 隐藏、把所有按钮文字改色 */
  const styles = await H.overlayStyles(review);
  assert.equal(styles.bar.display, "flex");
  assert.match(styles.bar["background-image"], /gradient/);
  assert.equal(styles.button.color, "rgb(255, 255, 255)");
  assert.equal(styles.button["background-color"], "rgb(40, 167, 69)");
  assert.equal(styles.top, 0);
  assert.ok(styles.height >= 40, `工具栏应当可见（高度 ${styles.height}）`);
  assert.ok(styles.width >= 1200, `工具栏应当横贯页面（宽度 ${styles.width}）`);
  /* 页面内容被往下推了工具栏的高度，不会被遮住 */
  const padding = await review.evaluate(() => parseFloat(getComputedStyle(document.body).paddingTop));
  assert.ok(Math.abs(padding - styles.height) <= 1, `body 顶部留白 ${padding} 应等于工具栏高度 ${styles.height}`);

  await H.clickOverlay(review, "Approved without KAM");
  await H.waitFor(() => /shop2\.test/.test(review.url()), 10000, "navigation to shop2");
  /* 这个页面 300ms 后会重写 <body>、删掉 <html> 下不认识的子节点、覆盖 <html> 的 class */
  await H.waitFor(() => review.evaluate(() => window.__hydrated === true), 10000, "page re-render");
  const overlay = await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 2") && o.hostIsChildOfHtml && /caspio-approval-active/.test(o.htmlClass), 10000, "toolbar to survive re-render");
  assert.deepEqual(overlay.buttons, ["Approved without KAM", "Approved with KAM", "Declined", "Skip", "Stop"]);
  await H.clickOverlay(review, "Declined");
  await waitQueueDrained(h);
  assert.equal(server.record(ids[1]).CatmanApproval, "Declined");
});

test("下一页没有打开（导航被中止，如链接触发了下载）：10 秒后在当前页面上提供 Retry / Skip", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1") }, { url: server.shopUrl("dl", "/nocontent") }, { url: server.shopUrl("shop3") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  await H.clickOverlay(review, "Approved without KAM");

  await H.waitOverlay(review, (o) => o.text.includes("Loading next page"), 5000, "loading state");
  const slow = await H.waitOverlay(review, (o) => o.text.includes("taking a long time"), 20000, "slow-navigation toolbar");
  assert.match(slow.text, /Review 2 \/ 3/);
  assert.deepEqual(slow.buttons, ["Retry", "Skip", "Stop"]);
  assert.match(review.url(), /shop1\.test/, "页面还停在上一家");

  /* Retry：再试一次（仍然打不开），10 秒后再次出现同样的提示 */
  await H.clickOverlay(review, "Retry");
  await H.waitOverlay(review, (o) => o.text.includes("Loading next page"), 5000, "loading state after retry");
  await H.waitOverlay(review, (o) => o.text.includes("taking a long time"), 20000, "slow-navigation toolbar after retry");

  await H.clickOverlay(review, "Skip");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && o.buttons.includes("Declined"), 15000, "toolbar for item 3");
  assert.match(review.url(), /shop3\.test/);
  const logs = await waitQueueDrained(h, 20000, 2);
  assert.deepEqual(logs.map((l) => [l.recordId, l.status]), [[ids[0], "Saved"], [ids[1], "Skipped"]]);
});

test("下一页一直在加载（服务器不应答）：同样可以在当前页面上跳过", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1") }, { url: server.shopUrl("slow", "/hang") }, { url: server.shopUrl("shop3") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  await H.clickOverlay(review, "Approved without KAM");

  /* 导航挂起期间 Chromium 不应答发给该页面的 DevTools 命令，所以这里改由扩展自己读取工具栏 */
  const slow = await H.waitFor(async () => {
    const o = await H.readOverlayViaExtension(h);
    return o && o.text.includes("taking a long time") ? o : null;
  }, 25000, "slow-navigation toolbar while the navigation is pending");
  assert.match(slow.text, /Review 2 \/ 3/);
  assert.deepEqual(slow.buttons.map((b) => b.text), ["Retry", "Skip", "Stop"]);

  const skipButton = slow.buttons.find((b) => b.text === "Skip");
  await H.clickAt(review, skipButton.x, skipButton.y);

  /* 跳过之后后台发起的新导航取代了挂起的那个，页面正常打开第 3 条 */
  await H.waitFor(() => /shop3\.test/.test(review.url()), 15000, "navigation to item 3");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && o.buttons.includes("Declined"), 15000, "toolbar for item 3");
  const logs = await waitQueueDrained(h, 20000, 2);
  assert.deepEqual(logs.map((l) => [l.recordId, l.status]), [[ids[0], "Saved"], [ids[1], "Skipped"]]);
});

test("v1.x 遗留的操作：审批值属于本页面的被认领并提交，不属于的留着不动", opts, async (t) => {
  const ids = server.seed([1, 2, 3].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  await h.setStorage({
    /* v1.4~v1.6 的操作键：没有归属信息 */
    "caspioOp:01700000000000-0001": { recordId: ids[0], choice: "Declined", createdAt: 1 },
    /* 这条的审批值是页面二（Target Market）的选项，绝不能被页面一提交到 Catman Approval 字段里 */
    "caspioOp:01700000000000-0002": { recordId: ids[1], choice: "OK (approved)", createdAt: 2 },
    /* v1.3 及更早的操作数组 */
    caspioOperations: [{ recordId: ids[2], choice: "Approved with KAM" }]
  });

  await h.openCaspio(1);
  await H.waitFor(async () => (await h.ops()).length === 1, 20000, "legacy operations to be processed");
  assert.equal(server.record(ids[0]).CatmanApproval, "Declined");
  assert.equal(server.record(ids[2]).CatmanApproval, "Approved with KAM");
  assert.equal(server.record(ids[1]).CatmanApproval, "");
  assert.equal(server.record(ids[1]).TargetMarket, "");

  const all = await h.storage();
  assert.equal(all.caspioOperations, undefined, "旧数组应已迁移并删除");
  const left = await h.ops();
  assert.equal(left[0].choice, "OK (approved)");
  assert.equal(left[0].dataPageId, undefined, "未被认领");

  /* v1.x 的会话数据（taskQueue）在扩展更新 / 浏览器启动时被清理，并为它补写结束标记以便日志仍能导出 */
  await h.setStorage({ taskQueue: { sessionId: "S-legacy", items: [], currentIndex: 0 } });
  await h.context.serviceWorkers()[0].evaluate(() => endLingeringSession("e2e"));
  const migrated = await h.storage();
  assert.equal(migrated.taskQueue, undefined);
  /* 结束标记已补写。它的 exported 可能已经是 true：打开着的 Caspio 页面看到标记后会立刻请求自动导出，
   * 后台发现这个会话没有任何日志条目，就把它标为已处理，避免以后反复请求 */
  assert.ok(migrated["caspioSessionEnd:S-legacy"], "应为旧会话补写结束标记");

  /* 打开页面二后，这条遗留操作才被认领并写入正确的字段 */
  await h.openCaspio(2);
  await H.waitFor(async () => (await h.ops()).length === 0, 20000, "remaining legacy operation to be processed on page 2");
  assert.equal(server.record(ids[1]).TargetMarket, "OK (approved)");
  assert.equal(server.record(ids[1]).CatmanApproval, "");
});

test("导出大量日志时自动拆成多个文件，每个都低于 URL 长度上限", opts, async (t) => {
  server.seed([{ url: server.shopUrl("shop1") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  /* 预置 6000 条日志（约 3 MB 的 CSV） */
  const entries = {};
  const now = Date.now();
  for (let i = 0; i < 6000; i++) {
    entries["caspioLog:" + String(now + i).padStart(14, "0") + "-0001"] = {
      sessionId: "S-bulk", sessionStartedAt: now, position: i + 1, total: 6000, decidedAt: now + i,
      recordId: String(50000 + i), company: "深圳市某某电子商务有限公司 " + i,
      targetUrl: "https://www.example-marketplace.com/sp?seller=A" + String(i).padStart(12, "0") + "&ref=dp_merchant_link",
      duplicates: "PHONE_DUP x2 -> 1 approved, 1 declined, last 14.10.2026\nCOMPANY_DUP x1 -> 1 declined",
      decision: "Approved without KAM", status: "Saved", method: "AJAX", attempts: 1, savedAt: now + i + 2000,
      savedValue: "Approved without KAM", error: ""
    };
  }
  await h.setStorage(entries);

  const sw = h.context.serviceWorkers()[0];
  const result = await sw.evaluate(() => exportReviewLog({ all: true }));
  assert.equal(result.ok, true);
  assert.equal(result.count, 6000);
  assert.ok(result.files >= 2, `应拆成多个文件（实际 ${result.files}）`);

  const raw = await sw.evaluate(() => self.__e2eDownloads.map((d) => ({ filename: d.filename, length: d.url.length })));
  assert.equal(raw.length, result.files);
  for (const [i, d] of raw.entries()) {
    assert.match(d.filename, new RegExp(`^Caspio_review_log_all_part${i + 1}of${raw.length}_\\d{4}-\\d{2}-\\d{2}_\\d{6}\\.csv$`));
    assert.ok(d.length < 2 * 1024 * 1024, `data URL 长度 ${d.length} 应低于 2 MB`);
  }
  const downloads = await h.downloads();
  const rows = downloads.reduce((n, d) => n + d.csv.trim().split("\r\n").length - 1, 0);
  assert.equal(rows, 6000, "各文件的数据行加起来应等于日志条数（单元格内的换行是 LF，不会被当成行分隔）");
});

test("真实下载：base64 data URL 能被 chrome.downloads 保存为带 BOM 的 CSV", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1") }]);
  const h = await H.launch(server, { stubDownloads: false });
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 1"));
  const closed = review.waitForEvent("close", { timeout: 15000 });
  await H.clickOverlay(review, "Approved without KAM");
  await closed;
  await waitQueueDrained(h);

  const fs = require("fs");
  const path = require("path");
  const sw = h.context.serviceWorkers()[0];
  const item = await H.waitFor(async () => {
    const items = await sw.evaluate(() => chrome.downloads.search({}));
    return items.find((d) => d.state === "complete") || null;
  }, 20000, "download to complete");
  assert.ok(path.resolve(item.filename).startsWith(path.resolve(h.downloadsDir)), `下载应落在测试的临时目录里：${item.filename}`);
  const bytes = fs.readFileSync(item.filename);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "文件应以 UTF-8 BOM 开头");
  const text = bytes.toString("utf8");
  assert.match(text, /"Session Started","Session ID","Position"/);
  assert.match(text, /"Company 1 测试公司"/);
  assert.match(text, /"Approved without KAM","Saved","AJAX"/);
});

test("被审阅的网站不能自己点审批按钮；其他标签页不显示工具栏", opts, async (t) => {
  const ids = server.seed([1, 2].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2") && o.buttons.includes("Declined"));

  /* 页面脚本拿不到封闭的 Shadow DOM */
  const fromPage = await review.evaluate(() => {
    const host = document.getElementById("caspio-approval-overlay-host");
    return { hostFound: !!host, shadowRoot: host ? host.shadowRoot : "no host", buttonsInPage: document.querySelectorAll(".cao-btn").length };
  });
  assert.deepEqual(fromPage, { hostFound: true, shadowRoot: null, buttonsInPage: 0 });

  /* 即使用只有扩展才有的接口拿到按钮、用脚本调用 click()，合成的点击也会被忽略 */
  const sw = h.context.serviceWorkers()[0];
  const clicked = await sw.evaluate(async () => {
    const session = (await chrome.storage.local.get("caspioSession")).caspioSession;
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: session.targetTabId },
      func: () => {
        const root = chrome.dom.openOrClosedShadowRoot(document.getElementById("caspio-approval-overlay-host"));
        const buttons = Array.from(root.querySelectorAll("button"));
        buttons.forEach((b) => b.click());
        return buttons.length;
      }
    });
    return r.result;
  });
  assert.equal(clicked, 5);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal((await h.logs()).length, 0, "合成点击不应产生任何决定");
  assert.equal((await h.storage()).caspioSession.currentIndex, 0);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 2") && o.buttons.includes("Declined"), 3000, "toolbar unchanged");

  /* 会话进行中，用户在别的标签页正常浏览：不显示工具栏 */
  const unrelated = await h.context.newPage();
  await unrelated.goto(server.shopUrl("shop9"));
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(await H.readOverlay(unrelated), null);
});

test("Service Worker 被回收重启后会话照常继续（游标、任务项、历史条目对应关系都在 storage 里）", opts, async (t) => {
  const ids = server.seed([
    { url: server.shopUrl("market", "/seller/1?nostore=1") },
    { url: server.shopUrl("market", "/seller/2") },
    { url: server.shopUrl("shop3") }
  ]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && o.buttons.includes("Declined"));
  await waitQueueDrained(h);

  /* 强制停止扩展的 Service Worker（平时 Chrome 会在它空闲 30 秒后这样做；审批人看一个页面超过 30 秒很常见）。
   * 先在它的全局对象上留一个标记：重启后是全新的实例，标记会消失，以此确认它确实被停过。 */
  const sw = h.context.serviceWorkers()[0];
  await sw.evaluate(() => { self.__e2eMarker = "before-restart"; });
  const helper = await h.context.newPage();
  await helper.goto(`chrome-extension://${h.extensionId}/fallback.html`);
  const cdp = await h.context.newCDPSession(helper);
  const versions = [];
  cdp.on("ServiceWorker.workerVersionUpdated", (e) => versions.push(...e.versions));
  await cdp.send("ServiceWorker.enable");
  await H.waitFor(() => versions.length > 0, 5000, "service worker version info");
  for (const v of versions) await cdp.send("ServiceWorker.stopWorker", { versionId: v.versionId });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await helper.close();

  /* 重启后的第一件事就是处理一个决定 */
  await review.bringToFront();
  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && o.buttons.includes("Declined"), 20000, "toolbar for item 3 after restart");
  assert.match(review.url(), /shop3\.test/);
  const workers = h.context.serviceWorkers();
  const marker = await workers[workers.length - 1].evaluate(() => self.__e2eMarker || "fresh-instance");
  assert.equal(marker, "fresh-instance", "处理这个决定的应当是一个全新的 Service Worker 实例");

  /* 重启之前登记的历史条目归属仍然有效：后退到第 2 条的页面时不给审批按钮 */
  await review.goBack({ waitUntil: "commit" }).catch(() => {});
  await H.waitFor(() => /\/seller\/2/.test(review.url()), 10000, "back to seller 2");
  const stale = await H.waitOverlay(review, (o) => o.text.includes("not the current vendor"), 10000, "stale-page toolbar after restart");
  assert.match(stale.text, /Review 3 \/ 3/);

  const logs = await waitQueueDrained(h, 20000, 2);
  assert.deepEqual(logs.map((l) => [l.recordId, l.decision, l.status]), [
    [ids[0], "Approved without KAM", "Saved"],
    [ids[1], "Declined", "Saved"]
  ]);
});

test("Caspio 标签页被关闭：工具栏给出提示；重新打开该页面后待提交的决定被认领并保存", opts, async (t) => {
  const ids = server.seed([1, 2, 3].map((n) => ({ url: server.shopUrl("shop" + n) })));
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 3"));

  server.state.ajaxMode = "http500"; /* 让第一个决定留在队列里 */
  await H.clickOverlay(review, "Approved without KAM");
  await H.waitOverlay(review, (o) => o.text.includes("Review 2 / 3") && /1 pending/.test(o.chip));

  await caspio.close();
  const overlay = await H.waitOverlay(review, (o) => /Caspio tab closed · 1 pending/.test(o.chip), 10000, "chip to report the closed Caspio tab");
  assert.match(overlay.chipClass, /cao-pending-failed/);

  /* Caspio 标签页关着的时候继续做决定：操作照常入队，归属仍标记为已关闭的那个标签页 */
  await H.clickOverlay(review, "Declined");
  await H.waitOverlay(review, (o) => o.text.includes("Review 3 / 3") && /2 pending/.test(o.chip));
  assert.equal(server.requestsOf("UpdateRow").length, 0);

  /* 重新打开同一个 DataPage：新标签页认领这两条无主的操作并提交 */
  server.state.ajaxMode = "ok";
  const reopened = await h.openCaspio(1);
  const logs = await waitQueueDrained(h, 30000, 2);
  assert.deepEqual(logs.map((l) => l.status), ["Saved", "Saved"]);
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved without KAM");
  assert.equal(server.record(ids[1]).CatmanApproval, "Declined");
  await H.waitOverlay(review, (o) => o.chip === "Caspio: all saved", 10000, "chip back to all saved");
  await H.waitFor(async () => /Saved: Declined/.test(await reopened.evaluate((id) => document.querySelector(`tr[data-id="${id}"]`).textContent, ids[1])), 5000, "row badge on the reopened page");
});

test("断网：暂停并保留决定；网络恢复后立即重试，不必等退避时间走完", opts, async (t) => {
  const ids = server.seed([{ url: server.shopUrl("shop1") }]);
  const h = await H.launch(server);
  t.after(() => h.close());

  const caspio = await h.openCaspio(1);
  const review = await h.startReview(caspio, ids[0]);
  await H.waitOverlay(review, (o) => o.text.includes("Review 1 / 1"));

  await h.context.setOffline(true);
  const closed = review.waitForEvent("close", { timeout: 15000 });
  await H.clickOverlay(review, "Approved with KAM");
  await closed;

  await H.waitFor(async () => (await h.statusBar(caspio)).includes("connection problem"), 15000, "connection-problem status bar");
  /* 等过前几档退避（2 秒、5 秒），确认之后仍然只是 Pending */
  await new Promise((resolve) => setTimeout(resolve, 9000));
  let logs = await h.logs();
  assert.equal(logs[0].status, "Pending");
  assert.equal((await h.ops()).length, 1);
  assert.equal(server.requestsOf("UpdateRow").length, 0);

  /* 此时下一次探测排在 15 秒之后；浏览器报告网络恢复后应当立刻重试 */
  const restoredAt = Date.now();
  await h.context.setOffline(false);
  logs = await waitQueueDrained(h, 8000);
  assert.ok(Date.now() - restoredAt < 8000);
  assert.equal(logs[0].status, "Saved");
  assert.match(logs[0].error, /^Recovered after: /);
  assert.equal(server.record(ids[0]).CatmanApproval, "Approved with KAM");
});
