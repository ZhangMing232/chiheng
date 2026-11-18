import assert from "node:assert/strict";
import { test } from "node:test";
import { judgePaper, MIN_SAMPLES, MIN_WIN_RATE } from "./lib/daban-paper.ts";

/** 造一批净收益样本 */
function trades(nets) {
  return nets.map((net, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, "0")}`,
    name: `票${i}`,
    code: "sh600000",
    buy: 10,
    sell: 10 + net / 100 * 10,
    net,
  }));
}

test("样本不足 15 笔 → 不通过（宁可保守，不放没验证的信号上真钱）", () => {
  const r = judgePaper(trades([2, 3, 1, 2]), 105000); // 只有 4 笔
  assert.equal(r.passed, false);
  assert.match(r.reason, /样本不足/);
});

test("累计为负 → 不通过（不赚钱不上真钱）", () => {
  // 15 笔，13 胜但都是 +1%，2 笔大亏 -10%，累计为负
  const nets = [...Array(13).fill(1), -10, -10];
  const r = judgePaper(trades(nets), 98000);
  assert.equal(r.passed, false);
  assert.match(r.reason, /累计收益为负/);
});

test("胜率不足 55% → 不通过", () => {
  // 15 笔，8 胜 7 负，但胜的多赚一点，累计为正；胜率 8/15=53.3% < 55%
  const nets = [...Array(8).fill(3), ...Array(7).fill(-1)];
  const r = judgePaper(trades(nets), 117000);
  assert.equal(r.passed, false);
  assert.match(r.reason, /胜率/);
});

test("样本够 + 累计为正 + 胜率达标 → 通过", () => {
  const nets = [...Array(12).fill(2), ...Array(3).fill(-1)]; // 12胜3负=80%，累计+21
  const r = judgePaper(trades(nets), 121000);
  assert.equal(r.passed, true);
});

test("阈值常量不许被改坏：样本≥15、胜率≥55%", () => {
  assert.equal(MIN_SAMPLES, 15, "样本阈值 15 笔");
  assert.equal(MIN_WIN_RATE, 55, "胜率阈值 55%");
});
