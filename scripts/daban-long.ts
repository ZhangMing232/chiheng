/**
 * 打板吃溢价长历史重测（2026-12-14 预登记，DECISIONS 当日条目）。
 *
 * 对照 daban.ts 的 26 天 t=11.5：同日笔相关导致 naive t 虚高、扣费只 0.15%、
 * 且没过前后半段。这里用 kline 全史重建：涨停日（非一字）收盘买 → 次日开盘卖，
 * 扣 0.302%（fill-model 同源），判决用**日级聚类 t**（每日均值=1 个观测，吸收
 * 同日相关性）+ 前后半同向 + 按月稳定性。成交偏差（封死板排不进）无法回测，注记。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daban-long.ts
 */
import { readFile } from "node:fs/promises";
import { readdirSync } from "node:fs";

const KLINE = "data/backtest/kline";
const FEE = 0.00302; // fill-model 统一口径（含滑点）

type Row = { date: string; o: number; c: number };

function tStat(xs: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const m = xs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1));
  return sd > 0 ? m / (sd / Math.sqrt(n)) : null;
}

async function main() {
  const files = readdirSync(KLINE).filter((f) => f.endsWith(".json"));
  const byDay = new Map<string, number[]>();
  let total = 0, yizi = 0, noNext = 0;
  for (const f of files) {
    const id = f.slice(0, -5);
    let rows: Row[];
    try {
      rows = JSON.parse(await readFile(`${KLINE}/${f}`, "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(rows) || rows.length < 3) continue;
    const lim = id.startsWith("sh688") || id.startsWith("sz300") ? 20 : id.startsWith("bj") ? 30 : 10;
    for (let i = 1; i < rows.length - 1; i++) {
      const prev = rows[i - 1]!.c;
      const cur = rows[i]!;
      if (!(prev > 0)) continue;
      if (cur.c / prev - 1 < (lim - 0.15) / 100) continue; // 涨停日
      total++;
      if (cur.o >= prev * (1 + (lim - 0.15) / 100) * 0.998) {
        yizi++; // 开盘即封=排板买不进
        continue;
      }
      const nextO = rows[i + 1]!.o;
      if (!(nextO > 0)) {
        noNext++;
        continue;
      }
      const ret = (nextO / cur.c - 1) - FEE;
      const arr = byDay.get(cur.date) ?? [];
      arr.push(ret);
      byDay.set(cur.date, arr);
    }
  }

  const days = [...byDay.keys()].sort();
  const dayMean = days.map((d) => {
    const a = byDay.get(d)!;
    return a.reduce((s, x) => s + x, 0) / a.length;
  });
  const naive: number[] = [];
  for (const a of byDay.values()) naive.push(...a);

  const fmtPct = (x: number) => `${(x * 100).toFixed(2)}%`;
  const fmtT = (x: number | null) => (x == null ? "—" : x.toFixed(2));
  const n = naive.length;
  const naiveMean = naive.reduce((s, x) => s + x, 0) / n;
  const naiveWin = naive.filter((x) => x > 0).length / n;

  console.log(`窗口 ${days[0]} ~ ${days[days.length - 1]}（${days.length} 个交易日）`);
  console.log(`涨停日样本 ${total}（剔一字 ${yizi}、无次日 ${noNext}）→ 可测 ${n} 笔`);
  console.log("");
  console.log(`【naive（对照原声称 t=11.5）】均值 ${fmtPct(naiveMean)} · 胜率 ${(naiveWin * 100).toFixed(1)}% · t=${fmtT(tStat(naive))}`);
  console.log(`【日级聚类（判决口径）】${days.length} 个交易日 · 日均值序列 t=${fmtT(tStat(dayMean))} · 日均值 ${fmtPct(dayMean.reduce((s, x) => s + x, 0) / dayMean.length)}`);

  const half = Math.floor(days.length / 2);
  const h1 = tStat(dayMean.slice(0, half));
  const h2 = tStat(dayMean.slice(half));
  const m1 = dayMean.slice(0, half).reduce((s, x) => s + x, 0) / half;
  const m2 = dayMean.slice(half).reduce((s, x) => s + x, 0) / (dayMean.length - half);
  console.log(`前半（${days.slice(0, half).length} 日）均值 ${fmtPct(m1)} t=${fmtT(h1)} · 后半（${days.slice(half).length} 日）均值 ${fmtPct(m2)} t=${fmtT(h2)} · 同向=${(m1 > 0) === (m2 > 0) ? "✓" : "✗"}`);

  const months = new Map<string, number[]>();
  for (let i = 0; i < days.length; i++) {
    const k = days[i]!.slice(0, 7);
    (months.get(k) ?? months.set(k, []).get(k)!).push(dayMean[i]!);
  }
  console.log("【按月稳定性】");
  for (const [k, v] of [...months].sort()) {
    const mm = v.reduce((s, x) => s + x, 0) / v.length;
    console.log(`  ${k}：${v.length} 日 · 日均 ${fmtPct(mm)} · t=${fmtT(tStat(v))}`);
  }
  console.log("");
  const clusterT = tStat(dayMean);
  if (clusterT != null && clusterT >= 2 && (m1 > 0) === (m2 > 0) && m1 > 0) {
    console.log("判决：日级聚类 t≥2 且前后同向为正 → 打板溢价在长历史站住（成交偏差另注记）");
  } else {
    console.log(`判决：日级 t=${fmtT(clusterT)} / 前后同向=${(m1 > 0) === (m2 > 0) ? "✓" : "✗"} → 26 天的 t=11.5 属窗口红利，daban-scan 降级观察`);
  }
}

main();
