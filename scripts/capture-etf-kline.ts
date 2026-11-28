/**
 * 宽基 ETF 历史数据抓取（2026-11-28）——为「温度计择时→买什么ETF」落地。
 *
 * 目的不是找新快钱，而是把唯一验证为正的温度计择时(+12.26pp)落到具体标的：
 * 牛市转进攻时买哪个 ETF、拿住。ETF 波动小于个股、不会退市，适合拿住吃 beta。
 *
 * 数据源：东财 push2his kline，fqt=1 前复权（ETF 分红再投口径）。
 * 标的：主流宽基 + 几个行业 ETF。
 * 用法：node ... scripts/capture-etf-kline.ts
 * 输出：data/history/etf/<code>.json
 */

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const KL_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const OUT_DIR = join("data", "history", "etf");
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

/** 主流宽基 ETF（secid 市场前缀 1=沪 0=深）。 */
const ETFs = [
  { code: "510300", name: "沪深300ETF", secid: "1.510300" },
  { code: "510500", name: "中证500ETF", secid: "1.510500" },
  { code: "510050", name: "上证50ETF", secid: "1.510050" },
  { code: "588000", name: "科创50ETF", secid: "1.588000" },
  { code: "159915", name: "创业板ETF", secid: "0.159915" },
  { code: "512100", name: "中证1000ETF", secid: "1.512100" },
];

async function main() {
  const { eastmoneyFetch } = await import("../src/lib/market/eastmoney-fetch.ts");
  mkdirSync(OUT_DIR, { recursive: true });
  let ok = 0;
  for (const etf of ETFs) {
    const outPath = join(OUT_DIR, `${etf.code}.json`);
    if (existsSync(outPath) && !process.argv.includes("--force")) { ok++; continue; }
    const url = `${KL_URL}?secid=${etf.secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&end=20500101&lmt=500`;
    const got = await eastmoneyFetch(url, { headers: { referer: "https://quote.eastmoney.com/" }, timeoutMs: 15_000 });
    if (!got.ok) continue;
    const body = await got.res.json() as { data?: { klines?: string[] } };
    const bars: Bar[] = (body.data?.klines ?? []).map((line) => {
      const [date, o, c, h, l, v] = line.split(",");
      return { date, o: +o, c: +c, h: +h, l: +l, v: +v };
    }).filter((b) => b.o > 0 && b.c > 0);
    if (bars.length < 30) continue;
    writeFileSync(outPath, JSON.stringify({ code: etf.code, name: etf.name, bars }, null, 2));
    console.log(`  ${etf.name}(${etf.code})：${bars.length} 根（${bars[0].date} → ${bars[bars.length - 1].date}）`);
    ok++;
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log(`[etf-kline] ${ok}/${ETFs.length} 只 ETF 落盘 ${OUT_DIR}`);
}

await main();
