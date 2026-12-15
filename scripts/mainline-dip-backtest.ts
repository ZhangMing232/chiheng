/**
 * 主线抄底回测（2026-11-18 重写，可复现）——把之前硬编码的「160笔/55.6%」落地成证据链。
 *
 * 信号定义（与 scripts/mainline-dip-scan.ts 完全一致，确保回测=实盘口径）：
 *   主线题材（当日涨停家数≥8 的题材，剔除「破发/昨日涨停/融资融券」等假题材）里的票
 *   + 当日缩量阴跌（跌幅≤-5% 且 量比<1.5 = 跌不动了，不是恐慌出逃）
 *   → 次日开盘买 → 再次日开盘卖（T+1 合法）
 *
 * 交易规则（硬约束，全部由 backtest-legality.ts 强制）：
 *   1. T+1：买入日 = 信号日之后第一个交易日；卖出日 = 买入日之后（holdDays=1 = 再次日开盘卖）
 *   2. 无未来函数：信号日收盘才知道信号，买入价只能是次日开盘价，绝不用信号日收盘价
 *   3. 一字涨停买不进：次日开盘一字涨停 → 剔除（limitUpSealed）
 *   4. 扣成本 ROUND_TRIP_COST_PCT（fill-model 权威 0.302%/往返）
 *
 * 数据源（真实历史，可复现）：
 *   - data/history/limit-pools/<date>.json：每日涨停池（18 天）
 *   - data/backtest/concepts.json：题材→成员映射（531 个题材）
 *   - data/backtest/kline/<id>.json：全市场日 K（5324 只，含成交量 v）
 *
 * 主线题材重建：每日涨停池的票 → 按概念聚合涨停家数 → ≥8 且非假题材 = 主线。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/mainline-dip-backtest.ts
 * 输出：data/mainline-dip-backtest.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { legalReturn, limitUpSealed, ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";

const DATA = join(process.cwd(), "data");

/** 代码→名称（只用于涨停幅度判 ST；读不到就传空串，板块幅度仍按 id 前缀判）。 */
let _idToName: Map<string, string> | null = null;
async function nameOf(id: string): Promise<string> {
  if (!_idToName) {
    _idToName = new Map<string, string>();
    try {
      const raw = JSON.parse(await readFile(join(DATA, "history", "closes", "names.json"), "utf8")) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) _idToName.set(k.replace(/^[a-z]+/i, ""), v);
    } catch { /* 没有名称表不影响板块判定，只影响 ST 识别 */ }
  }
  return _idToName.get(id.replace(/^[a-z]+/i, "")) ?? "";
}

/** 假题材：不是「题材」而是统计/属性/财务标签，剔除。
 *  这类标签成员基数大（机构重仓1500、央国企改革1451、专精特新1253、标准普尔1047），
 *  会把半个市场塞进「主线」，污染信号——它们不是资金聚焦的「主题」。 */
const FAKE_THEMES = /破发|连续亏损|融资融券|沪股通|深股通|标普|富时|MSCI|昨日|东财|同花顺|机构重仓|央国企|QFII|专精特新|高市净率|高市盈率|低市净率|低市盈率|破增发|中报|三季报|年报|首亏|首增|扭亏|减亏|预增|预减|西部|东部|北部|南部|近期新高|热股|多板|题材股|次新|举牌|减持|回购|股权|转融|两融|基金增仓|基金减仓|小盘|长江三角|一带一路|百日新高|三角|湾区|自贸|雄安|成渝|京津冀/;
/** 主线阈值：当日涨停家数 ≥ 这个数才算主线。 */
const MAINLINE_MIN_LIMITUP = 8;
/** 缩量阈值：量比 < 1.5。 */
const VOL_RATIO_MAX = 1.5;
/** 阴跌阈值：当日跌幅 ≤ -5%。 */
const DIP_MAX = -5;

type Concept = { code: string; name: string; members: string[] };
type LimitPool = { date: string; limitUp: { id: string }[] };

/** 读某日涨停池，返回涨停票 id 集合。 */
async function readLimitUpIds(date: string): Promise<Set<string>> {
  try {
    const d = JSON.parse(await readFile(join(DATA, "history", "limit-pools", `${date}.json`), "utf8")) as LimitPool;
    return new Set(d.limitUp.map((x) => x.id));
  } catch {
    return new Set();
  }
}

/** 读 K 线，转成带成交量的 LegalBar。 */
async function readBars(id: string): Promise<(LegalBar & { v: number })[]> {
  try {
    const raw = JSON.parse(await readFile(join(DATA, "backtest", "kline", `${id}.json`), "utf8")) as {
      date: string; o: number; h: number; l: number; c: number; v: number;
    }[];
    return raw
      .filter((b) => b.o > 0 && b.c > 0 && (b.v ?? 0) > 0)
      .map((b) => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
  } catch {
    return [];
  }
}

/** 量比 = 当日成交量 / 前 5 日均量（与腾讯 volRatio 口径一致）。 */
function volRatioAt(bars: (LegalBar & { v: number })[], i: number): number {
  if (i < 5) return 0;
  const avg5 = bars.slice(i - 5, i).reduce((a, b) => a + b.v, 0) / 5;
  return avg5 > 0 ? bars[i].v / avg5 : 0;
}

async function main() {
  const concepts = JSON.parse(await readFile(join(DATA, "backtest", "concepts.json"), "utf8")) as { boards: Concept[] };
  // 过滤掉假题材，只留真题材
  const realConcepts = concepts.boards.filter((b) => !FAKE_THEMES.test(b.name));

  // 所有涨停池日期（升序）
  const dates = readdirSync(join(DATA, "history", "limit-pools"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(".json", ""))
    .sort();

  console.log(`[mainline-backtest] 涨停池 ${dates.length} 天：${dates[0]} → ${dates[dates.length - 1]}`);
  console.log(`[mainline-backtest] 真题材 ${realConcepts.length} 个（剔除假题材后）`);

  const returns: number[] = []; // 扣成本后的净收益
  const grossReturns: number[] = []; // 未扣成本
  const detail: { date: string; id: string; name: string; ret: number; buyDate: string; sellDate: string }[] = [];
  let totalSignals = 0;
  let skippedSealed = 0;
  let skippedNoKline = 0;

  // 按日期重建主线题材，逐日扫信号
  for (const date of dates) {
    const limitUpIds = await readLimitUpIds(date);
    if (limitUpIds.size === 0) continue;

    // 1) 每个题材当日涨停家数
    const mainlineMembers = new Set<string>();
    const mainlineNames: string[] = [];
    for (const c of realConcepts) {
      const cnt = c.members.filter((m) => limitUpIds.has(m)).length;
      if (cnt >= MAINLINE_MIN_LIMITUP) {
        mainlineNames.push(`${c.name}(${cnt})`);
        for (const m of c.members) mainlineMembers.add(m);
      }
    }
    if (mainlineMembers.size === 0) continue;

    // 2) 主线成员里，当日缩量阴跌的票 = 信号
    for (const id of mainlineMembers) {
      const bars = await readBars(id);
      if (bars.length < 10) continue;
      const i = bars.findIndex((b) => b.date === date);
      if (i < 5) continue; // 需要前5日算量比
      const prev = bars[i - 1];
      if (!prev || prev.c <= 0) continue;
      const chg = (bars[i].c / prev.c - 1) * 100;
      if (chg > DIP_MAX) continue; // 只要 ≤-5%
      const vr = volRatioAt(bars, i);
      if (vr >= VOL_RATIO_MAX) continue; // 只要缩量

      totalSignals++;

      // 合法收益：次日开盘买 → 再次日开盘卖（holdDays=1 = 买入日后第1个交易日卖）
      const r = legalReturn(date, bars, 1, "open");
      if (!("pct" in r) || r.pct == null) {
        skippedNoKline++;
        continue;
      }
      // 次日开盘一字涨停 → 买不进，剔除
      const buyIdx = bars.findIndex((b) => b.date === r.buyDate);
      if (buyIdx >= 0 && limitUpSealed(bars[buyIdx], bars[buyIdx - 1]?.c ?? 0, id, await nameOf(id))) {
        skippedSealed++;
        continue;
      }

      const gross = r.pct;
      const net = gross - ROUND_TRIP_COST_PCT;
      grossReturns.push(gross);
      returns.push(net);
      detail.push({ date, id, name: id, ret: net, buyDate: r.buyDate, sellDate: r.sellDate });
    }

    if (mainlineNames.length) {
      console.log(`  ${date}：主线 ${mainlineNames.slice(0, 6).join("、")}（共 ${mainlineMembers.size} 只成员，累计信号 ${totalSignals}）`);
    }
  }

  // 统计
  const stat = (arr: number[]) => {
    if (!arr.length) return null;
    const m = arr.reduce((a, b) => a + b, 0) / arr.length;
    const win = arr.filter((x) => x > 0).length / arr.length;
    const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / (arr.length - 1));
    const t = sd > 0 ? m / (sd / Math.sqrt(arr.length)) : null;
    return { n: arr.length, meanPct: m, winRatePct: win * 100, t };
  };
  // 前半/后半稳定性
  const half = Math.floor(returns.length / 2);
  const firstHalf = stat(returns.slice(0, half));
  const secondHalf = stat(returns.slice(half));

  const out = {
    at: new Date().toISOString(),
    legality: `T+1开盘买→再次日开盘卖，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%，一字涨停剔除，未来函数/T+1违规由代码强制禁止`,
    params: { MAINLINE_MIN_LIMITUP, VOL_RATIO_MAX, DIP_MAX, FAKE_THEMES: FAKE_THEMES.source },
    datesRange: [dates[0], dates[dates.length - 1]],
    days: dates.length,
    totalSignals,
    skippedSealed,
    skippedNoKline,
    gross: stat(grossReturns),
    net: stat(returns),
    firstHalf,
    secondHalf,
    detail: detail.slice(0, 200),
  };
  await writeFile(join(DATA, "mainline-dip-backtest.json"), JSON.stringify(out, null, 2));

  console.log("\n[mainline-backtest] 完成");
  console.log(`  信号 ${totalSignals} 笔（剔除一字涨停 ${skippedSealed}，无K线 ${skippedNoKline}）`);
  const g = out.gross, n = out.net;
  console.log(`  毛收益：${g ? g.meanPct.toFixed(3) : "-"}% 胜率 ${g ? g.winRatePct.toFixed(1) : "-"}% t=${g?.t?.toFixed(2) ?? "-"}`);
  console.log(`  净收益：${n ? n.meanPct.toFixed(3) : "-"}% 胜率 ${n ? n.winRatePct.toFixed(1) : "-"}% t=${n?.t?.toFixed(2) ?? "-"}`);
  console.log(`  前半 ${firstHalf ? firstHalf.meanPct.toFixed(3) + "%" : "-"} / 后半 ${secondHalf ? secondHalf.meanPct.toFixed(3) + "%" : "-"}`);
}

await main();
