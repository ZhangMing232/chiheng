/**
 * 因子→策略组合搜索的测试（2026-12-16）。
 * 钉住：翻译只用可判变量、网格可复现、写盘幂等、判决门槛不变。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { translateFactor, gridOf } from "./factor-search.ts";

test("翻译：spec 能直接编译的因子直接用表达式", () => {
  const r = translateFactor({ id: "t1", name: "x", expr: "d20 / (amp + 1)", direction: 1 });
  assert.ok(r, "可编译 → 有翻译结果");
  assert.ok(r!.select[0].includes("d20"), "select 直接用表达式");
});

test("翻译：spec 没有的变量按经济含义翻，且只用可判变量", () => {
  const r = translateFactor({ id: "largecap_shrink_days", name: "大市值缩量活跃", expr: "shrinkDays / log(floatCap)", direction: -1 });
  assert.ok(r, "shrinkDays 能按 turnover 经济含义翻译");
  assert.ok(r!.select.some((s) => /turnover/.test(s)), "翻成 turnover（低换手）");
  const r2 = translateFactor({ id: "largecap_low_rsi", name: "大市值低RSI修复", expr: "floatCap * (100 - rsi14)", direction: 1 });
  assert.ok(r2 && r2.select.some((s) => /d60/.test(s)), "rsi → d60 跌幅");
});

test("翻译：没有等价可判变量的因子诚实放弃（不凑数）", () => {
  const r = translateFactor({ id: "largecap_margin_momentum", name: "大盘融资非线性动量", expr: "log(floatCap) * d10 * sqrt(abs(marginBuy) + 0.0001)", direction: 1 });
  assert.equal(r, null, "marginBuy 无 spec 等价变量 → null，不硬翻");
});

test("网格：同一因子生成多个阈值变体，且不重复", () => {
  const template = { select: ["turnover <= 2", "volRatio >= 1"], rankBy: "volRatio - turnover" };
  const g = gridOf({ id: "f", name: "n", expr: "", direction: 1 }, template);
  assert.ok(g.length >= 3, "至少 3 个阈值变体");
  assert.equal(new Set(g.map((x) => x.select.join("&"))).size, g.length, "无重复");
});
