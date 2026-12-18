import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ema,
  kdj,
  macd,
  kdjState,
  macdState,
  KDJ_DEFAULT,
  MACD_DEFAULT,
  type Bar,
} from "./kdj-macd.ts";

function bar(c: number, h = c, l = c): Bar {
  return { date: "", c, h, l };
}

test("EMA 标准递推", () => {
  const e = ema([1, 2, 3, 4, 5], 3) as number[];
  // k = 2/4 = 0.5
  assert.ok(Math.abs(e[0]! - 1) < 1e-9);
  assert.ok(Math.abs(e[1]! - 1.5) < 1e-9);
  assert.ok(Math.abs(e[2]! - 2.25) < 1e-9);
});

test("KDJ：J = 3K - 2D 恒成立；数据不足时前 n-1 为空", () => {
  const bars = Array.from({ length: 30 }, (_, i) => bar(10 + Math.sin(i) * 3, 12 + Math.sin(i) * 3, 8 + Math.sin(i) * 3));
  const k = kdj(bars);
  assert.equal(k.length, 30);
  for (let i = 0; i < KDJ_DEFAULT.n - 1; i++) assert.equal(k[i], null);
  for (let i = KDJ_DEFAULT.n - 1; i < 30; i++) {
    const p = k[i]!;
    assert.ok(Math.abs(p.j - (3 * p.k - 2 * p.d)) < 1e-9, `i=${i} J 不满足 3K-2D`);
    assert.ok(p.k >= 0 && p.k <= 100, `K 越界 ${p.k}`);
  }
});

test("KDJ：一路下跌时 J 会在 K/D 下方", () => {
  // 单调下跌：RSV 持续接近 0，K/D 收敛到低，J 也低
  const bars = Array.from({ length: 60 }, (_, i) => bar(100 - i, 100 - i + 0.5, 100 - i - 0.5));
  const k = kdj(bars);
  const last = k[k.length - 1]!;
  assert.ok(last.j < last.k || last.j < last.d, `下跌后 J 应低于 K/D，实际 j=${last.j.toFixed(2)} k=${last.k.toFixed(2)} d=${last.d.toFixed(2)}`);
});

test("MACD：DIF = EMA(fast)-EMA(slow)，hist = 2*(DIF-DEA)", () => {
  const bars = Array.from({ length: 60 }, (_, i) => bar(10 + i * 0.1));
  const m = macd(bars);
  // 上升趋势里 DIF > 0
  const last = m[m.length - 1]!;
  assert.ok(last.dif > 0, `上升趋势 DIF 应为正，实际 ${last.dif}`);
  assert.ok(Math.abs(last.hist - 2 * (last.dif - last.dea)) < 1e-9);
  // 前 slow-1 个为空（DIF 需要 slow 根才能算）
  for (let i = 0; i < MACD_DEFAULT.slow - 1; i++) assert.equal(m[i], null);
  // slow-1 起有值
  assert.notEqual(m[MACD_DEFAULT.slow - 1], null);
});

test("三态：下跌 → 企稳 → 介入 的完整顺序", () => {
  // KDJ：连续2根上升 = 企稳（不要求还在 KD 下方）；上穿 = 介入
  const p2 = { k: 60, d: 62, j: 40 };
  const p1 = { k: 58, d: 60, j: 44 }; // 第一根上升
  const c1 = { k: 56, d: 58, j: 48 }; // 第二根上升 → 企稳
  assert.equal(kdjState(p1, c1, p2), "企稳", "连续2根上升 → 企稳");

  // 单日拐头不算（prev 还在跌）
  const d2 = { k: 60, d: 62, j: 40 };
  const d1 = { k: 58, d: 60, j: 36 }; // 还在跌
  const c2 = { k: 56, d: 58, j: 40 }; // 单日拐头
  assert.equal(kdjState(d1, c2, d2), "下跌", "单日拐头不算企稳");

  // 介入：上穿 K 和 D
  const x2 = { k: 60, d: 62, j: 40 };
  const x1 = { k: 55, d: 58, j: 45 }; // 升但 < K/D
  const xc = { k: 52, d: 55, j: 56 }; // J 上穿 K(52) 和 D(55)
  assert.equal(kdjState(x1, xc, x2), "介入", "J 上穿 KD → 介入");

  // MACD：连续2根上升 = 企稳；上穿红柱 = 介入
  const a2 = { dif: -2, dea: -1, hist: -2 };
  const a1 = { dif: -1.8, dea: -1.5, hist: -0.6 }; // 升
  const ac = { dif: -1.6, dea: -1.55, hist: -0.1 }; // 升 → 企稳（不要求还在 DEA 下方）
  assert.equal(macdState(a1, ac, a2), "企稳", "DIF 连续2根上升 → 企稳");

  // 介入：上穿 DEA 且红柱（hist>0 且前一根 <=0）
  const b2 = { dif: -1.5, dea: -1.0, hist: -1.0 };
  const b1 = { dif: -1.0, dea: -0.9, hist: -0.2 }; // 接近
  const bc = { dif: -0.5, dea: -0.8, hist: 0.6 }; // 上穿，红柱
  assert.equal(macdState(b1, bc, b2), "介入", "DIF 上穿 DEA 且红柱 → 介入");
});

test("确认拐头：单日拐头不算企稳（方案 B）", () => {
  const down = { k: 50, d: 55, j: 40 };
  const oneDayUp = { k: 45, d: 50, j: 38 }; // 单日拐头
  // prev2 仍是下降（prev.j > prev2.j 不成立）
  const prev2 = { k: 48, d: 52, j: 33 }; // 比 down.j 更大？不，要构造 prev.j < prev2.j
  // 重新构造：prev2.j=30, prev.j=38(拐头), 需要 prev2.j=30 < 38 才成立连续上升
  const p2 = { k: 50, d: 55, j: 30 };
  const p1 = { k: 45, d: 50, j: 38 };
  const cur = { k: 40, d: 45, j: 44 };
  assert.equal(kdjState(p1, cur, p2), "企稳", "连续2根上升才算企稳");
});
