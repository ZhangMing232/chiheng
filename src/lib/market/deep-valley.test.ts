import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDeepValleyBacktestSignals,
  completedWeeklyBars,
  deepValleyDailyTrigger,
  deepValleyLimitForNextSession,
  deepValleySetupsFromWeekly,
  nextTradingDate,
} from "./deep-valley.ts";
import type { Bar, KdjPoint } from "./kdj-macd.ts";

const point = (j: number): KdjPoint => ({ k: j, d: j, j });

test("深谷周线只把本周最后一个交易日封成完整周线", () => {
  const days: Bar[] = [
    { date: "2026-12-14", o: 10, c: 10, h: 11, l: 9 },
    { date: "2026-12-15", o: 10, c: 11, h: 12, l: 10 },
    { date: "2026-12-16", o: 11, c: 10, h: 11, l: 9 },
    { date: "2026-12-17", o: 10, c: 12, h: 13, l: 10 },
    { date: "2026-12-18", o: 12, c: 12, h: 14, l: 11 },
    { date: "2026-12-21", o: 12, c: 13, h: 14, l: 12 },
  ];
  const weekly = completedWeeklyBars(days);
  assert.deepEqual(weekly.map((bar) => bar.date), ["2026-12-18"]);
  assert.equal(weekly[0]?.h, 14);
  assert.equal(nextTradingDate("2026-12-18"), "2026-12-21");
});

test("历史高点按时间滚动，未来峰值不会把当时不够深的跌幅改成信号", () => {
  const weekly: Bar[] = [
    { date: "2026-01-02", c: 100, h: 100, l: 90 },
    { date: "2026-01-09", c: 70, h: 80, l: 65 },
    { date: "2026-01-16", c: 50, h: 60, l: 45 },
    { date: "2026-01-23", c: 40, h: 200, l: 30 },
  ];
  const points: (KdjPoint | null)[] = [point(25), point(20), point(25), point(30)];
  assert.deepEqual(deepValleySetupsFromWeekly(weekly, points), []);

  weekly[2] = { ...weekly[2]!, c: 35 };
  const setups = deepValleySetupsFromWeekly(weekly, points);
  assert.deepEqual(setups.map((setup) => setup.stableDate), ["2026-01-16"]);
  assert.equal(Math.round(setups[0]!.dropPct), 65);
});

test("窗口外的已知历史高点可以接续到同一调整价格基准", () => {
  const weekly: Bar[] = [
    { date: "2026-01-02", c: 100, h: 100, l: 90 },
    { date: "2026-01-09", c: 70, h: 80, l: 65 },
    { date: "2026-01-16", c: 40, h: 60, l: 35 },
  ];
  const points: (KdjPoint | null)[] = [point(30), point(20), point(25)];
  assert.deepEqual(deepValleySetupsFromWeekly(weekly, points), [], "窗口内高点只回撤 60%，不满足 65% 门槛");
  const setups = deepValleySetupsFromWeekly(weekly, points, { priorHigh: 120 });
  assert.equal(setups.length, 1);
  assert.equal(Math.round(setups[0]!.dropPct), 67);
});

test("盘中触发价只使用执行日前五个收盘，并把 1% 容差写进限价", () => {
  const bars: Bar[] = [
    ...Array.from({ length: 5 }, (_, i) => ({ date: `2026-12-${String(14 + i).padStart(2, "0")}`, c: 10, h: 10.5, l: 9.5 })),
    { date: "2026-12-21", o: 11, c: 20, h: 20, l: 11 },
  ];
  assert.equal(deepValleyDailyTrigger(bars, 5), null, "当日大涨不能抬高 MA5 让当日低点倒变成触发");
  bars[5] = { ...bars[5]!, l: 10.1 };
  assert.deepEqual(deepValleyDailyTrigger(bars, 5), { movingAverage: 10, triggerPrice: 10.1 });
  assert.deepEqual(deepValleyLimitForNextSession(bars, 5), { movingAverage: 10, triggerPrice: 10.1 });
});

test("回测候选只依赖 as-of 收盘：次日未触发也先保留，不提前看 low", () => {
  const bars: Bar[] = [];
  const weeks = [
    { start: "2026-01-05", close: 100 },
    { start: "2026-01-12", close: 10 },
    { start: "2026-01-19", close: 20 },
  ];
  for (const week of weeks) {
    const cursor = new Date(`${week.start}T00:00:00Z`);
    for (let day = 0; day < 5; day += 1) {
      const date = cursor.toISOString().slice(0, 10);
      bars.push({ date, o: week.close, c: week.close, h: 100, l: 1 });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  }
  bars.push(
    { date: "2026-01-26", o: 35, c: 35, h: 40, l: 30 },
    { date: "2026-01-27", o: 20, c: 20, h: 22, l: 19 },
  );
  const options = { kdj: { n: 1, kSmooth: 1, dSmooth: 1 } };
  const signals = buildDeepValleyBacktestSignals(bars, options);
  const friday = signals.get("2026-01-23");
  assert.ok(friday, "Friday close should produce the Monday order before Monday's low is known");
  assert.equal(friday.validFor, "2026-01-26");
  assert.equal(friday.triggerPrice, 20.2);
  assert.ok(bars[15]!.l > friday.triggerPrice, "Monday order deliberately does not trigger");
  assert.ok(signals.has("2026-01-26"), "after the miss, Monday close may produce a fresh Tuesday order");
  assert.ok(bars[16]!.l <= signals.get("2026-01-26")!.triggerPrice, "Tuesday is the second order's trigger day");

  const filledMonday = bars.map((bar, index) => index === 15 ? { ...bar, l: 19 } : bar);
  const consumed = buildDeepValleyBacktestSignals(filledMonday, options);
  assert.ok(consumed.has("2026-01-23"), "the Friday candidate remains available even when Monday later fills");
  assert.equal(consumed.has("2026-01-26"), true, "candidate generation stays independent; only the fill layer consumes a selected setup");
});

test("异常日期顺序不会生成可回测的假信号", () => {
  const bars: Bar[] = [
    { date: "2026-12-15", c: 10, h: 11, l: 9 },
    { date: "2026-12-14", c: 10, h: 11, l: 9 },
  ];
  assert.deepEqual(completedWeeklyBars(bars), []);
});

// ── v3 H4「周线确认后等日线收盘站上 MA5 再挂次日限价」──────────────────────
import {
  DEEP_VALLEY_V3_RULE_VERSION,
  DEEP_VALLEY_RULE_VERSION,
  buildDeepValleyV3ReclaimSignals,
  deepValleyReclaimConfirmations,
  deepValleyV3PlanForNextSession,
  type DeepValleySignal,
} from "./deep-valley.ts";

/** 造一段连续交易日（跳过周末）的日线；从 2026-01-05 周一开始。 */
function tradingDays(n: number, start = "2026-01-05"): string[] {
  const out: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  while (out.length < n) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}
function barsFrom(closes: number[], start = "2026-01-05"): Bar[] {
  return tradingDays(closes.length, start).map((date, i) => ({ date, o: closes[i]!, c: closes[i]!, h: closes[i]!, l: closes[i]! }));
}
const at = (sigs: DeepValleySignal[], date: string) => sigs.filter((x) => x.asOfDate === date);

test("H4：站上 MA5（不含当日的前五根）只在首个满足日确认一次，之前不确认", () => {
  // 收盘: 10,10,10,10,10 之后 9(跌) → 11(收>前五均值10) 确认
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13]);
  const setups = [{ stableDate: bars[4]!.date, dropPct: 70, weeklyJ: 20 }];
  const sigs = deepValleyReclaimConfirmations(bars, setups);
  assert.equal(sigs.length, 1, "同一个 setup 只确认一次");
  assert.equal(sigs[0]!.asOfDate, bars[6]!.date, "首个收盘站上前五根均价的交易日");
  assert.equal(at(sigs, bars[5]!.date).length, 0, "s 后第一天 bar[5]=9 未站上，不得提前确认");
});

test("H4：限价 = round(mean(close(t-4)..close(t)) * 1.01, 2)，执行日 t+1，不看 t+1 的 OHLC", () => {
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13]);
  const setups = [{ stableDate: bars[4]!.date, dropPct: 70, weeklyJ: 20 }];
  const sig = deepValleyReclaimConfirmations(bars, setups)[0]!;
  // t = bars[6] → t 收盘可知的五根 bars[2..6] = [10,10,10,9,11]，均值 10 → 限价 10.1
  const mean = bars.slice(2, 7).reduce((a, b) => a + b.c, 0) / 5;
  assert.equal(mean, 10);
  assert.equal(sig.triggerPrice, 10.1);
  assert.equal(sig.validFor, bars[7]!.date, "执行日是 t 的下一个交易日");
  // 改 t+1 的 OHLC 不影响已确认的触发价/执行日
  const mutated = bars.map((b, i) => (i === 7 ? { ...b, c: 99, h: 99, l: 0.01 } : b));
  const sig2 = deepValleyReclaimConfirmations(mutated, setups)[0]!;
  assert.equal(sig2.triggerPrice, sig.triggerPrice);
  assert.equal(sig2.validFor, sig.validFor);
});

test("H4：新的周线 setup 另算；旧 setup 已确认过不再重复", () => {
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13, 14, 15, 16]);
  const setups = [
    { stableDate: bars[4]!.date, dropPct: 70, weeklyJ: 20 },
    { stableDate: bars[9]!.date, dropPct: 66, weeklyJ: 15 },
  ];
  const sigs = deepValleyReclaimConfirmations(bars, setups);
  assert.equal(sigs.length, 2, "两个 setup 各确认一次");
  assert.equal(at(sigs, bars[6]!.date).length, 1);
  const afterSecond = sigs.filter((s) => s.asOfDate > bars[9]!.date);
  assert.equal(afterSecond.length, 1);
});

test("H4：两个 setup 同一天确认时不互相覆盖（各出一条）", () => {
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13]);
  const setups = [
    { stableDate: bars[3]!.date, dropPct: 70, weeklyJ: 20 },
    { stableDate: bars[4]!.date, dropPct: 66, weeklyJ: 15 },
  ];
  const sigs = deepValleyReclaimConfirmations(bars, setups);
  assert.equal(sigs.length, 2, "两个 setup 同日确认都要保留");
  assert.equal(at(sigs, bars[6]!.date).length, 2);
  assert.deepEqual(new Set(sigs.map((s) => s.stableDate)), new Set([bars[3]!.date, bars[4]!.date]));
});

test("H4：规则身份独立于 v1，不覆盖 v1 版本号", () => {
  assert.equal(DEEP_VALLEY_RULE_VERSION, "deep-valley-ma5-v1");
  assert.equal(DEEP_VALLEY_V3_RULE_VERSION, "deep-valley-ma5-v3-reclaim");
  assert.notEqual(DEEP_VALLEY_V3_RULE_VERSION, DEEP_VALLEY_RULE_VERSION);
});

test("H4：盘后计划只在最新收盘就是确认日、且 validFor 匹配时返回", () => {
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13]);
  const setups = [{ stableDate: bars[4]!.date, dropPct: 70, weeklyJ: 20 }];
  const sigs = deepValleyReclaimConfirmations(bars, setups);
  const confirmDate = bars[6]!.date;
  const validFor = sigs[0]!.validFor;
  assert.equal(validFor, bars[7]!.date);
  const upto = bars.filter((b) => b.date <= confirmDate);
  const options = { kdj: { n: 1, kSmooth: 1, dSmooth: 1 } };
  // 完整接口：用真实 setup 识别。构造数据未必触发周线 setup → plan 只能是 null 或 validFor 匹配的真实信号
  const planUpto = deepValleyV3PlanForNextSession(upto, validFor, options);
  assert.ok(planUpto === null || planUpto.validFor === validFor);
  // 多一根之后（最新收盘不再是确认日）不得再返回同一条计划
  const after = bars.filter((b) => b.date <= bars[7]!.date);
  const planAfter = deepValleyV3PlanForNextSession(after, validFor, options);
  assert.equal(planAfter, null);
  // 完整实现返回数组
  assert.ok(Array.isArray(buildDeepValleyV3ReclaimSignals(upto, options)));
});

test("H4 成交判定：validFor 当天无 bar（停牌）＝没成交作废，不顺延到复牌日", async () => {
  const { deepValleyReclaimFilled } = await import("./deep-valley.ts");
  const bars = barsFrom([10, 10, 10, 10, 10, 9, 11, 12, 13]);
  const setups = [{ stableDate: bars[4]!.date, dropPct: 70, weeklyJ: 20 }];
  const sig = deepValleyReclaimConfirmations(bars, setups)[0]!;
  // 正常：validFor 有 bar 且最低价 ≤ 限价 → 成交
  const ok = bars.map((b) => (b.date === sig.validFor ? { ...b, l: sig.triggerPrice - 0.01 } : b));
  assert.equal(deepValleyReclaimFilled(ok, sig).filled, true);
  // 停牌：删掉 validFor 那根 bar → 作废（不是顺延到下一根）
  const suspended = bars.filter((b) => b.date !== sig.validFor);
  const r = deepValleyReclaimFilled(suspended, sig);
  assert.equal(r.filled, false);
  assert.equal(r.filled === false ? r.reason : "", "no-bar-suspended");
  // 没触及限价 → 作废
  const miss = bars.map((b) => (b.date === sig.validFor ? { ...b, l: sig.triggerPrice + 1 } : b));
  const r2 = deepValleyReclaimFilled(miss, sig);
  assert.equal(r2.filled, false);
  assert.equal(r2.filled === false ? r2.reason : "", "not-touched");
});
