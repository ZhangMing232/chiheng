/**
 * 深谷 MA5 盘中触及观察计划。
 *
 * 收盘后读取本地日线缓存，只生成下一交易日有效的观察限价；不下单、不推送成交建议。
 * 周线确认和日线 MA5 口径与回测共用 src/lib/market/deep-valley.ts。
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deepValleyPlanForNextSession, nextTradingDate } from "@/lib/market/deep-valley";
import { isTradingDay, shanghaiDate } from "@/lib/market/session";
import type { Bar } from "@/lib/market/kdj-macd";

const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const KLINE_DIR = join(DATA, "backtest", "kline");
const OUT = join(DATA, "deep-valley-signals.json");

type KlineFile = Bar[] | { bars?: Bar[] };
type SignalRow = {
  id: string;
  buy: number;
  triggerPrice: number;
  dropPct: number;
  weeklyJ: number;
  stableDate: string;
  asOfDate: string;
  validFor: string;
};

function readBars(path: string): Bar[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as KlineFile;
  const rows = Array.isArray(parsed) ? parsed : parsed.bars ?? [];
  return rows.filter((bar) => bar && bar.c > 0 && bar.h > 0 && bar.l > 0);
}

const files = readdirSync(KLINE_DIR).filter((file) => /^(sh|sz)\d{6}\.json$/.test(file));
const today = shanghaiDate();
let latestDate = "";
for (const file of files) {
  const rows = readBars(join(KLINE_DIR, file));
  const lastDate = rows.at(-1)?.date.slice(0, 10) ?? "";
  if (lastDate > latestDate) latestDate = lastDate;
}

let status: "ready" | "not-ready" = "ready";
let reason: string | undefined;
let validFor = "";
const hits: SignalRow[] = [];

if (!isTradingDay(today)) {
  status = "not-ready";
  reason = "当前日期不是交易日";
} else if (latestDate !== today) {
  status = "not-ready";
  reason = `日线缓存未更新到当天（最新 ${latestDate || "无数据"}）`;
} else {
  validFor = nextTradingDate(today) ?? "";
  if (!validFor) {
    status = "not-ready";
    reason = "交易日历未提供下一交易日";
  }
}

if (status === "ready" && validFor) {
  const capPath = join(DATA, "backtest", "cap.json");
  const capFile = JSON.parse(readFileSync(capPath, "utf8")) as Record<string, number>;
  for (const file of files) {
    // 一次只保留一只股票的长序列，避免全市场 K 线同时驻留内存。
    const rows = readBars(join(KLINE_DIR, file));
    const lastDate = rows.at(-1)?.date.slice(0, 10) ?? "";
    // 当天没有有效收盘 K 线的股票不沿用旧价生成计划。
    if (lastDate !== today || rows.length < 60) continue;
    const id = file.replace(".json", "");
    const lastClose = rows.at(-1)!.c;
    if (lastClose < 4 || (capFile[id] ?? 0) < 40) continue;
    const plan = deepValleyPlanForNextSession(rows, validFor);
    if (!plan) continue;
    const triggerPrice = plan.triggerPrice;
    hits.push({
      id,
      buy: triggerPrice,
      triggerPrice,
      dropPct: Math.round(plan.dropPct),
      weeklyJ: Math.round(plan.weeklyJ),
      stableDate: plan.stableDate,
      asOfDate: plan.asOfDate,
      validFor: plan.validFor,
    });
  }
}

hits.sort((a, b) => b.dropPct - a.dropPct || a.id.localeCompare(b.id));
const payload = {
  at: new Date().toISOString(),
  tradingDay: today,
  asOfDate: latestDate,
  validFor: status === "ready" ? validFor : null,
  status,
  ...(reason ? { reason } : {}),
  count: hits.length,
  dropPct: 65,
  signals: hits,
};
writeFileSync(OUT, JSON.stringify(payload, null, 2));
console.log(`深谷观察计划：${today} → ${payload.validFor ?? "无有效日期"}，${hits.length} 只，状态 ${status}，已落盘 ${OUT}`);
if (reason) console.log(`  原因：${reason}`);
for (const signal of hits) {
  console.log(`  ${signal.id}  观察限价 ≤ ${signal.triggerPrice.toFixed(2)}  深跌 ${signal.dropPct}%  周线J ${signal.weeklyJ}`);
}
