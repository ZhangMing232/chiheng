import assert from "node:assert/strict";
import { test } from "node:test";
import { toWeekly, firstWeeklyStable, findBuyPoint } from "./rebound-reversal.ts";
import { existsSync, readFileSync } from "node:fs";
import type { Bar } from "./kdj-macd.ts";

/** 用天脉 301626 的真实周线/日线形状做测试（价格可缩放，但保留结构） */
function tianmaiLike(): Bar[] {
  // 简化重现天脉的走势：周线 J 超卖(-6.8)→拐头(3.8)，日线 站上MA5→回踩→再站上
  // 构造一段价格序列，让周线出现 J<0 后拐头回正，日线出现 站上→回踩→再站上
  const bars: Bar[] = [];
  let c = 300;
  const push = (date: string, close: number, low: number, high: number) => {
    bars.push({ date, c: close, l: low, h: high });
  };
  // 一段下跌（制造周线超卖）
  for (let i = 0; i < 40; i++) {
    c = c * (1 - 0.02);
    push(`d${i}`, c, c * 0.97, c * 1.01);
  }
  // 一段低位震荡 + 周线 J 拐头
  for (let i = 0; i < 5; i++) {
    c = c * 1.005;
    push(`d${40 + i}`, c, c * 0.97, c * 1.02);
  }
  return bars;
}

test("toWeekly：按自然周聚合，取周最后交易日", () => {
  const bars: Bar[] = [
    { date: "2026-12-07", c: 10, h: 11, l: 9 }, // 周一
    { date: "2026-12-08", c: 11, h: 12, l: 10 }, // 周二
    { date: "2026-12-11", c: 12, h: 13, l: 11 }, // 周五
    { date: "2026-12-14", c: 13, h: 14, l: 12 }, // 下周一
  ];
  const w = toWeekly(bars);
  assert.equal(w.length, 2);
  assert.equal(w[0].date, "2026-12-11");
  assert.equal(w[0].c, 12);
  assert.equal(w[0].h, 13);
  assert.equal(w[0].l, 9); // 周最低
  assert.equal(w[1].date, "2026-12-14");
});

test("firstWeeklyStable：能定位 J 局部低点(<30)后拐头回正的那周", () => {
  // 用真实天脉数据（临时文件）测——真实数据比构造数据可靠
  if (!existsSync("/tmp/tianmai.json")) return; // 没有真实数据就跳过
  const rows = JSON.parse(readFileSync("/tmp/tianmai.json", "utf8")) as { date: string; o: number; h: number; l: number; c: number; v: number }[];
  const bars: Bar[] = rows.map((r) => ({ date: r.date, c: r.c, h: r.h, l: r.l, o: r.o }));
  const weekly = toWeekly(bars);
  const stable = firstWeeklyStable(weekly);
  assert.equal(stable, "2026-11-27", "天脉周线企稳日 = 11-27");
});

test("findBuyPoint：天脉结构能找到「回踩后再站上」的买点（无前视：次日开盘买）", () => {
  // 构造：周线企稳后，日线 站上MA5 → 回踩破MA5(贴MA10) → 再站上MA5 → 次日回踩不破 → 再次日开盘买
  const bars: Bar[] = [];
  for (let i = 0; i < 20; i++) bars.push({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, c: 100 - i * 0.5, h: 101 - i * 0.5, l: 99 - i * 0.5, o: 100 - i * 0.5 });
  // 周线企稳日（假设 11-27，J 拐头）
  bars.push({ date: "2026-11-27", c: 104, h: 106, l: 100, o: 103 }); // 站上
  bars.push({ date: "2026-11-30", c: 106, h: 107, l: 104, o: 105 });
  // 回踩：跌破 MA5，贴 MA10
  bars.push({ date: "2026-12-04", c: 99, h: 102, l: 97, o: 100 }); // 破 MA5
  bars.push({ date: "2026-12-07", c: 98, h: 100, l: 96, o: 98 }); // 贴 MA10 不破
  // 再站上 MA5
  bars.push({ date: "2026-12-08", c: 103, h: 105, l: 99, o: 100 }); // 再站上
  // 次日回踩 MA5 不破（收盘确认）
  bars.push({ date: "2026-12-09", c: 104, h: 106, l: 101, o: 102 }); // 回踩不破
  // 再次日开盘买入（无前视）
  bars.push({ date: "2026-12-10", c: 105, h: 107, l: 103, o: 104 }); // 买入日
  const sig = findBuyPoint(bars, "2026-11-27", 0.03);
  assert.ok(sig, "应找到买点");
  assert.equal(sig!.date, "2026-12-10", "买入日 = 回踩确认次日");
  assert.equal(sig!.buy, 104, "买入价 = 次日开盘价");
});
