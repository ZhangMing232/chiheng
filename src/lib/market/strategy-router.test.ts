import assert from "node:assert/strict";
import { test } from "node:test";
import { routeStrategy, describeEnvironment, type VerifiedSignal } from "./strategy-router.ts";

test("牛市区：拿住 ETF，即使有信号也让位", () => {
  const sig: VerifiedSignal[] = [{ name: "某信号", t: 12, meanPct: 2, n: 500 }];
  const r = routeStrategy({ regime: "进攻", phase: "升温", signals: sig });
  assert.equal(r.key, "hold_etf");
  assert.ok(r.maxMainPosition >= 0.8, "牛市区主力可重仓");
  assert.ok(r.dont.some((x) => x.includes("短线")), "牛市区不做短线");
});

test("熊市 + 无信号：空仓等待，主力仓位 0", () => {
  const r = routeStrategy({ regime: "空仓", phase: "冰点", signals: [] });
  assert.equal(r.key, "wait_empty");
  assert.equal(r.maxMainPosition, 0, "无信号主力一分不动");
  assert.ok(r.action.includes("空仓"));
});

test("熊市 + 有 t≥2 信号：进攻，信号优先于默认空仓", () => {
  const r = routeStrategy({
    regime: "空仓",
    signals: [{ name: "主线抄底", t: 3.5, meanPct: 1.2, n: 300 }],
  });
  assert.equal(r.key, "attack_signal");
  assert.ok(r.title.includes("主线抄底"));
  assert.ok(r.maxTrialPct <= 0.2, "试点单笔≤20%");
});

test("牛市区信号让位：即使信号很强也不 attack", () => {
  const r = routeStrategy({
    regime: "进攻",
    signals: [{ name: "强信号", t: 20, meanPct: 5, n: 1000 }],
  });
  assert.equal(r.key, "hold_etf", "牛市不因信号切换成短线");
});

test("筑底/观察：小仓底仓，主力不重仓", () => {
  const r = routeStrategy({ regime: "观察", phase: "修复", signals: [] });
  assert.equal(r.key, "bottom_hold");
  assert.ok(r.maxMainPosition <= 0.2, "筑底主力≤20%");
});

test("冰点特别提示：action 里点明不抄底", () => {
  const icy = routeStrategy({ regime: "空仓", phase: "冰点", signals: [] });
  const neutral = routeStrategy({ regime: "空仓", phase: "升温", signals: [] });
  assert.ok(icy.action.includes("冰点"));
  assert.ok(!neutral.action.includes("冰点"));
});

test("高潮特别提示：action 里点明不追高", () => {
  const r = routeStrategy({ regime: "空仓", phase: "高潮", signals: [] });
  assert.ok(r.action.includes("高潮") || r.action.includes("不追"));
});

test("多个信号取 t 最强的展示", () => {
  const r = routeStrategy({
    regime: "空仓",
    signals: [
      { name: "弱", t: 2.1, meanPct: 0.5, n: 100 },
      { name: "强", t: 8.0, meanPct: 2.0, n: 400 },
    ],
  });
  assert.ok(r.title.includes("强"), "展示 t 最强的信号");
});

test("regime 为 null：保守按熊市空仓处理", () => {
  const r = routeStrategy({ regime: null, signals: [] });
  assert.equal(r.key, "wait_empty");
});

test("describeEnvironment 包含状态与信号数", () => {
  const s = describeEnvironment({ regime: "进攻", phase: "升温", signals: [{ name: "x", t: 3, meanPct: 1, n: 100 }] });
  assert.match(s, /牛市区/);
  assert.match(s, /升温/);
  assert.match(s, /1个过判决信号/);
});

// ── 资金性质分流：同一熊市，长期资金定投 vs 短线资金空仓 ────

test("熊市 + 长期资金 → 定投宽基，主力仓位>0", () => {
  const r = routeStrategy({ regime: "空仓", signals: [], horizon: "long" });
  assert.equal(r.key, "dca_bear");
  assert.ok(r.maxMainPosition > 0, "长期资金熊市该定投，不是空仓");
  assert.ok(r.dont.some((x) => x.includes("快速翻倍")), "明说不是快钱");
});

test("熊市 + 短线资金(默认) → 空仓等待，主力仓位0", () => {
  const r = routeStrategy({ regime: "空仓", signals: [] });
  assert.equal(r.key, "wait_empty");
  assert.equal(r.maxMainPosition, 0);
  assert.ok(r.action.includes("短线资金"));
});

test("熊市 + 有t≥2信号 → 无论资金性质都进攻（信号优先）", () => {
  const sig = [{ name: "真信号", t: 3, meanPct: 1, n: 200 }];
  for (const horizon of ["long", "short"] as const) {
    const r = routeStrategy({ regime: "空仓", signals: sig, horizon });
    assert.equal(r.key, "attack_signal", `${horizon}资金有信号都该进攻`);
  }
});
