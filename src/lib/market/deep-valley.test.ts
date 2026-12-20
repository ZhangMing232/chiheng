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
