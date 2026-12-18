/**
 * 跟单建议的守门测试（2026-12-16）：
 * 只算已落袋、变体中文名、五档标记、样本少不吹强结论。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeClosedStats,
  followTagOf,
  strategyKey,
  variantNameMap,
  makeStrategyNamer,
  makeFollowAdvicer,
  MIN_FOLLOW_SAMPLES,
} from "./follow-advice.ts";
import type { EventDay, EventTrade } from "./trade-events.ts";

const T = (p: Partial<EventTrade> & { id: string; name: string; entry: number; exit: number | null }): EventTrade => ({ ...p });

function closedDays(style: string, variant: string | undefined, rets: number[]): EventDay[] {
  return [{
    date: "2026-12-01",
    trades: rets.map((r, i) => T({
      id: `${style}-${i}`, name: `票${i}`, entry: 100,
      exit: 100 * (1 + (r + 0.302) / 100), // 加回费用 → 落袋净 = r%
      exitReason: "time", style, variant,
    })),
  }];
}

test("strategyKey：变体用 style/variant，母策略只用 style", () => {
  assert.equal(strategyKey(T({ id: "a", name: "a", entry: 1, exit: null, style: "value", variant: "value-stop10" })), "value/value-stop10");
  assert.equal(strategyKey(T({ id: "b", name: "b", entry: 1, exit: null, style: "despair" })), "despair");
});

test("computeClosedStats：只算已平仓，浮仓不算", () => {
  const days: EventDay[] = [{ date: "2026-12-01", trades: [
    T({ id: "c", name: "平", entry: 100, exit: 110, style: "value" }),
    T({ id: "o", name: "浮", entry: 100, exit: null, style: "value" }),
  ] }];
  const s = computeClosedStats(days);
  assert.equal(s["value"]?.n, 1, "浮仓不算战绩");
  assert.ok(Math.abs(s["value"]!.avgPct - 9.698) < 0.01, "扣费 +10%-0.302% ≈ 9.698%");
});

test("computeClosedStats：研究仓与前瞻观察腿不进跟单战绩", () => {
  const days: EventDay[] = [{ date: "2026-12-01", trades: [
    T({ id: "real", name: "实盘", entry: 100, exit: 110, style: "value" }),
    T({ id: "paper", name: "研究仓", entry: 100, exit: 200, style: "value", strategyId: "genome-1" }),
    T({ id: "fore", name: "前瞻", entry: 100, exit: 300, style: "relay", variant: "foresight" }),
  ] }];
  const s = computeClosedStats(days);
  assert.equal(s["value"]?.n, 1);
  assert.equal(s["relay/foresight"], undefined);
  assert.equal(Object.keys(s).length, 1);
});

test("followTagOf：赚钱变体→重点跟，稳定微赚→稳着跟，亏→别跟", () => {
  const strong = computeClosedStats(closedDays("rebound", "rebound-hold12", Array(14).fill(10)));
  assert.equal(followTagOf(T({ id: "x", name: "x", entry: 1, exit: null, style: "rebound", variant: "rebound-hold12" }), strong).tone, "strong");

  const steady = computeClosedStats(closedDays("value", "value-stop10", Array(19).fill(0.5)));
  assert.equal(followTagOf(T({ id: "x", name: "x", entry: 1, exit: null, style: "value", variant: "value-stop10" }), steady).tone, "steady");

  const bad = computeClosedStats(closedDays("breakout", undefined, Array(20).fill(-3)));
  assert.equal(followTagOf(T({ id: "x", name: "x", entry: 1, exit: null, style: "breakout" }), bad).tone, "bad");
});

test("followTagOf：样本少不吹强结论；母策略 value/despair 标底仓别追", () => {
  const few = computeClosedStats(closedDays("rebound", "rb", [20, 20, 20]));
  const fewTag = followTagOf(T({ id: "x", name: "x", entry: 1, exit: null, style: "rebound", variant: "rb" }), few);
  assert.equal(fewTag.tone, "observe");
  assert.match(fewTag.text, /样本少/);

  const base = followTagOf(T({ id: "x", name: "x", entry: 1, exit: null, style: "value" }), {});
  assert.equal(base.tone, "base");
  assert.match(base.text, /底仓·别追/);
  assert.ok(MIN_FOLLOW_SAMPLES === 10);
});

test("变体中文名映射 + 策略名回调", () => {
  const m = variantNameMap([{ id: "rebound-hold12", name: "中期反转·持12天" }, { id: "value-stop10", name: "低估值·止损放宽" }]);
  const namer = makeStrategyNamer((id) => ({ value: "低估值", despair: "绝望底仓" }[id ?? ""] ?? "未标"), m);
  assert.equal(namer("rebound", "rebound-hold12"), "中期反转·持12天");
  assert.equal(namer("value", "value-stop10"), "低估值·止损放宽");
  assert.equal(namer("value", undefined), "低估值");
  assert.equal(namer("relay", "foresight"), "前瞻腿", "前瞻腿(variant=foresight)给中文名，不露英文");
  assert.equal(namer("despair", "unknown-id"), "unknown-id", "查不到的变体退回 id，不编名");
});

test("makeFollowAdvicer：端到端从账本到标记文案", () => {
  const advise = makeFollowAdvicer(closedDays("rebound", "rebound-hold12", Array(14).fill(10)));
  const text = advise(T({ id: "x", name: "x", entry: 1, exit: null, style: "rebound", variant: "rebound-hold12" }));
  assert.match(text, /重点跟/);
  assert.match(text, /14笔/);
});
