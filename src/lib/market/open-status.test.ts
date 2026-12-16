/**
 * 盘中无新仓说明的口径测试（任务书 003）。
 * 钉住：分类计数都带出处、一事一报、正常等待 vs 风控拦截两种结论。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyOpenStatus,
  withFilled,
  formatNoOpenNotice,
  type ReviewedSignal,
  type GateBlockLite,
} from "./open-status.ts";

const sig = (code: string, verdict = "ok"): ReviewedSignal => ({
  code, name: `票${code}`, verdict, auctionPrice: 10, buyPrice: 10, leg: "long",
});

test("classifyOpenStatus：verdict=ok 才算挂单；skip/warn 不算", () => {
  const reviewed = [sig("000001"), sig("000002", "skip"), sig("000003", "warn")];
  const s = classifyOpenStatus(reviewed, new Set(), [], "2026-12-15");
  assert.equal(s.orders, 1, "只有 ok 的 1 只算挂单");
  assert.equal(s.heldBlocked, 0);
  assert.equal(s.gateBlocked, 0);
});

test("已持仓挡：账本未结持仓的候选不重复开仓，且从挂单数里剔除", () => {
  const reviewed = [sig("000001"), sig("sz000002"), sig("000003")];
  const s = classifyOpenStatus(reviewed, new Set(["000001", "000002"]), [], "2026-12-15");
  assert.equal(s.heldBlocked, 2, "sh/sz 前缀归一后都算已持仓");
  assert.equal(s.orders, 1, "挂单剔除已持仓后只剩 1 只");
});

test("被闸：只取当日 gate-blocks，同一候选被多次拦只算一次", () => {
  const gates: GateBlockLite[] = [
    { tradingDate: "2026-12-15", gate: "soft", reason: "样本不够", candidates: [{ id: "sh600000", name: "A", buy: 10, score: 1 }] },
    { tradingDate: "2026-12-15", gate: "soft", reason: "样本不够(重复)", candidates: [{ id: "sh600000", name: "A", buy: 10, score: 1 }] },
    { tradingDate: "2026-12-14", gate: "hard", reason: "昨天的", candidates: [{ id: "sh600001", name: "B", buy: 10, score: 1 }] },
  ];
  const s = classifyOpenStatus([], new Set(), gates, "2026-12-15");
  assert.equal(s.gateBlocked, 1, "同一候选去重，昨天的不计");
  assert.equal(s.gateDetails.length, 2, "两条不同 reason 都留档（文案取前三）");
});

test("withFilled：回填成交数后 waiting = orders - filled，且不会越界", () => {
  const s = classifyOpenStatus([sig("1"), sig("2"), sig("3")], new Set(), [], "2026-12-15");
  const after = withFilled(s, 1);
  assert.equal(after.orders, 3);
  assert.equal(after.filled, 1);
  assert.equal(after.waiting, 2);
  assert.equal(withFilled(s, 99).waiting, 0, "filled 不会超过 orders");
  assert.equal(withFilled(s, -1).filled, 0);
});

test("文案：正常等待——列全分类计数，结论说清不是系统故障", () => {
  const s = withFilled(classifyOpenStatus([sig("1"), sig("2")], new Set(["9"]), [], "2026-12-15"), 0);
  const { title, body } = formatNoOpenNotice(s, "10:30", "2026-12-15");
  assert.match(title, /无新仓说明/);
  assert.match(body, /今日挂单 2 只/);
  assert.match(body, /触价成交 0 只 · 未触价 2 只/);
  assert.match(body, /到 10:30 无新仓，属正常等待触价，不是系统故障/);
  assert.match(body, /9:26 竞价审核 verdict=ok/, "计数带出处");
  assert.match(body, /gate-blocks\.jsonl 当日记录/, "被闸数带出处");
});

test("文案：被闸拦截——列 gate 级别与原因摘要，结论改为风控拦截", () => {
  const gates: GateBlockLite[] = [
    { tradingDate: "2026-12-15", gate: "hard", reason: "回测 t=-2.3 无 alpha", candidates: [{ id: "sh600000", name: "A", buy: 10, score: 1 }] },
  ];
  const s = withFilled(classifyOpenStatus([sig("1")], new Set(), gates, "2026-12-15"), 0);
  const { body } = formatNoOpenNotice(s, "10:30", "2026-12-15");
  assert.match(body, /被闸 1 只/);
  assert.match(body, /hard \/ \?：回测 t=-2\.3 无 alpha/, "gate 级别与原因摘要都列出");
  assert.match(body, /主要被风控闸拦下（1 只），不是系统故障/);
});

test("文案：gateDetails 最多列三条，不刷屏", () => {
  const gates: GateBlockLite[] = Array.from({ length: 6 }, (_, i) => ({
    tradingDate: "2026-12-15", gate: "soft", reason: `原因${i}`, candidates: [{ id: `sh60000${i}`, name: "x", buy: 10, score: 1 }],
  }));
  const s = classifyOpenStatus([], new Set(), gates, "2026-12-15");
  assert.equal(s.gateBlocked, 6, "计数是全部 6 只");
  assert.equal(s.gateDetails.length, 3, "文案摘要只列前三");
});


test("2026-12-16 预算闸：预算满时无新仓说明单列「今日有票不买」，老调用不受影响", () => {
  const s = withFilled(classifyOpenStatus([sig("1")], new Set(), [], "2026-12-15"), 0);
  // 老调用（不传 budgetLine）：文案不变
  const old = formatNoOpenNotice(s, "10:30", "2026-12-15");
  assert.ok(!old.body.includes("预算"), "老调用不出现预算字样");
  // 新调用带 budgetLine：插在结论句之前
  const fresh = formatNoOpenNotice(s, "10:30", "2026-12-15", "【预算闸】预算满 30/30 仓，今日有票不买");
  assert.match(fresh.body, /【预算闸】预算满 30\/30 仓，今日有票不买/);
  assert.ok(fresh.body.indexOf("预算闸") < fresh.body.indexOf("到 10:30 无新仓"), "预算提示在结论句之前");
  assert.match(fresh.body, /是预算已满主动不进/, "结论句和预算单列一致，不说「正常等待触价」");
});
