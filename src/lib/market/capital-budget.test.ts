/**
 * 资金预算层守门测试（任务书 009）。
 * 钉住：缺配置=不限额、两条满仓条件、边界、只管进不管出（本模块根本不碰卖出）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  readCapitalBudget,
  budgetStatusOf,
  formatBudgetLine,
  formatBudgetNotice,
  isCalendarDate,
  type CapitalBudget,
} from "./capital-budget.ts";

const B: CapitalBudget = { totalCapital: 600000, perTrade: 20000, maxOpenPositions: 30 };

test("缺配置 / 坏配置 = 不限预算（样本工厂模式，向后兼容）", async () => {
  assert.equal(await readCapitalBudget("/nonexistent/dir/xyz"), null);
});

test("startedAt：只接受真实日历日期，格式像日期的非法值会忽略", async () => {
  assert.equal(isCalendarDate("2026-12-16"), true);
  assert.equal(isCalendarDate("2026-02-31"), false);
  assert.equal(isCalendarDate("2026-13-99"), false);
  assert.equal(isCalendarDate("昨天"), false);
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "chiheng-budget-date-"));
  try {
    writeFileSync(join(dir, "capital-budget.json"), JSON.stringify({
      totalCapital: 100000, perTrade: 20000, maxOpenPositions: 5, startedAt: "2026-02-31",
    }));
    const budget = await readCapitalBudget(dir);
    assert.equal(budget?.startedAt, undefined, "非法日期忽略后，会数全部未结仓位，避免 undercount");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("三个字段必须是正数，缺一个就当没配（不拿 0/NaN 把开仓全停）", () => {
  const f = budgetStatusOf(null, 999);
  assert.equal(f.enabled, false);
  assert.equal(f.full, false, "不限额时永不 full");
  assert.equal(formatBudgetLine(f), null, "不限额时不显示预算行");
  assert.equal(formatBudgetNotice(f), null);
});

test("仓位上限：未结持仓 ≥ maxOpenPositions → full", () => {
  // 用资金上限很宽松的配置，单独验仓位条件（否则 30 只同时命中两个上限）
  const loose: CapitalBudget = { totalCapital: 9999999, perTrade: 1000, maxOpenPositions: 30 };
  const f = budgetStatusOf(loose, 30);
  assert.equal(f.full, true);
  assert.match(f.blockReason!, /30\/30 只/);
  assert.match(f.blockReason!, /仓位上限/);
  // 29 只还没满（29 < 30）
  assert.equal(budgetStatusOf(loose, 29).full, false);
});

test("资金上限：未结持仓 × perTrade ≥ totalCapital → full", () => {
  const tight: CapitalBudget = { totalCapital: 300000, perTrade: 20000, maxOpenPositions: 100 };
  const f = budgetStatusOf(tight, 15); // 15×2万=30万，够 30 万 → full
  assert.equal(f.full, true);
  assert.match(f.blockReason!, /¥300000\/¥300000/);
  assert.match(f.blockReason!, /资金上限/);
});

test("两条件同时命中，理由都说清", () => {
  const f = budgetStatusOf(B, 40); // 40>30 仓 且 40×2万=80万>60万
  assert.equal(f.full, true);
  assert.match(f.blockReason!, /持仓 40\/30 只且已用/);
});

test("预算状态行渲染：未配不显示，配了显示进度，满了标只出不进", () => {
  assert.equal(formatBudgetLine(budgetStatusOf(B, 12)), "预算 12/30 仓 · 已用 ¥240000/¥600000");
  const full = formatBudgetLine(budgetStatusOf(B, 30));
  assert.match(full!, /预算 30\/30 仓/);
  assert.match(full!, /预算已满，只出不进/);
});

test("无新仓说明的预算单列：只有满仓才说「今日有票不买」", () => {
  assert.equal(formatBudgetNotice(budgetStatusOf(B, 12)), null, "没满不打扰");
  const notice = formatBudgetNotice(budgetStatusOf(B, 30))!;
  assert.match(notice, /预算满 30\/30 仓/);
  assert.match(notice, /今日有票不买/);
  assert.match(notice, /只出不进/);
  assert.match(notice, /卖出\/结算照常/, "明确说出不受影响");
});

test("边界：刚好达到上限算满，perTrade×open 用整数不精度漂", () => {
  assert.equal(budgetStatusOf(B, 30).full, true, "等于上限算满");
  const f = budgetStatusOf({ totalCapital: 100, perTrade: 33, maxOpenPositions: 10 }, 3);
  assert.equal(f.usedCapital, 99, "3×33=99，别算出 99.00000001");
  assert.equal(f.full, false);
});

test("2026-12-16：startedAt 可选——合法日期才生效，缺省不影响旧行为", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "chiheng-budget-"));
  try {
    writeFileSync(
      join(dir, "capital-budget.json"),
      JSON.stringify({ totalCapital: 100000, perTrade: 20000, maxOpenPositions: 5, startedAt: "2026-12-16" }),
      "utf8",
    );
    const b = await readCapitalBudget(dir);
    assert.equal(b?.startedAt, "2026-12-16");
    writeFileSync(
      join(dir, "capital-budget.json"),
      JSON.stringify({ totalCapital: 100000, perTrade: 20000, maxOpenPositions: 5, startedAt: "昨天" }),
      "utf8",
    );
    const bad = await readCapitalBudget(dir);
    assert.equal(bad?.startedAt, undefined, "非法 startedAt 忽略，不影响预算本体");
    assert.equal(bad?.totalCapital, 100000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maxTotalRisk：可选总风险上限合法才生效，非法忽略且不影响预算本体", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "chiheng-budget-risk-"));
  try {
    writeFileSync(
      join(dir, "capital-budget.json"),
      JSON.stringify({ totalCapital: 100000, perTrade: 20000, maxOpenPositions: 5, maxTotalRisk: 3000 }),
      "utf8",
    );
    const ok = await readCapitalBudget(dir);
    assert.equal(ok?.maxTotalRisk, 3000);

    writeFileSync(
      join(dir, "capital-budget.json"),
      JSON.stringify({ totalCapital: 100000, perTrade: 20000, maxOpenPositions: 5, maxTotalRisk: 0 }),
      "utf8",
    );
    const bad = await readCapitalBudget(dir);
    assert.equal(bad?.maxTotalRisk, undefined, "非法上限忽略，不把整个预算关掉");
    assert.equal(bad?.totalCapital, 100000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
