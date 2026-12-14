/**
 * 这个文件是干什么的：
 * 每日赚钱研究名单（2026-11-17 用户要求「记得推荐让我赚钱的股票」）。
 * 按「当前环境 × 账本真实战绩」排序各策略形状，列每个形状今天的前 3 候选
 * （挂单/止损/目标齐全），落盘 data/daily-candidates.json + 随 resume-progress 推送。
 *
 * 2026-12-11 改：**战绩按策略 id 算，变体是独立策略**。
 * 原来按 style 聚合，value-stop10 / value-stop8 / 原版 value 全混成一个「低估值」，
 * /today 显示的「低估值 -0.36%」其实是三者混算——而它们战绩完全不同
 * （原版 -58.9%，止损放宽 +29.4%）。现在一个策略 id 一行。
 *
 * 边界（AI-BOUNDARY §0）：这是**数据研究**不是投资建议——只展示各策略的
 * 历史战绩和今天的候选，不出现「建议买入」。买不买由用户决定。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daily-candidates.ts
 */
import { enrichQuotesWithDespair } from "@/lib/market/despair-factors";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strategyIdOf, strategyNameOf, type VariantDef } from "../src/lib/market/hub.ts";
import { netReturn } from "../src/lib/market/journal-book.ts";

const OWNER_ID = "dev-user";

type Perf = { n: number; win: number; avg: number };

async function main() {
  const book = JSON.parse(await readFile(join(process.cwd(), "data", "books", `${OWNER_ID}.json`), "utf8"));

  // 变体定义：给每个策略 id 一个可读名字 + 参数。
  let variants: VariantDef[] = [];
  try {
    variants = (JSON.parse(await readFile(join(process.cwd(), "data", "challengers.json"), "utf8")) as { list?: VariantDef[] }).list ?? [];
  } catch { /* 读不到就退化成「母策略名·变体id」 */ }

  // 各策略真实战绩（账本全量）——**按策略 id 算，变体独立成行**。
  const acc: Record<string, { n: number; w: number; s: number; name: string }> = {};
  for (const d of book.days) {
    for (const t of d.trades) {
      if (t.exit == null || !(t.entry > 0)) continue;
      const id = strategyIdOf(t);
      // 收益走 netReturn（扣佣金印花税），与账本总览 rowReturn 同口径。
      const ret = ((netReturn(t.entry, t.exit) ?? 0) * 100);
      acc[id] ??= { n: 0, w: 0, s: 0, name: strategyNameOf(t, variants) };
      acc[id].n += 1;
      acc[id].w += ret > 0 ? 1 : 0;
      acc[id].s += ret;
    }
  }
  const perf: Record<string, Perf> = {};
  const names: Record<string, string> = {};
  for (const [id, { n, w, s, name }] of Object.entries(acc)) {
    perf[id] = { n, win: Math.round((w / n) * 100), avg: Math.round((s / n) * 100) / 100 };
    names[id] = name;
  }

  // 今天的候选：rebound / trend 用 watchList，value/低估值 用 reviewed.json 的 ok 票。
  // 「(解冻中)」「(审核通过)」是**状态后缀**，不是策略名——名字走 strategyNameOf。
  const { watchList } = await import("../src/lib/market/strategies.ts");
  const { loadUniverse } = await import("../src/lib/market/quotes.functions.ts");
  const { DEFAULT_RULES } = await import("../src/lib/market/rules.ts");
  const uni = await loadUniverse();
  const picks: Record<string, unknown> = {};
  for (const [shape, style] of [["中期反转(解冻中)", "rebound"], ["趋势回踩(解冻中)", "trend"]] as const) {
    await enrichQuotesWithDespair(uni.quotes as never);
    const list = watchList(uni.quotes, style, DEFAULT_RULES, () => true, undefined, undefined);
    // 候选出自母策略的 watchList，对应战绩是母策略原版那一行（无 variant）。
    const id = strategyIdOf({ style, variant: null });
    picks[shape] = {
      策略: names[id] ?? style,
      历史战绩: perf[id] ?? null,
      候选: list.slice(0, 3).map((r) => ({ name: r.quote.name, code: r.quote.id, 挂单: r.buy, 止损: r.stop, 目标: r.sell })),
    };
  }
  try {
    const reviewed = JSON.parse(await readFile(join(process.cwd(), "data", "signals", "reviewed.json"), "utf8")) as {
      signals?: { code: string; name: string; buyPrice?: number; verdict?: string; leg?: string; strategy?: string }[];
    };
    const okLong = (reviewed.signals ?? []).filter((s) => s.verdict === "ok" && s.leg === "long");
    if (okLong.length) {
      const id = strategyIdOf({ style: "value", variant: null });
      picks["低估值(审核通过)"] = {
        策略: names[id] ?? "低估值",
        历史战绩: perf[id] ?? null,
        候选: okLong.slice(0, 3).map((s) => ({ name: s.name, code: s.code, 挂单: s.buyPrice, 审核: "ok" })),
      };
    }
  } catch { /* reviewed 没有就跳过 */ }

  const out = {
    date: new Date().toLocaleDateString("sv-SE"),
    regime: "见 nav-history /today 大湾区状态",
    note: "数据研究非投资建议：战绩按策略（含变体）从账本实算，列今天的前 3 候选。买不买你定。",
    // performance 的 key 是策略 id（value / value-stop10 / rebound-hold12 …），
    // names 给出每个 id 的可读名——变体是独立策略，战绩不能混算。
    performance: perf,
    names,
    picks,
  };
  await writeFile(join(process.cwd(), "data", "daily-candidates.json"), JSON.stringify(out, null, 2));
  console.log(`[daily-candidates] 已生成 ${out.date}（${Object.keys(picks).length} 个形状 · ${Object.keys(perf).length} 个策略战绩）`);
}

await main();
