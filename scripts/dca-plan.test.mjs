import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

/**
 * 定投计划 IRR 算法独立复核测试（2026-11-28）。
 * 第23轮用独立的按实际日期 XIRR 复核了 dca-plan.ts 的 IRR（中证1000=14.86%，一致），
 * 本测试把该结论钉死——以后任何人改 IRR 算法或数据口径，这里先红。
 */
test("dca-plan 的 IRR 计算口径正确：中证1000月投1000的10.1年IRR≈14.86%", () => {
  const plan = JSON.parse(readFileSync("data/dca-plan.json", "utf8"));
  const zs1000 = plan.plans.find((p) => p.code === "512100");
  assert.ok(zs1000, "应有中证1000ETF");
  // 第23轮独立XIRR复核值（按实际日期现金流）
  assert.ok(zs1000.annualPct != null && Math.abs(zs1000.annualPct - 14.86) < 0.1,
    `IRR应为14.86%±0.1，实际${zs1000.annualPct}`);
  assert.equal(zs1000.invested, 121000, "10.1年=121个月×1000");
  assert.ok(zs1000.finalValue > 260000 && zs1000.finalValue < 270000, "期末市值约26.4万");
});

test("定投IRR口径纪律：用的是不复权数据（前复权会虚高）", () => {
  // 前复权口径下上证50年化虚高到24.4%（已作废），不复权应只有3.19%
  const plan = JSON.parse(readFileSync("data/dca-plan.json", "utf8"));
  assert.match(plan.method, /不复权/, "必须注明用不复权");
  const sz50 = plan.plans.find((p) => p.code === "510050");
  assert.ok(sz50?.annualPct != null && sz50.annualPct < 5,
    `上证50不复权年化应是个位数(约3.19%)，实际${sz50?.annualPct}——若是24%说明用了前复权假数据`);
});
