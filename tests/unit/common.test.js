/**
 * shared/common.js 的单元测试
 *
 * 运行：npm test   （即 node --test "tests/unit/*.test.js"）
 * 只覆盖纯函数（序号、URL 判断、CSV、base64）；依赖 chrome API 的封装由端到端测试覆盖。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../shared/common.js");

test("序号：同一毫秒内唯一且按生成顺序排序", () => {
  const next = S.createSequencer(() => 1700000000000);
  const a = next();
  const b = next();
  const c = next();
  assert.equal(a, "01700000000000-0001");
  assert.ok(a < b && b < c, "字符串顺序应与生成顺序一致");
});

test("序号：时间靠后的一定排在后面（即使计数器更小）", () => {
  let now = 1000;
  const next = S.createSequencer(() => now);
  const early = [next(), next(), next()];
  now = 1001;
  const late = S.createSequencer(() => now)(); /* 模拟 Service Worker 重启后计数器归零 */
  assert.ok(early.every((k) => k < late));
});

test("externalHttpUrl：只接受 Caspio 之外的 http/https 地址", () => {
  assert.equal(S.externalHttpUrl("https://shop.example.com/a?b=1"), "https://shop.example.com/a?b=1");
  assert.equal(S.externalHttpUrl("http://shop.example.com"), "http://shop.example.com/");
  /* Caspio 自己的地址不算外部链接 */
  assert.equal(S.externalHttpUrl("https://c1abz485.caspio.com/dp/abc"), null);
  assert.equal(S.externalHttpUrl("https://caspio.com/"), null);
  /* 旧版用 endsWith("caspio.com")，会把这类域名误判为 Caspio */
  assert.equal(S.externalHttpUrl("https://notcaspio.com/"), "https://notcaspio.com/");
  /* 非网页链接：旧版会把它们选为审阅目标，导致标签页无法导航而卡住 */
  assert.equal(S.externalHttpUrl("mailto:someone@example.com"), null);
  assert.equal(S.externalHttpUrl("tel:+8613800000000"), null);
  assert.equal(S.externalHttpUrl("javascript:alert(1)"), null);
  assert.equal(S.externalHttpUrl("not a url"), null);
});

test("pageKeyFromPath：DataPage 用部署 ID，其他页面用路径兜底且永不为空", () => {
  assert.equal(S.dataPageIdFromPath("/dp/111d6000ed43124f32b24bd99611"), "111d6000ed43124f32b24bd99611");
  assert.equal(S.dataPageIdFromPath("/dp/111d6000ed43124f32b24bd99611/extra"), "111d6000ed43124f32b24bd99611");
  assert.equal(S.dataPageIdFromPath("/login"), null);
  assert.equal(S.pageKeyFromPath("/dp/111d6000ed43124f32b24bd99611"), "111d6000ed43124f32b24bd99611");
  assert.equal(S.pageKeyFromPath("/Some/Path"), "path:/some/path");
  assert.equal(S.pageKeyFromPath(""), "path:/");
});

test("sameDocumentUrl：忽略 # 片段，其余必须完全一致", () => {
  assert.equal(S.sameDocumentUrl("https://a.test/x?y=1#top", "https://a.test/x?y=1"), true);
  assert.equal(S.sameDocumentUrl("https://a.test/x?y=1", "https://a.test/x?y=2"), false);
  assert.equal(S.sameDocumentUrl("chrome-extension://abc/fallback.html", "https://a.test/"), false);
  assert.equal(S.sameDocumentUrl("", "https://a.test/"), false);
});

test("csvCell：转义双引号并防止公式注入", () => {
  assert.equal(S.csvCell('He said "hi"'), '"He said ""hi"""');
  assert.equal(S.csvCell(null), '""');
  assert.equal(S.csvCell(12), '"12"');
  /* 以 = + - @ 开头的内容前加单引号，Excel 不会把它当公式执行 */
  assert.equal(S.csvCell("=HYPERLINK(1)"), '"\'=HYPERLINK(1)"');
  assert.equal(S.csvCell("+86 138"), '"\'+86 138"');
  assert.equal(S.csvCell("-1"), '"\'-1"');
  assert.equal(S.csvCell("@handle"), '"\'@handle"');
  assert.equal(S.csvCell("普通公司"), '"普通公司"');
});

test("buildCsvLines：列顺序固定，跳过的条目 Position 仍有值", () => {
  const { header, rows } = S.buildCsvLines([{
    sessionStartedAt: null, sessionId: "S1", position: 2, total: 9, decidedAt: null, recordId: "77",
    company: "Acme", targetUrl: "https://a.test/", duplicates: "", decision: "Declined", status: "Saved",
    method: "AJAX", attempts: 1, savedAt: null, savedValue: "Declined", error: ""
  }]);
  assert.equal(header.split(",").length, S.CSV_COLUMNS.length);
  assert.ok(header.startsWith('"Session Started","Session ID","Position"'));
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes('"2 / 9"'));
  assert.ok(rows[0].includes('"Acme"'));
});

test("splitCsvParts：按字节上限拆分，每份都带表头且不丢行", () => {
  const header = "h1,h2";
  const rows = Array.from({ length: 10 }, (_, i) => `"row${i}","中文内容${i}"`);
  const whole = S.splitCsvParts(header, rows, 1e9);
  assert.equal(whole.length, 1);
  assert.equal(whole[0].split("\r\n").length, 11);

  const parts = S.splitCsvParts(header, rows, 120);
  assert.ok(parts.length > 1, "应当被拆成多份");
  const recovered = [];
  for (const part of parts) {
    const lines = part.split("\r\n");
    assert.equal(lines[0], header, "每份都以表头开始");
    assert.ok(new TextEncoder().encode(part).length <= 120 + 2, "每份不超过上限");
    recovered.push(...lines.slice(1));
  }
  assert.deepEqual(recovered, rows);
});

test("splitCsvParts：单行就超过上限时该行独占一份", () => {
  const big = '"' + "x".repeat(500) + '"';
  const parts = S.splitCsvParts("h", ['"a"', big, '"b"'], 100);
  assert.equal(parts.length, 3);
  assert.equal(parts[1].split("\r\n")[1], big);
});

test("splitCsvParts：没有数据行时返回只有表头的一份", () => {
  assert.deepEqual(S.splitCsvParts("h1,h2", [], 100), ["h1,h2"]);
});

test("toBase64Utf8：中文与 BOM 往返无损，大文本不溢出", () => {
  const text = "\uFEFF公司,Company\r\n深圳市某某科技有限公司,Ünïcödé";
  assert.equal(Buffer.from(S.toBase64Utf8(text), "base64").toString("utf8"), text);
  const large = "数据行,".repeat(200000);
  assert.equal(Buffer.from(S.toBase64Utf8(large), "base64").toString("utf8"), large);
});

test("fileTimestamp / formatDateTime：本地时间、固定宽度", () => {
  const d = new Date(2026, 4, 7, 13, 38, 45);
  assert.equal(S.fileTimestamp(d), "2026-05-07_133845");
  assert.equal(S.formatDateTime(d.getTime()), "2026-05-07 13:38:45");
  assert.equal(S.formatDateTime(null), "");
});
