/**
 * ETF 全历史抓取（2026-11-28）——为「长期持有/定投」回测提供足够样本。
 * 此前500根(2年)区间恰好震荡，会得出选择性偏差结论；改抓全历史(510300有3525根/14年)。
 * 前复权 fqt=1（分红再投口径）。
 * 用法：node ... scripts/capture-etf-full.ts
 * 输出：data/history/etf-full/<code>.json（覆盖原 etf 目录的短历史）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const KL_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const OUT = join("data", "history", "etf-full");
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };
const ETFs = [
  { code: "510300", secid: "1.510300" }, { code: "510500", secid: "1.510500" },
  { code: "510050", secid: "1.510050" }, { code: "588000", secid: "1.588000" },
  { code: "159915", secid: "0.159915" }, { code: "512100", secid: "1.512100" },
];
async function main() {
  const { eastmoneyFetch } = await import("../src/lib/market/eastmoney-fetch.ts");
  mkdirSync(OUT, { recursive: true });
  for (const etf of ETFs) {
    const url = `${KL_URL}?secid=${etf.secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&end=20500101&lmt=100000`;
    const got = await eastmoneyFetch(url, { headers: { referer: "https://quote.eastmoney.com/" }, timeoutMs: 25_000 });
    if (!got.ok) { console.log(`  ${etf.code} 抓取失败`); continue; }
    const body = await got.res.json() as { data?: { klines?: string[] } };
    const bars: Bar[] = (body.data?.klines ?? []).map((line) => {
      const [date, o, c, h, l, v] = line.split(",");
      return { date, o: +o, c: +c, h: +h, l: +l, v: +v };
    }).filter((b) => b.o > 0 && b.c > 0);
    writeFileSync(join(OUT, `${etf.code}.json`), JSON.stringify({ code: etf.code, bars }, null, 2));
    console.log(`  ${etf.code}: ${bars.length}根 ${bars[0]?.date}→${bars[bars.length-1]?.date}`);
    await new Promise(r => setTimeout(r, 300));
  }
}
await main();
