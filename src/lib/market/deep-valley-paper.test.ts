import assert from "node:assert/strict";
import test from "node:test";
import {
  canOpenDeepValleyPaper,
  deepValleyPaperCapacity,
  DEEP_VALLEY_STRATEGY_ID,
  judgeDeepValleyPaper,
  startDeepValleyPaper,
} from "./deep-valley-paper.ts";
import { DEEP_VALLEY_RULE_VERSION } from "./deep-valley.ts";
import type { VerdictTrade } from "./genome-verdict.ts";

const passingBacktest = {
  ruleVersion: DEEP_VALLEY_RULE_VERSION,
  runAt: "2026-11-20T15:00:00.000Z",
  trades: 30,
  exitDays: 20,
  excessPp: 1,
  clusteredT: 2.1,
  halvesSameSign: true,
  activePaperFamilies: 0,
} as const;

function sampleTrades(direction: 1 | -1): VerdictTrade[] {
  return Array.from({ length: 30 }, (_, i) => {
    const day = Math.floor(i / 3) + 1;
    const variation = ((i % 3) - 1) * 0.006 + (day % 4) * 0.002;
    return {
      ret: direction * (0.04 + variation),
      bench: 0.002,
      exitDate: `2026-11-${String(day).padStart(2, "0")}`,
    };
  });
}

test("深谷纸面容量是每版最多 3 笔/日、30 笔持仓", () => {
  assert.equal(deepValleyPaperCapacity(0, 0), 3);
  assert.equal(deepValleyPaperCapacity(28, 1), 2);
  assert.equal(deepValleyPaperCapacity(30, 0), 0);
  assert.equal(deepValleyPaperCapacity(0, 3), 0);
});

test("样本不足继续观察，达标或淘汰后停止新开仓", () => {
  assert.equal(canOpenDeepValleyPaper(null), false, "没有录取状态时不能自动进入纸面验证");
  assert.equal(startDeepValleyPaper(null, "2026-12-01"), null, "没有回测证据时不能录取纸面版本");
  const initial = startDeepValleyPaper(null, "2026-12-01", passingBacktest);
  assert.ok(initial);
  assert.equal(canOpenDeepValleyPaper(initial), true, "显式启动的版本可以开始纸面验证");
  assert.equal(initial.strategyId, DEEP_VALLEY_STRATEGY_ID);
  const waiting = judgeDeepValleyPaper(initial, sampleTrades(1).slice(0, 12), "2026-12-10");
  assert.equal(waiting.status, "running");
  assert.equal(waiting.paperVerdict?.trades, 12);

  const qualified = judgeDeepValleyPaper(waiting, sampleTrades(1), "2026-12-20");
  assert.equal(qualified.status, "qualified");
  assert.equal(canOpenDeepValleyPaper(qualified), false);
  assert.equal(judgeDeepValleyPaper(qualified, sampleTrades(-1), "2026-12-21"), qualified);
});

test("当前已占满三个纸面家族时，深谷回测通过也不能超额录取", () => {
  assert.equal(startDeepValleyPaper(null, "2026-12-01", { ...passingBacktest, activePaperFamilies: 3 }), null);
});

test("录取要求完整通过回测门槛", () => {
  for (const changes of [
    { trades: 29 },
    { exitDays: 19 },
    { excessPp: 0 },
    { clusteredT: 1.99 },
    { halvesSameSign: false },
  ]) {
    assert.equal(startDeepValleyPaper(null, "2026-12-01", { ...passingBacktest, ...changes }), null);
  }
});

test("纸面判决为稳定负超额时淘汰该版本", () => {
  const initial = startDeepValleyPaper(null, "2026-12-01", passingBacktest);
  assert.ok(initial);
  const rejected = judgeDeepValleyPaper(initial, sampleTrades(-1), "2026-12-20");
  assert.equal(rejected.status, "rejected");
  assert.equal(canOpenDeepValleyPaper(rejected), false);
  assert.match(rejected.paperVerdict?.reason ?? "", /跑输|负超额|超额/);
});
