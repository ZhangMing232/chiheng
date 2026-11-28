/**
 * 不复权 ETF 全历史抓取（2026-11-28）——定投回测的唯一可靠数据源。
 *
 * 为什么不复权（fqt=0）：前复权把老股多年前价格压到极小值（实测510050早期0.001元），
 * 定投份额/回撤/年化全错（上证50出现过-97%假回撤、年化虚高24.4%）。
 * 详见 docs/FAST-MONEY-RESEARCH.md §6补2、ADJUSTMENT_RULE。
 *
 * 数据源：东财 push2his kline，fqt=0 不复权。
 * 用法：node ... scripts/capture-etf-raw.ts [--force]
 * 输出：data/history/etf-raw/<code>.json（dca-plan.ts 读这里）
 */
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const KL_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const OUT = join("data", "history", "etf-raw");
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

const ETFs = [
  { code: "510300", secid: "1.510300" },
  { code: "510500", secid: "1.510500" },
  { code: "510050", secid: "1.510050" },
  { code: "588000", secid: "1.588000" },
  { code: "159915", secid: "0.159915" },
  { code: "512100", secid: "1.512100" },
];

async function main() {
  const FORCE = process.argv.includes("--force");
  const { eastmoneyFetch } = await import("../src/lib/market/eastmoney-fetch.ts");
  mkdirSync(OUT, { recursive: true });
  let ok = 0;
  for (const etf of ETFs) {
    const outPath = join(OUT, `${etf.code}.json`);
    if (!FORCE && existsSync(outPath)) { ok++; continue; } // 默认增量：已有则跳过（收盘后由调度 --force）
    const url = `${KL_URL}?secid=${etf.secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=0&end=20500101&lmt=100000`;
    const got = await eastmoneyFetch(url, { headers: { referer: "https://quote.eastmoney.com/" }, timeoutMs: 25_000 });
    if (!got.ok) { console.log(`  ${etf.code} 抓取失败`); continue; }
    const body = await got.res.json() as { data?: { klines?: string[] } };
    const bars: Bar[] = (body.data?.klines ?? []).map((line) => {
      const [date, o, c, h, l, v] = line.split(",");
      return { date, o: +o, c: +c, h: +h, l: +l, v: +v };
    }).filter((b) => b.o > 0 && b.c > 0);
    if (bars.length < 30) { console.log(`  ${etf.code} 数据不足(${bars.length})`); continue; }
    writeFileSync(outPath, JSON.stringify({ code: etf.code, bars }, null, 2));
    console.log(`  ${etf.code}: ${bars.length}根 ${bars[0].date}→${bars[bars.length - 1].date} 最新开盘${bars[bars.length - 1].o}`);
    ok++;
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log(`[etf-raw] ${ok}/${ETFs.length} 只不复权ETF落盘 ${OUT}`);
}

await main();
