/**
 * 账本事件推送的口径测试（任务书 002）。
 * 钉死：三条结算路径全覆盖、同一事件只报一次、批量合并、盈亏计算、首次上线不轰炸。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  collectPendingOpens,
  collectPendingExits,
  exitReasonLabel,
  exitPct,
  formatOpen,
  formatOpensBatch,
  formatExit,
  formatExitsBatch,
  ROUND_TRIP_PCT,
  type EventDay,
  type EventTrade,
} from "./trade-events.ts";

const T = (p: Partial<EventTrade> & { id: string; name: string; entry: number; exit: number | null }): EventTrade => ({
  code: "000001",
  exitReason: "target",
  exitKind: "daily",
  style: "value",
  ...p,
});

const days: EventDay[] = [
  {
    date: "2026-12-10",
    trades: [
      T({ id: "a", name: "已卖的票", entry: 10, exit: 11, exitDate: "2026-12-11", exitReason: "target", exitKind: "daily" }),
      T({ id: "b", name: "持仓的票", entry: 20, exit: null }),
    ],
  },
];

test("collectPendingExits：三种结算路径（intraday 止损 / daily 止盈 / time 到期）都算卖出事件", () => {
  const d: EventDay[] = [{
    date: "2026-12-10",
    trades: [
      T({ id: "stop", name: "止损票", entry: 10, exit: 9.5, exitReason: "stop", exitKind: "intraday", exitDate: "2026-12-10" }),
      T({ id: "target", name: "止盈票", entry: 10, exit: 11, exitReason: "target", exitKind: "daily", exitDate: "2026-12-11" }),
      T({ id: "time", name: "到期票", entry: 10, exit: 10.2, exitReason: "time", exitKind: "daily", exitDate: "2026-12-14" }),
      T({ id: "open", name: "还持仓", entry: 10, exit: null }),
    ],
  }];
  const { pending } = collectPendingExits(d, new Set(), "2026-12-14", false);
  assert.equal(pending.length, 3, "三条卖出路径都要报，持仓的不报");
  assert.deepEqual(pending.map((p) => p.trade.id), ["stop", "target", "time"]);
});

test("同一事件只报一次：stamp 里已有的键不再进 pending", () => {
  const { pending } = collectPendingExits(days, new Set(["2026-12-10|a"]), "2026-12-14", false);
  assert.equal(pending.length, 0, "已报过的卖出不该再报");
});

test("新去重键包含交易身份字段，且兼容旧 ${开仓日}|${trade.id} stamp", () => {
  const { pending } = collectPendingExits(days, new Set(), "2026-12-14", false);
  assert.equal(pending[0]!.key, "2026-12-10|a|000001|value||base");
  const legacy = collectPendingExits(days, new Set(["2026-12-10|a"]), "2026-12-14", false);
  assert.equal(legacy.pending.length, 0);
});

test("同日同 trade.id 的不同策略变体各自推送", () => {
  const d: EventDay[] = [{ date: "2026-12-17", trades: [
    T({ id: "same", code: "688048", name: "长光华芯", entry: 142, exit: null, style: "rebound", variant: "base" }),
    T({ id: "same", code: "688048", name: "长光华芯", entry: 142, exit: null, style: "rebound", variant: "rebound-hold12" }),
  ] }];
  const { pending } = collectPendingOpens(d, new Set(), "2026-12-17", false);
  assert.equal(pending.length, 2);
  assert.notEqual(pending[0]!.key, pending[1]!.key);
});

test("首次上线：今天之前已结算的记为已推（seeded），今天结算的补报", () => {
  const d: EventDay[] = [
    { date: "2026-12-01", trades: [T({ id: "old", name: "老卖出", entry: 10, exit: 11, exitDate: "2026-12-02" })] },
    { date: "2026-12-14", trades: [T({ id: "today", name: "今天卖", entry: 10, exit: 11, exitDate: "2026-12-14" })] },
  ];
  const { pending, seeded } = collectPendingExits(d, new Set(), "2026-12-14", true);
  assert.ok(seeded.has("2026-12-01|old|000001|value||base"), "历史卖出进 seeded，不轰炸");
  assert.ok(!seeded.has("2026-12-14|today|000001|value||base"), "今天的补报");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.trade.id, "today");
});

test("collectPendingOpens：只报未平仓，已卖的不报；owner 之外的账本由调用方闸掉", () => {
  const { pending } = collectPendingOpens(days, new Set(), "2026-12-14", false);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.trade.id, "b");
});

test("exitReasonLabel：stop/target/time/缺失 四类文案", () => {
  assert.equal(exitReasonLabel("stop"), "止损");
  assert.equal(exitReasonLabel("target"), "止盈");
  assert.equal(exitReasonLabel("time"), "到期");
  assert.equal(exitReasonLabel(undefined), "已结算", "老账没原因不反推");
});

test("exitPct：扣费口径（毛收益 - 0.302%），正负都对", () => {
  const win = T({ id: "w", name: "赚", entry: 10, exit: 11, exitDate: "2026-12-14" });
  const loss = T({ id: "l", name: "亏", entry: 10, exit: 9.5, exitDate: "2026-12-14" });
  // 10→11 毛 +10%，扣 0.302% ≈ +9.70%
  assert.ok(Math.abs(exitPct(win) - (10 - ROUND_TRIP_PCT)) < 0.01);
  // 10→9.5 毛 -5%，扣 0.302% ≈ -5.30%
  assert.ok(Math.abs(exitPct(loss) - (-5 - ROUND_TRIP_PCT)) < 0.01);
  assert.ok(exitPct(win) > 0 && exitPct(loss) < 0);
});

test("单只卖出文案：什么时候/什么价/买了卖了什么/原因/盈亏/结算日 齐全", () => {
  const p = { day: "2026-12-10", trade: T({ id: "a", name: "止损票", code: "600000", entry: 10, exit: 9.5, exitReason: "stop", exitKind: "intraday", exitDate: "2026-12-10" }), key: "k" };
  const { title, body } = formatExit(p, (id) => ({ value: "低估值", stop: "止损" }[id ?? ""] ?? ""));
  assert.match(title, /赤轨卖出 · 止损票/);
  assert.match(title, /-5\.3%/);
  assert.match(body, /买入 2026-12-10 @ 10 → 卖出 @ 9\.5/);
  assert.match(body, /止损（盘中）/);
  assert.match(body, /结算日 2026-12-10/);
  assert.match(body, /低估值/);
});

test("批量卖出合并成一条文案，每只一行", () => {
  const items = [
    { day: "2026-12-10", trade: T({ id: "a", name: "A", entry: 10, exit: 11, exitReason: "target" }), key: "a" },
    { day: "2026-12-11", trade: T({ id: "b", name: "B", entry: 20, exit: 19, exitReason: "stop" }), key: "b" },
  ];
  const { title, body } = formatExitsBatch(items);
  assert.match(title, /赤轨卖出 · 2 笔/);
  assert.equal(body.split("\n").filter((l) => l.startsWith("🔴")).length, 2, "两只各一行");
  assert.match(body, /结算日/);
});

test("单只/批量开仓文案", () => {
  const one = { day: "2026-12-14", trade: T({ id: "n", name: "新票", entry: 10, exit: null, stop: 9, target: 12, hold: 8 }), key: "n" };
  const s = formatOpen(one, (id) => ({ value: "低估值" }[id ?? ""] ?? ""));
  assert.match(s.title, /赤轨开仓 · 新票 10/);
  assert.match(s.body, /价格 10 · 止损 9 · 目标 12 · 持 8 天/);
  assert.match(s.body, /开仓日 2026-12-14/);

  const batch = formatOpensBatch([one, { day: "2026-12-14", trade: T({ id: "m", name: "另一只", entry: 20, exit: null }), key: "m" }]);
  assert.match(batch.title, /赤轨开仓 · 新票、另一只/);
  assert.equal(batch.body.split("\n").filter((l) => l.startsWith("🟢")).length, 2);
});

test("批量标题优先点出挑战者/深扫名称，长光华芯不会被笔数隐藏", () => {
  const items = [
    { day: "2026-12-17", trade: T({ id: "plain", name: "普通票", entry: 10, exit: null }), key: "plain" },
    { day: "2026-12-17", trade: T({ id: "688048", code: "688048", name: "长光华芯", entry: 142.02, exit: null, variant: "rebound-hold12" }), key: "688048" },
    { day: "2026-12-17", trade: T({ id: "deep", name: "深扫票", entry: 20, exit: null, deepScan: true }), key: "deep" },
  ];
  const { title } = formatOpensBatch(items);
  assert.match(title, /长光华芯/);
  assert.match(title, /深扫票/);
});

test("2026-12-16：开仓文案带跟单标记 + 变体中文名；老调用（只传前两参）行为不变", () => {
  const one = { day: "2026-12-16", trade: T({ id: "n", name: "生益科技", code: "600183", entry: 63, exit: null, style: "rebound", variant: "rebound-hold12" }), key: "n" };
  // 老调用：只有 styleName，仍是中文名(英文slug)
  const old = formatOpen(one, (id) => ({ rebound: "中期反转" }[id ?? ""] ?? ""));
  assert.match(old.body, /中期反转\(rebound-hold12\)/, "老调用行为不变");
  assert.ok(!old.body.includes("["), "老调用不带标记");

  // 新调用： advise + strategyName
  const advise = (t: EventTrade) => `重点跟(${t.variant})`;
  const namer = (style?: string, variant?: string) => variant === "rebound-hold12" ? "中期反转·持12天" : "中期反转";
  const fresh = formatOpen(one, (id) => id ?? "", advise, namer);
  assert.match(fresh.body, /中期反转·持12天/, "变体用中文名");
  assert.match(fresh.body, /\[重点跟\(rebound-hold12\)\]/, "带跟单标记");

  const batch = formatOpensBatch([one], (id) => id ?? "", advise, namer);
  assert.match(batch.body, /\[重点跟/);
});

test("研究仓和前瞻仓不进入正式跟单开平仓推送", () => {
  const d: EventDay[] = [{ date: "2026-12-14", trades: [
    T({ id: "follow", name: "正式跟单", entry: 10, exit: null }),
    T({ id: "foresight", name: "前瞻", entry: 10, exit: null, variant: "foresight" }),
    T({ id: "research", name: "研究", entry: 10, exit: 11, strategyId: "challenger-x" }),
  ] }];
  assert.deepEqual(collectPendingOpens(d, new Set(), "2026-12-14", false).pending.map((x) => x.trade.id), ["follow"]);
  assert.deepEqual(collectPendingExits(d, new Set(), "2026-12-14", false).pending.map((x) => x.trade.id), []);
});

test("一事一报：已卖仓不再出现在开仓事件", () => {
  const d: EventDay[] = [{ date: "2026-12-14", trades: [T({ id: "x", name: "当天买当天卖（T+1 不应发生）", entry: 10, exit: 11, exitDate: "2026-12-14" })] }];
  const opens = collectPendingOpens(d, new Set(), "2026-12-14", false);
  const exits = collectPendingExits(d, new Set(), "2026-12-14", false);
  assert.equal(opens.pending.length, 0, "已卖的不算开仓事件");
  assert.equal(exits.pending.length, 1, "只报一条卖出");
});
