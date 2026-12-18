/**
 * 基因组判决回写的测试。
 *
 * 钉住两件事：
 * 1. **判决门槛就是白皮书 §4**：聚类 |t| ≥ 2 **且**前后同向，两道都过才算站住。
 * 2. **样本不够 / 没跑成 ≠ 死了**。这两者只是「还没结论」，状态留在 testing。
 *    （把「还没结论」当「死了」处理，等于把还没验的策略提前埋掉。）
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GENOME_MIN_TRADES,
  GENOME_MIN_EXIT_DAYS,
  GENOME_T_GATE,
  applyGenomeVerdict,
  clusterTOf,
  halvesSameSignOf,
  judgeGenomeVerdict,
  verdictFromTrades,
  type VerdictTrade,
} from "@/lib/market/genome-verdict";
import type { GenomeCandidate } from "@/lib/market/strategy-genome";

function cand(over: Partial<GenomeCandidate> = {}): GenomeCandidate {
  return {
    id: "g1",
    name: "候选一",
    select: ["pe <= 18"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    source: "ai",
    status: "proposed",
    since: "2026-11-05",
    ...over,
  } as GenomeCandidate;
}

/** 造 n 笔同向超额、分布在 n 个平仓日上的逐笔。超额带一点自然波动——真实样本不会完全相同。 */
function trades(n: number, excessPp: number): VerdictTrade[] {
  return Array.from({ length: n }, (_, i) => ({
    ret: (excessPp + Math.sin(i * 1.7) * 0.4) / 100,
    bench: 0,
    exitDate: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
}

// ── 判决规则 ────────────────────────────────────────────────────

test("没跑成 → 只说还没结论，不判死", () => {
  const r = judgeGenomeVerdict({ ran: false, trades: 0, excessPp: null, clusteredT: null, halvesSameSign: null });
  assert.equal(r.status, "testing");
  assert.deepEqual(r.failedGates, []);
});

test("笔数不够 → 只说还没结论，不判死（不许把没验当死了）", () => {
  const r = judgeGenomeVerdict({
    ran: true,
    trades: GENOME_MIN_TRADES - 1,
    excessPp: 5,
    clusteredT: 9,
    halvesSameSign: true,
  });
  assert.equal(r.status, "testing");
  assert.match(r.reason, /样本不足/);
});

test("信噪比没到 |t|≥2 → 判死，败在「信噪比」", () => {
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 0.72, halvesSameSign: true });
  assert.equal(r.status, "rejected");
  assert.deepEqual(r.failedGates, ["信噪比"]);
  assert.match(r.reason, /信噪比=0\.72/);
});

test("信噪比够了但前后半段翻脸 → 判死，败在「前后同向」", () => {
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 2.5, halvesSameSign: false });
  assert.equal(r.status, "rejected");
  assert.deepEqual(r.failedGates, ["前后同向"]);
});

test("🔴 三关全过才站住：|t|≥2 + 前后同向 + 超额为正", () => {
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 2.8, halvesSameSign: true });
  assert.equal(r.status, "promoted");
  assert.deepEqual(r.failedGates, []);
  assert.match(r.reason, /过线/);
  assert.match(r.reason, /为正/, "理由必须写明超额为正");
});

test("🔴 稳定跑输（超额为负但 |t| 过线）判死，不许标站住（2026-11-13 修）", () => {
  // 实测抓到的真事故：fused_vol_confirmed_momentum，clusteredT=-2.85、
  // excessPp=-1.24、halvesSameSign=true，原实现判成 promoted。
  // |t| 只证明「稳」，不证明「赢」；稳定亏损要被判死并写明「反向信号」。
  const r = judgeGenomeVerdict({ ran: true, trades: 2352, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: -1.24, clusteredT: -2.85, halvesSameSign: true });
  assert.equal(r.status, "rejected", "超额为负不能判 promoted");
  assert.deepEqual(r.failedGates, ["超额为正"]);
  assert.match(r.reason, /稳定跑输|反向信号/, "理由要说清是稳定跑输，不是没测出来");
});

test("超额为 0 不算赢：等于打平，不站住", () => {
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0, clusteredT: 2.5, halvesSameSign: true });
  assert.equal(r.status, "rejected");
  assert.deepEqual(r.failedGates, ["超额为正"]);
});

test("超额算不出来 → 不判赢，退回 testing（不知道赢没赢就不许站住）", () => {
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: null, clusteredT: 2.5, halvesSameSign: true });
  assert.equal(r.status, "testing");
  assert.match(r.reason, /超额算不出来/);
});

test("🔴 前后同向算不出来(null) 不算过关——两道关缺一道就是还没结论", () => {
  // 2026-11-08 全量体检：原先 null 直接落到 promoted，理由还写「过线且前后同向」。
  // 判决不许说没验证过的话。
  const r = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 3.2, halvesSameSign: null });
  assert.equal(r.status, "testing", "算不出前后同向不能判 promoted");
  assert.ok(!/同向/.test(r.reason) || /算不出来/.test(r.reason), "理由不许声称已同向");
});

test("负的信噪比按绝对值过线，但仍要超额为正才站住", () => {
  // 负 t + 负超额 = 稳定跑输 → 判死（原测试断言 promoted，是旧 bug 行为）
  const lose = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: -0.6, clusteredT: -2.5, halvesSameSign: true });
  assert.equal(lose.status, "rejected", "负 t + 负超额 = 稳定跑输");
  // 负 t 但超额为正：罕见（可能是聚类口径残差），按「超额为正」这一关放行，
  // 由 |t| 与前后同向把关——这里只钉住「符号关不误伤正超额」。
  const odd = judgeGenomeVerdict({ ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.6, clusteredT: -2.5, halvesSameSign: true });
  assert.equal(odd.status, "promoted");
});

test("回测至少覆盖二十个有效平仓日；三十笔集中成交仍继续 testing", () => {
  const base = { ran: true, trades: GENOME_MIN_TRADES, excessPp: 0.8, clusteredT: 2.4, halvesSameSign: true };
  const missing = judgeGenomeVerdict(base);
  assert.equal(missing.status, "testing");
  assert.match(missing.reason, /平仓日不足（0 天/);
  const waiting = judgeGenomeVerdict({ ...base, exitDays: GENOME_MIN_EXIT_DAYS - 1 });
  assert.equal(waiting.status, "testing");
  assert.match(waiting.reason, /19 天 < 20 天/);
  assert.equal(judgeGenomeVerdict({ ...base, exitDays: GENOME_MIN_EXIT_DAYS }).status, "promoted");
});

test("verdictFromTrades：未知平仓日不计日期覆盖，集中成交不得虚增覆盖天数", () => {
  const rows = Array.from({ length: GENOME_MIN_TRADES }, (_, i) => ({
    ret: 0.02 + Math.sin(i) * 0.005,
    bench: 0,
    exitDate: i < 20 ? "2026-01-05" : undefined,
  }));
  const input = verdictFromTrades(rows);
  assert.equal(input.trades, GENOME_MIN_TRADES);
  assert.equal(input.exitDays, 1);
  assert.equal(judgeGenomeVerdict(input).status, "testing");
});

// ── 回写 ────────────────────────────────────────────────────────

test("applyGenomeVerdict：写回状态 + 记下判决数字，别动别的候选", () => {
  const list = [cand({ id: "g1" }), cand({ id: "g2", name: "候选二" })];
  const out = applyGenomeVerdict(list, "g1", { ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 0.72, halvesSameSign: true }, "2026-11-05T10:00:00Z");
  assert.equal(out[0].status, "rejected");
  assert.deepEqual(out[0].failedGates, ["信噪比"]);
  assert.equal(out[0].verdict?.clusteredT, 0.72);
  assert.equal(out[0].verdict?.trades, 350);
  assert.match(out[0].note ?? "", /判决 2026-11-05/);
  assert.equal(out[1].status, "proposed", "没被判决的候选不许被动");
  assert.equal(out[1].verdict, undefined);
});

test("applyGenomeVerdict：找不到这个 id 就原样返回（不静默吞掉）", () => {
  const list = [cand({ id: "g1" })];
  const out = applyGenomeVerdict(list, "nope", { ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0, clusteredT: 3, halvesSameSign: true });
  assert.equal(out.length, list.length);
  assert.equal(out[0].status, "proposed");
});

// ── 信噪比算法 ─────────────────────────────────────────────────

test("clusterTOf：样本太少（不足 2 笔）给 null，不给一个假数字", () => {
  assert.equal(clusterTOf([]), null);
  assert.equal(clusterTOf([{ ret: 0.01, bench: 0, exitDate: "2026-01-05" }]), null);
});

test("clusterTOf：退化样本必须报 null，不许报一个离谱的大数（11-05 修的坑）", () => {
  // 所有笔超额完全相同 → 浮点残差让方差 ≈1e-37 而不是 0，直接代公式会算出 t≈1e16
  // 的「巨额通过」假象。cluster-t.py 在同样样本上报 nan，JS 这边也必须报 null。
  const sameDay: VerdictTrade[] = Array.from({ length: 12 }, () => ({ ret: 0.01, bench: 0, exitDate: "2026-01-05" }));
  const same = clusterTOf(sameDay);
  assert.equal(same?.clusterT, null, "同一天平仓 = 只有 1 个簇，簇稳健方差估不出来");

  const spread: VerdictTrade[] = Array.from({ length: 12 }, (_, i) => ({
    ret: 0.01,
    bench: 0,
    exitDate: `2026-01-${String(i + 1).padStart(2, "0")}`,
  }));
  const sp = clusterTOf(spread);
  assert.equal(sp?.clusterT, null, "超额全相同 = 无方差，t 算不出来，不许给 1e16");
});

test("clusterTOf：口径和 cluster-t.py 一致（含 G/(G-1) 小样本修正）", () => {
  // 人工算一遍：n=4 笔分 4 天，每笔超额 1pp，簇内偏差全 0 → meat=0 → t 算不出来。
  // 这里给一个有簇内差异的样本，手算核对分子分母。
  const ts: VerdictTrade[] = [
    { ret: 0.02, bench: 0, exitDate: "2026-01-01" },
    { ret: 0.02, bench: 0, exitDate: "2026-01-01" },
    { ret: -0.02, bench: 0, exitDate: "2026-01-02" },
    { ret: -0.02, bench: 0, exitDate: "2026-01-02" },
  ];
  const s = clusterTOf(ts);
  assert.ok(s != null && s.clusterT != null);
  // mean=0；每一天的簇和 = ±0.04；meat = 0.04²×2 = 0.0032
  // g=2, n=4 → v = (2/1)×0.0032/16 = 0.0004 → t = 0/√0.0004 = 0
  assert.equal(s.clusterT, 0, "超额均值恰好为 0 → t 应该是 0");
  assert.equal(s.n, 4);
  assert.equal(s.days, 2);
});

test("clusterTOf：真实的、有方差的样本给出正常量级的 t（不是 0 也不是 1e16）", () => {
  const ts: VerdictTrade[] = Array.from({ length: 40 }, (_, i) => ({
    ret: 0.01 + (i % 7) * 0.002 - 0.005,
    bench: 0,
    exitDate: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
  const s = clusterTOf(ts);
  assert.ok(s != null && s.clusterT != null);
  assert.ok(Number.isFinite(s.clusterT));
  assert.ok(Math.abs(s.clusterT) < 100, `t 不该离谱（实得 ${s.clusterT}）`);
});

test("halvesSameSignOf：前后半段反向 → false；同向 → true", () => {
  const up = trades(20, 1);
  assert.equal(halvesSameSignOf(up), true);
  const mixed: VerdictTrade[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ ret: 0.01, bench: 0, exitDate: `2026-01-${String(i + 1).padStart(2, "0")}` })),
    ...Array.from({ length: 10 }, (_, i) => ({ ret: -0.01, bench: 0, exitDate: `2026-02-${String(i + 1).padStart(2, "0")}` })),
  ];
  assert.equal(halvesSameSignOf(mixed), false);
});

test("halvesSameSignOf：同日大量成交整体留在同一半，以平仓日均值比较", () => {
  const ts: VerdictTrade[] = [
    ...Array.from({ length: 4 }, (_, i) => ({ ret: 0.01, bench: 0, exitDate: `2026-01-0${i + 1}` })),
    // 这 100 笔是同一个平仓日的簇，不能被逐笔切半后同时支撑前后两段。
    ...Array.from({ length: 100 }, () => ({ ret: 0.02, bench: 0, exitDate: "2026-01-05" })),
    ...Array.from({ length: 4 }, (_, i) => ({ ret: -0.04, bench: 0, exitDate: `2026-01-${String(i + 6).padStart(2, "0")}` })),
  ];
  assert.equal(halvesSameSignOf(ts), false);
});

test("halvesSameSignOf：缺失平仓日的成交合并为一个未知簇，样本门槛按平仓日数计算", () => {
  const ts: VerdictTrade[] = [
    ...Array.from({ length: 20 }, () => ({ ret: 0.01, bench: 0 })),
    ...Array.from({ length: 6 }, (_, i) => ({ ret: 0.01, bench: 0, exitDate: `2026-01-${String(i + 1).padStart(2, "0")}` })),
  ];
  assert.equal(halvesSameSignOf(ts), null, "20 笔未知日期属于一个簇，总平仓日仅 7 日");
});

test("halvesSameSignOf：未知日期不占用前后半段的等权平仓日", () => {
  const ts = [
    ...Array.from({ length: 8 }, (_, i) => ({ ret: 0.01, bench: 0, exitDate: `2026-01-${String(i + 1).padStart(2, "0")}` })),
    ...Array.from({ length: 20 }, () => ({ ret: -0.5, bench: 0 })),
  ];
  assert.equal(halvesSameSignOf(ts), true);
});

test("verdictFromTrades：从逐笔明细造出判决输入", () => {
  const v = verdictFromTrades(trades(40, 1));
  assert.equal(v.ran, true);
  assert.equal(v.trades, 40);
  assert.ok(v.clusteredT != null);
  assert.ok((v.excessPp ?? 0) > 0);
  assert.equal(v.halvesSameSign, true);
});

test("GENOME_T_GATE 就是白皮书 §4 的 |t|≥2（别偷偷改松）", () => {
  assert.equal(GENOME_T_GATE, 2);
});

test("判决段幂等：跑第二次判决不重复堆 note（每日刷新会天天写一次）", () => {
  const list = [cand({ id: "g1", note: "AI 提议：原始理由" })];
  const input = { ran: true, trades: 350, exitDays: GENOME_MIN_EXIT_DAYS, excessPp: 0.58, clusteredT: 0.72, halvesSameSign: true };
  const once = applyGenomeVerdict(list, "g1", input, "2026-11-05T10:00:00Z");
  const twice = applyGenomeVerdict(once, "g1", input, "2026-11-06T10:00:00Z");
  const count = (twice[0].note ?? "").split("｜判决 ").length - 1;
  assert.equal(count, 1, "判决段只能有一段，不能每天追加一段");
  assert.match(twice[0].note ?? "", /^AI 提议：原始理由｜判决 2026-11-06/);
});


test("2026-12-15：verdict 记录胜率/平均收益/跑赢基准率（只记录，不改判决门槛）", async () => {
  const { verdictFromTrades } = await import("./genome-verdict.ts");
  const rows = [
    { ret: 0.05, bench: 0.01, exitDate: "2026-01-05" },
    { ret: -0.02, bench: 0.01, exitDate: "2026-01-06" },
    { ret: 0.03, bench: 0.01, exitDate: "2026-01-07" },
    { ret: 0.04, bench: 0.01, exitDate: "2026-01-08" },
  ];
  const v = verdictFromTrades(rows);
  assert.equal(v.trades, 4);
  assert.ok(Math.abs((v.winRate as number) - 0.75) < 1e-9, "3 正 1 负 = 75%");
  assert.ok(Math.abs((v.avgRetPct as number) - ((0.05 - 0.02 + 0.03 + 0.04) / 4) * 100) < 1e-9, "平均收益%");
  assert.ok(Math.abs((v.beatRate as number) - 0.75) < 1e-9, "3 笔 ret>bench");
});
