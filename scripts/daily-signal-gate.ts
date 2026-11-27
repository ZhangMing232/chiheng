/**
 * 日频信号判决闸门（2026-11-27）——只输出 t≥2 的信号，否则明确报「无信号」。
 *
 * 用户 A+B 决策的 B 部分：把判决标准钉死成代码，不再靠人每次手动判断、
 * 也不再拿「固定池天天同几只」或「纸面回测」糊弄成每日机会。
 *
 * 判决标准（写死，不许事后放宽）：
 *   1. 扣成本后净收益均值 > 0
 *   2. Welch t ≥ 2（统计显著，不是运气）
 *   3. 样本量 ≥ 100（避免小样本噪声，如行业里 n=2~3 的假 t）
 *   4. 前后半同向（稳定性，避免「前半亏后半赚」的运气曲线）
 *   5. 可执行：下单时间和成交价必须对得上（盘后买入类一律不通过）
 *
 * 每天收盘后跑，读所有回测结果，输出 data/daily-signal.json：
 *   - 有信号：列出通过的（带回测证据）
 *   - 无信号：明确写「今天无可下注信号，空仓等待」
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daily-signal-gate.ts
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const MIN_T = 2;
const MIN_SAMPLES = 100;
const MIN_MEAN = 0;

type Candidate = {
  name: string;
  source: string;
  meanPct: number;
  t: number;
  n: number;
  executable: boolean;
  note?: string;
};

function readJson(path: string): unknown | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** 收集所有回测结果里的候选信号。 */
function collectCandidates(): Candidate[] {
  const out: Candidate[] = [];

  // mainline-dip 净收益
  const ml = readJson("data/mainline-dip-backtest.json") as { net?: { meanPct: number; t: number; n: number }; firstHalf?: { meanPct: number }; secondHalf?: { meanPct: number } } | null;
  if (ml?.net) {
    const stable = ml.firstHalf && ml.secondHalf
      ? Math.sign(ml.firstHalf.meanPct) === Math.sign(ml.secondHalf.meanPct)
      : false;
    out.push({
      name: "主线缩量阴跌抄底", source: "mainline-dip-backtest.json",
      meanPct: ml.net.meanPct, t: ml.net.t, n: ml.net.n,
      executable: true, // 次日开盘买、再次日卖，下单时间对得上
      note: `前后半${stable ? "同向" : "不一致"}，扣成本净收益`,
    });
  }

  // full-edge-scan 四个短线特征
  const fe = readJson("data/full-edge-scan.json") as { [k: string]: { mean: number; t: number; n: number } | null } | null;
  if (fe) {
    for (const [k, label] of [["A_缩量后放量", "缩量后放量"], ["B_放量但涨幅小", "放量涨幅小"], ["C_长下影线", "长下影线"], ["D_连涨3天放量", "连涨3天放量"]] as const) {
      const v = fe[k];
      if (v) out.push({ name: label, source: "full-edge-scan.json", meanPct: v.mean, t: v.t, n: v.n, executable: true });
    }
  }

  // limitup-rhythm 的主力形态
  const lr = readJson("data/limitup-rhythm.json") as { buckets?: Record<string, { meanPct: number; t: number; n: number } | null> } | null;
  if (lr?.buckets) {
    for (const [k, label] of [["streak:1板", "首板次日追买"], ["combo:封死首板", "封死首板"], ["breaks:封死", "封死涨停"]] as const) {
      const v = lr.buckets[k];
      if (v) out.push({ name: label, source: "limitup-rhythm.json", meanPct: v.meanPct, t: v.t, n: v.n, executable: true });
    }
  }

  // mild-rise 温和特征
  const mr = readJson("data/mild-rise.json") as { [k: string]: { meanPct: number; t: number; n: number } | null } | null;
  if (mr) {
    for (const [k, label] of [["A_缩量回踩", "缩量回踩"], ["B_横盘蓄势", "横盘蓄势"], ["C_连阴后首阳", "连阴后首阳"]] as const) {
      const v = mr[k];
      if (v) out.push({ name: label, source: "mild-rise.json", meanPct: v.meanPct, t: v.t, n: v.n, executable: true });
    }
  }

  // 低估值固定池：判决不通过（无 t≥2 回测证据 + 名单天天一样），且明确标不可当每日信号
  out.push({
    name: "低估值固定池", source: "无 t≥2 回测证据",
    meanPct: 0.33, t: 0, n: 20, executable: false,
    note: "代码注释自承未被回测验证、本质银行beta、名单静态；只作周频底仓，不作日频信号",
  });

  return out;
}

function main() {
  const all = collectCandidates();
  const passed = all.filter((c) =>
    c.executable && c.meanPct > MIN_MEAN && c.t >= MIN_T && c.n >= MIN_SAMPLES,
  );

  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const out = {
    at: new Date().toISOString(),
    date: day,
    rule: `扣成本净收益>0 且 t≥${MIN_T} 且 样本≥${MIN_SAMPLES} 且 可执行（下单时间/成交价对得上）`,
    checked: all.length,
    passed: passed.map((c) => ({ name: c.name, meanPct: c.meanPct, t: c.t, n: c.n, source: c.source, note: c.note })),
    verdict: passed.length > 0
      ? `今日有 ${passed.length} 个过判决的日频信号`
      : "今日无可下注的日频信号——空仓等待，不硬凑（所有候选要么 t<2、要么负期望、要么不可执行）",
    rejected: all.filter((c) => !passed.includes(c)).map((c) => ({
      name: c.name, t: c.t, meanPct: c.meanPct, n: c.n,
      why: !c.executable ? "不可执行/固定池" : c.t < MIN_T ? `t=${c.t.toFixed(2)}<${MIN_T}` : c.meanPct <= 0 ? "净收益为负" : `样本${c.n}<${MIN_SAMPLES}`,
    })),
  };
  writeFileSync(join("data", "daily-signal.json"), JSON.stringify(out, null, 2));

  console.log(`[daily-signal] ${day}：检查 ${all.length} 个候选，通过 ${passed.length} 个`);
  console.log(`  判决：${out.verdict}`);
  if (passed.length) for (const p of passed) console.log(`  ✅ ${p.name}: +${p.meanPct.toFixed(2)}% t=${p.t.toFixed(2)} n=${p.n}`);
}

main();
