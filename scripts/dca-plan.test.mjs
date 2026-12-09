import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { irr } from "./lib/irr.ts";

/**
 * 定投 IRR 口径测试（2026-11-28 第 23 轮独立 XIRR 复核；2026-12-09 重构）。
 *
 * 重构原因：原来钉的是 data/dca-plan.json 的**活数据**（月投窗口逐月变长、
 * 价格每天动，annualPct 14.86 → 15.65 → 14.97 一路漂），注定每月漂红一次——
 * 第 23 轮的「独立复核一致」结论应该钉在**算法**上。现在：
 *   - 算法钉死：irr() 固定现金流 + 期望值由独立实现复核（一组二次方程精确解
 *     r=0.1 可手算，一组分数年现金流用 Python 二分独立算到 8 位）。
 *   - 数据口径钉死：不复权、上证50 年化个位数（前复权会虚高到 24%，这是大坑）。
 *   - 活数据只做漂移免疫的合理性断言（投入=月数×1000、年化量级）。
 */

test("irr 算法钉死：精确解现金流应得 10%（可手算的二次方程）", () => {
  // -1000 - 1000/(1+r) + 2310/(1+r)^2 = 0 → (1+r)=1.1 精确解
  const r = irr([{ t: 0, amt: -1000 }, { t: 1, amt: -1000 }, { t: 2, amt: 2310 }]);
  assert.ok(r != null && Math.abs(r - 0.1) < 1e-9, `应为 0.1，实际 ${r}`);
});

test("irr 算法钉死：分数年现金流 = 独立 Python 二分参考值 0.04992213", () => {
  const r = irr([{ t: 0, amt: -1000 }, { t: 0.5, amt: -1000 }, { t: 1.25, amt: 2100 }]);
  assert.ok(r != null && Math.abs(r - 0.04992213) < 1e-6, `应为 0.04992213，实际 ${r}`);
});

test("irr 无解返回 null，不硬凑数字", () => {
  assert.equal(irr([{ t: 0, amt: -1000 }, { t: 1, amt: -1000 }]), null);
});

test("定投IRR口径纪律：用的是不复权数据（前复权会虚高）", () => {
  // 前复权口径下上证50年化虚高到24.4%（已作废），不复权应只有3.19%
  const plan = JSON.parse(readFileSync("data/dca-plan.json", "utf8"));
  assert.match(plan.method, /不复权/, "必须注明用不复权");
  const sz50 = plan.plans.find((p) => p.code === "510050");
  assert.ok(sz50?.annualPct != null && sz50.annualPct < 5,
    `上证50不复权年化应是个位数(约3.19%)，实际${sz50?.annualPct}——若是24%说明用了前复权假数据`);
});

test("dca-plan 活数据合理性（漂移免疫）：投入=月数×1000、年化量级正常", () => {
  const plan = JSON.parse(readFileSync("data/dca-plan.json", "utf8"));
  const zs1000 = plan.plans.find((p) => p.code === "512100");
  assert.ok(zs1000, "应有中证1000ETF");
  // 窗口逐月变长，不钉具体月数——只钉「整月投入」与合理区间
  assert.ok(zs1000.invested > 0 && zs1000.invested % 1000 === 0, "投入应是 1000 的整倍数");
  const months = zs1000.invested / 1000;
  assert.ok(months >= 100 && months <= 200, `月数应约 120（实际 ${months}）`);
  assert.ok(zs1000.annualPct != null && zs1000.annualPct > 3 && zs1000.annualPct < 30,
    `中证1000定投年化应在合理量级，实际 ${zs1000.annualPct}（超出=算法或数据口径又坏了，先跑 irr 单测定位）`);
  assert.ok(zs1000.finalValue > zs1000.invested * 1.5, "长期定投该有正收益，否则查数据");
});
