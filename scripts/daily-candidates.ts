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
import { runningStrategyIds } from "../src/lib/market/running-strategy-ids.ts";
import { dailyCandidateStyleIds } from "../src/lib/market/daily-candidate-selection.ts";
import { takeChallengerBuy } from "../src/lib/market/strategies.ts";

const OWNER_ID = "dev-user";

type Perf = { n: number; win: number; avg: number };

async function main() {
  const book = JSON.parse(await readFile(join(process.cwd(), "data", "books", `${OWNER_ID}.json`), "utf8"));
  const runningIds = runningStrategyIds(book.days);
  // 未平仓持仓（变体候选要和建仓口径一致：排除已持有的票）
  const held = book.days.flatMap((d: any) => d.trades).filter((t: any) => t.exit == null).map((t: any) => ({ id: t.id, exit: t.exit }));

  // 变体定义：给每个策略 id 一个可读名字 + 参数。
  let variants: VariantDef[] = [];
  try {
    variants = (JSON.parse(await readFile(join(process.cwd(), "data", "challengers.json"), "utf8")) as { list?: VariantDef[] }).list ?? [];
  } catch { /* 读不到就退化成「母策略名·变体id」 */ }
  let gates: Record<string, { state?: string; reason?: string; since?: string }> = {};
  try {
    gates = JSON.parse(await readFile(join(process.cwd(), "data", "strategy-gates.json"), "utf8"));
  } catch { /* 没有闸门记录 */ }
  const { buildLifecycle } = await import("../src/lib/market/strategy-lifecycle.ts");
  const lifecycleById = new Map(buildLifecycle(book.days, variants, gates).map((row) => [row.id, row]));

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
  const historicalPerf: Record<string, Perf & { 状态: string }> = {};
  const names: Record<string, string> = {};
  for (const [id, { n, w, s, name }] of Object.entries(acc)) {
    const row = { n, win: Math.round((w / n) * 100), avg: Math.round((s / n) * 100) / 100 };
    if (runningIds.has(id)) {
      perf[id] = row;
    } else {
      // 历史战绩与候选区分开；保留策略登记簿的真实状态，绝不把「已停」说成「已淘汰」。
      const state = lifecycleById.get(id)?.state ?? "已停";
      historicalPerf[id] = { ...row, 状态: `${state}·仅历史` };
    }
    names[id] = name;
  }

  // 候选只能来自近五个账本交易日实际开仓的策略；不维护独立策略清单。
  // 变体使用 challengers.json 提供的母策略映射；配置不会让它绕过近期账本状态。
  const { watchList, STYLES, PAUSED_VARIANTS, LIVE_NEW_BUYS_ENABLED } = await import("../src/lib/market/strategies.ts");
  const { loadUniverse } = await import("../src/lib/market/quotes.functions.ts");
  const { DEFAULT_RULES } = await import("../src/lib/market/rules.ts");
  const uni = await loadUniverse();
  const picks: Record<string, unknown> = {};
  await enrichQuotesWithDespair(uni.quotes as never);
  const runningStyles = dailyCandidateStyleIds(runningIds, variants, STYLES.map((style) => style.id));
  for (const style of runningStyles) {
    // 低估值候选来自审核后的 reviewed feed，其余原版策略使用对应 watchList。
    if (!LIVE_NEW_BUYS_ENABLED || style !== "value") continue;
    const list = watchList(uni.quotes, style as (typeof STYLES)[number]["id"], DEFAULT_RULES, () => true);
    picks[style] = {
      策略: names[style] ?? strategyNameOf({ style, variant: null }, variants),
      历史战绩: perf[style] ?? null,
      候选: list.slice(0, 3).map((r) => ({ name: r.quote.name, code: r.quote.id, 挂单: r.buy, 止损: r.stop, 目标: r.sell })),
    };
  }
  // 2026-12-20：在跑的**变体**（如 rebound-hold12）也要出现在候选推送里。
  // 变体选股逻辑和母策略相同（watchList(母style)），只是持有/止损参数不同——
  // 之前 dailyCandidateStyleIds 故意排除变体，导致 rebound-hold12 每天偷偷建仓赚钱、
  // 候选推送里却从来看不到它（用户「没跟上」的根因）。这里按变体 id 单列，标注清楚。
  for (const v of variants) {
    if (PAUSED_VARIANTS.has(v.id) || v.id === "rebound-hold12") continue; // 暂停新仓/回吐观察期不推实盘买入
    if (v.status !== "running" && v.status !== "promoted") continue;
    if (!runningIds.has(v.id)) continue;              // 只列真正在跑的变体
    if (picks[v.id]) continue;                         // 避免重复
    if (v.style === "value") continue;                 // value 系走 reviewed feed，避免重复挂单
    const list = watchList(uni.quotes, v.style as (typeof STYLES)[number]["id"], DEFAULT_RULES, () => true);
    // 和建仓口径一致：takeChallengerBuy 取「实际会买的那只」放第一位，其余命中票作备选。
    const actual = takeChallengerBuy(list, held, 0);
    const ordered = actual ? [actual, ...list.filter((r) => r.quote.id !== actual.quote.id && r.hit).slice(0, 2)] : list.filter((r) => r.hit).slice(0, 3);
    picks[v.id] = {
      策略: names[v.id] ?? strategyNameOf({ style: v.style, variant: v.id }, variants),
      历史战绩: perf[v.id] ?? null,
      候选: ordered.map((r) => ({ name: r.quote.name, code: r.quote.id, 挂单: r.buy, 止损: r.stop, 目标: r.sell })),
    };
  }
  try {
    const reviewed = JSON.parse(await readFile(join(process.cwd(), "data", "signals", "reviewed.json"), "utf8")) as {
      signals?: { code: string; name: string; buyPrice?: number; verdict?: string; leg?: string; strategy?: string }[];
    };
    const okLong = LIVE_NEW_BUYS_ENABLED && runningIds.has("value")
      ? (reviewed.signals ?? []).filter((s) => s.verdict === "ok" && s.leg === "long" && (!s.strategy || s.strategy === "value"))
      : [];
    if (okLong.length) {
      const id = strategyIdOf({ style: "value", variant: null });
      picks["value"] = {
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
    historicalPerformance: historicalPerf,
    names,
    picks,
  };
  const output = process.env.CHIHENG_DAILY_CANDIDATES_OUT || join(process.cwd(), "data", "daily-candidates.json");
  await writeFile(output, JSON.stringify(out, null, 2));
  console.log(`[daily-candidates] 已生成 ${out.date}（${Object.keys(picks).length} 个形状 · ${Object.keys(perf).length} 个策略战绩）`);
}

await main();
