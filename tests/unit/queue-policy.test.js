/**
 * caspio/queue-policy.js 的单元测试
 *
 * 运行：npm test   （即 node --test "tests/unit/*.test.js"）
 * 重点覆盖两类真实故障在新策略下的表现：系统性故障不再逐条判失败；单条有问题的记录不会堵死队列。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../shared/common.js");
const QP = require("../../caspio/queue-policy.js");

const F = S.FAILURE;
const op = (key, recordId) => ({ key, recordId: String(recordId) });

/* ====== pickRunnable ====== */

test("pickRunnable：按 FIFO 取，不超过并发上限", () => {
  const pending = [op("a", 1), op("b", 2), op("c", 3), op("d", 4)];
  assert.deepEqual(QP.pickRunnable(pending, new Map(), 3).map((o) => o.key), ["a", "b", "c"]);
  assert.deepEqual(QP.pickRunnable(pending, new Map([["a", "1"]]), 3).map((o) => o.key), ["b", "c"]);
  assert.deepEqual(QP.pickRunnable(pending, new Map([["a", "1"], ["b", "2"], ["c", "3"]]), 3), []);
});

test("pickRunnable：同一记录的多次审批不并发，严格按先后顺序", () => {
  /* 用户对记录 1 先点了 Approved 又点了 Declined：第二条必须等第一条提交完 */
  const pending = [op("a", 1), op("b", 1), op("c", 2)];
  assert.deepEqual(QP.pickRunnable(pending, new Map(), 3).map((o) => o.key), ["a", "c"]);
  /* 第一条在提交中：第二条仍然不能启动 */
  assert.deepEqual(QP.pickRunnable(pending, new Map([["a", "1"]]), 3).map((o) => o.key), ["c"]);
  /* 第一条完成并从 pending 中消失后，第二条才轮到 */
  assert.deepEqual(QP.pickRunnable([op("b", 1), op("c", 2)], new Map(), 3).map((o) => o.key), ["b", "c"]);
});

test("pickRunnable：给了权重时优先取权重小的，相同权重保持 FIFO", () => {
  const pending = [op("a", 1), op("b", 2), op("c", 3)];
  const rounds = { a: 2, b: 0, c: 0 };
  assert.deepEqual(QP.pickRunnable(pending, new Map(), 1, (o) => rounds[o.key]).map((o) => o.key), ["b"]);
  assert.deepEqual(QP.pickRunnable(pending, new Map(), 3, (o) => rounds[o.key]).map((o) => o.key), ["b", "c", "a"]);
});

test("classifyHttpStatus：5xx/408/429 是瞬时故障，其余是 Caspio 侧异常", () => {
  for (const s of [500, 502, 503, 504, 408, 429]) assert.equal(QP.classifyHttpStatus(s), F.TRANSIENT, String(s));
  for (const s of [400, 401, 403, 404]) assert.equal(QP.classifyHttpStatus(s), F.SYSTEM, String(s));
});

/* ====== 故障策略 ====== */

test("只和记录有关的失败：直接定案，不暂停队列", () => {
  const p = QP.createFailurePolicy();
  assert.equal(p.onFailure("a", F.RECORD, "Record not found", 0), "fail");
  assert.deepEqual(p.gate(0), { mode: "run" });
  assert.equal(p.concurrency(), 3);
});

test("系统性故障（重现 2026-10-22 日志第 29~32 条）：多条连续失败时一条也不判 Failed", () => {
  const p = QP.createFailurePolicy({ backoffMs: [2000, 5000, 15000] });
  let now = 0;

  /* 第一条失败：暂停，2 秒后探测 */
  assert.equal(p.onFailure("op29", F.SYSTEM, "not JSON", now), "retry");
  assert.deepEqual(p.gate(now), { mode: "wait", ms: 2000 });
  assert.equal(p.pauseInfo().reason, "caspio");

  /* 探测时换下一条（由 pickRunnable 的权重保证），它也失败：确认是系统性的，退避加长 */
  now += 2000;
  assert.equal(p.gate(now).mode, "probe");
  assert.equal(p.onFailure("op30", F.SYSTEM, "not JSON", now), "retry");
  assert.deepEqual(p.gate(now), { mode: "wait", ms: 5000 });

  /* 之后无论探测多少轮、轮到谁，都保留为 Pending */
  for (const key of ["op31", "op29", "op32", "op30", "op29", "op31", "op29"]) {
    now += 60000;
    assert.equal(p.gate(now).mode, "probe");
    assert.equal(p.onFailure(key, F.SYSTEM, "not JSON", now), "retry", key);
  }

  /* Caspio 恢复：一次探测成功即解除暂停 */
  now += 60000;
  p.onSuccess("op30");
  assert.deepEqual(p.gate(now), { mode: "run" });
});

test("断网：无论持续多久、重试多少轮，操作都保留为 Pending", () => {
  const p = QP.createFailurePolicy();
  let now = 0;
  for (let i = 0; i < 50; i++) {
    assert.equal(p.onFailure("only", F.TRANSIENT, "Failed to fetch", now), "retry");
    assert.equal(p.pauseInfo().reason, "network");
    now += 120000;
  }
  p.onSuccess("only");
  assert.equal(p.gate(now).mode, "run");
});

test("退避间隔逐步加长并封顶；probeNow 立即探测并重置退避", () => {
  const p = QP.createFailurePolicy({ backoffMs: [1000, 3000, 9000] });
  const waits = [];
  let now = 0;
  for (let i = 0; i < 5; i++) {
    p.onFailure("a", F.TRANSIENT, "x", now);
    waits.push(p.gate(now).ms);
    now += 100000;
  }
  assert.deepEqual(waits, [1000, 3000, 9000, 9000, 9000]);

  p.probeNow(); /* 浏览器报告网络恢复，或用户点了 Try again */
  assert.equal(p.gate(now).mode, "probe");
  p.onFailure("a", F.TRANSIENT, "x", now);
  assert.equal(p.gate(now).ms, 3000, "probeNow 之后退避从头开始计（本次失败是重置后的第二档）");
});

test("单条有问题的记录（只有它在失败）：重试满 3 轮后定案，队列恢复运行", () => {
  const p = QP.createFailurePolicy();
  assert.equal(p.onFailure("bad", F.SYSTEM, "form did not open", 0), "retry");
  assert.equal(p.onFailure("bad", F.SYSTEM, "form did not open", 5000), "retry");
  assert.equal(p.onFailure("bad", F.SYSTEM, "form did not open", 20000), "fail");
  assert.deepEqual(p.gate(20000), { mode: "run" }, "定案后不应再暂停");
});

test("慢节奏下的系统故障：一次故障最多定案一条，后面的操作保留", () => {
  /* 审批人节奏慢时队列里通常只有一条操作。第一条按“孤证规则”在 3 轮后被判 Failed；
   * 之后到来的操作即使同样孤立地失败，也不能再被这条规则逐条判掉 */
  const p = QP.createFailurePolicy();
  let now = 0;
  assert.equal(p.onFailure("first", F.SYSTEM, "x", now), "retry");
  assert.equal(p.onFailure("first", F.SYSTEM, "x", now += 5000), "retry");
  assert.equal(p.onFailure("first", F.SYSTEM, "x", now += 20000), "fail");

  for (let i = 0; i < 10; i++) {
    assert.equal(p.onFailure("second", F.SYSTEM, "x", now += 60000), "retry", `second 第 ${i + 1} 轮`);
  }
  assert.equal(p.gate(now).mode, "wait");

  /* 恢复后计数清零，孤证规则重新可用 */
  p.onSuccess("second");
  assert.equal(p.onFailure("third", F.SYSTEM, "x", now), "retry");
  assert.equal(p.onFailure("third", F.SYSTEM, "x", now += 5000), "retry");
  assert.equal(p.onFailure("third", F.SYSTEM, "x", now += 20000), "fail");
});

test("别的操作成功之后它又失败：系统是通的，问题在这条记录，第二轮即定案", () => {
  const p = QP.createFailurePolicy();
  assert.equal(p.onFailure("bad", F.SYSTEM, "value mismatch", 0), "retry");
  p.onSuccess("good"); /* 探测时换了一条，成功了 */
  assert.equal(p.gate(0).mode, "run");
  assert.equal(p.onFailure("bad", F.SYSTEM, "value mismatch", 1000), "fail");
  assert.equal(p.gate(1000).mode, "run");
});

test("超时类失败要被“证明”三次才定案（巧合的可能性更大）", () => {
  const p = QP.createFailurePolicy();
  let now = 0;
  assert.equal(p.onFailure("slow", F.TRANSIENT, "timeout", now), "retry");
  p.onSuccess("other1");
  assert.equal(p.onFailure("slow", F.TRANSIENT, "timeout", now += 1000), "retry");
  p.onSuccess("other2");
  assert.equal(p.onFailure("slow", F.TRANSIENT, "timeout", now += 1000), "retry");
  p.onSuccess("other3");
  assert.equal(p.onFailure("slow", F.TRANSIENT, "timeout", now += 1000), "fail");
});

test("并发：一次 AJAX 失败后降为串行，连续成功 5 轮后恢复（旧版是永久降级）", () => {
  const p = QP.createFailurePolicy({ maxConcurrency: 3, restoreAfterSuccesses: 5 });
  assert.equal(p.concurrency(), 3);
  p.noteAjaxFailure();
  assert.equal(p.concurrency(), 1);
  for (let i = 0; i < 4; i++) p.onSuccess("k" + i);
  assert.equal(p.concurrency(), 1);
  p.onSuccess("k4");
  assert.equal(p.concurrency(), 3);

  /* 恢复途中再次失败：重新计数 */
  p.noteAjaxFailure();
  p.onSuccess("a");
  p.noteAjaxFailure();
  for (let i = 0; i < 4; i++) p.onSuccess("b" + i);
  assert.equal(p.concurrency(), 1);
});

test("手动暂停（WAF / 等待结果表）：不自动探测，成功与失败都不会解除，只有 resume 能解除", () => {
  const p = QP.createFailurePolicy();
  p.pauseManual("waf", "captcha", 0);
  assert.deepEqual(p.gate(1e12), { mode: "hold", reason: "waf" });
  assert.equal(p.pausedFor("waf"), true);

  /* 暂停前已在提交中的操作陆续返回，不应改变暂停状态 */
  assert.equal(p.onFailure("a", F.SYSTEM, "blocked", 10), "retry");
  p.onSuccess("b");
  assert.equal(p.gate(20).mode, "hold");

  /* 原因不符的 resume 不生效 */
  assert.equal(p.resume("no-table"), false);
  assert.equal(p.gate(20).mode, "hold");
  assert.equal(p.resume("waf"), true);
  assert.equal(p.gate(20).mode, "run");
});

test("roundsOf：记录每条操作已失败的轮数，成功或定案后清零", () => {
  const p = QP.createFailurePolicy();
  assert.equal(p.roundsOf("a"), 0);
  p.onFailure("a", F.SYSTEM, "x", 0);
  p.onFailure("b", F.SYSTEM, "x", 0);
  p.onFailure("a", F.SYSTEM, "x", 0);
  assert.equal(p.roundsOf("a"), 2);
  assert.equal(p.roundsOf("b"), 1);
  p.onSuccess("a");
  assert.equal(p.roundsOf("a"), 0);
  assert.equal(p.roundsOf("b"), 1, "别的操作的失败记录保留，用于之后的“被证明”判断");
});
