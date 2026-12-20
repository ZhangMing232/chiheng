/**
 * 只读：深谷 v3（H4）与低估值 Regime H1 的确认窗口进度。
 *
 * 两个预登记共享确认日历：窗口 = 2026-12-18 之后的前 N 个已完整收盘的交易日
 * （深谷 v3 N=120，value-regime H1 N=60）。本脚本只读本地日线缓存/日历，
 * 打印「窗口已走几天、还差几天、最早可能的结束日」，不写任何文件、不跑回测、
 * 不触发判决、不改预登记。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/deep-valley-v3-window.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { nextTradingDate } from "../src/lib/market/deep-valley.ts";

const KLINE_CANON = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const LOCAL_KLINE = "data/backtest/kline";
const ANCHOR = "2026-12-18"; // 预登记冻结的窗口起点（不含）
const WINDOWS = [
  { name: "深谷 v3 H4 (deep-valley-ma5-v3-reclaim)", days: 120 },
  { name: "低估值 Regime H1 (value-stop10 regime)", days: 60 },
];

/** 已完整收盘的交易日：本地基准/日线缓存里出现过的日期（≤ 今天）。 */
function observedClosedDates(): Set<string> {
  const set = new Set<string>();
  const dirs = [LOCAL_KLINE, KLINE_CANON];
  for (const dir of dirs) {
    let files: string[];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "manifest.json"); } catch { continue; }
    // 抽样少量文件足够（同一市场的交易日历一致）；避免读 5000 个文件
    for (const f of files.slice(0, 40)) {
      try {
        const raw = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
        const rows = (Array.isArray(raw) ? raw : raw.rows ?? raw.bars ?? []) as { date?: string }[];
        for (const r of rows) if (typeof r?.date === "string") set.add(r.date.slice(0, 10));
      } catch { /* 单文件坏了不阻塞 */ }
    }
  }
  return set;
}

/** 从 ANCHOR 之后的交易日历（只算已完整收盘的：有日线数据的日期）。 */
function windowDates(observed: Set<string>, n: number): { closed: string[]; projectedEnd: string | null } {
  const closed: string[] = [];
  for (const d of [...observed].sort()) if (d > ANCHOR) closed.push(d);
  // 预测结束日：从最后观察日往后推（按交易日历，非已发生数据）
  let cursor = closed.at(-1) ?? ANCHOR;
  let remaining = n - closed.length;
  let guard = 0;
  while (remaining > 0 && guard < 1000) {
    const next = nextTradingDate(cursor);
    if (!next) break;
    cursor = next;
    remaining -= 1;
    guard += 1;
  }
  return { closed: closed.slice(0, n), projectedEnd: remaining > 0 ? null : cursor };
}

const observed = observedClosedDates();
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
console.log(`只读监控 · 确认窗口进度 · 今天 ${today} · 锚点 ${ANCHOR}（不含）`);
if (observed.size === 0) {
  console.log("读不到日线缓存，无法判断窗口进度。");
  process.exit(0);
}
for (const w of WINDOWS) {
  const { closed, projectedEnd } = windowDates(observed, w.days);
  const remaining = Math.max(0, w.days - closed.length);
  const status = remaining === 0 ? "窗口已满（可执行一次性判决）" : `还差 ${remaining} 个完整交易日`;
  console.log(`\n【${w.name}】`);
  console.log(`  已走 ${closed.length}/${w.days} · ${status}`);
  if (closed.length) console.log(`  最近已完整交易日: ${closed.at(-1)}`);
  if (projectedEnd) console.log(`  按日历最早结束日（未考虑节假日调整/数据延迟）: ${projectedEnd}`);
}
console.log("\n只读：不写数据、不跑回测、不触发判决、不改任何预登记。");
