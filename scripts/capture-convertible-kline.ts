/**
 * 可转债日K抓取（2026-11-28）——为 T+0 策略回测攒历史数据。
 *
 * 目标「不同环境下快速赚钱」：A股股票 T+1 做不到当天进出，可转债 T+0 是唯一候选。
 * 本脚本抓涨幅榜前 N 只可转债的近 120 天日K，落盘供回测。
 * 东财 push2his kline：secid=市场.代码（sh=1,sz=0），fqt=0 不复权。
 * 限速：串行，每次间隔 grep fetch-policy；不并发（东财会封 IP）。
 *
 * 用法：node ... scripts/capture-convertible-kline.ts [只数=50]
 * 输出：data/history/convertible/kline/<code>.json
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const N = Number(process.argv[2] ?? 50);
const KL_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const SNAP_DIR = join("data", "history", "convertible");
const KL_DIR = join(SNAP_DIR, "kline");

type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

async function getJson(url: string, { eastmoneyFetch }: { eastmoneyFetch: typeof import("../src/lib/market/eastmoney-fetch.ts").eastmoneyFetch }) {
  const got = await eastmoneyFetch(url, { headers: { referer: "https://quote.eastmoney.com/" }, timeoutMs: 15_000 });
  if (!got.ok) return null;
  try { return await got.res.json(); } catch { return null; }
}

async function main() {
  const { eastmoneyFetch } = await import("../src/lib/market/eastmoney-fetch.ts");

  // 从最近的快照拿涨幅榜代码
  const snaps = (await import("node:fs")).readdirSync(SNAP_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (!snaps.length) { console.log("[cb-kline] 没有可转债快照，先跑 capture-convertible.ts"); return; }
  const snap = JSON.parse(readFileSync(join(SNAP_DIR, snaps[snaps.length - 1]), "utf8")) as { rows: { code: string }[] };
  const codes = snap.rows.slice(0, N).map((r) => r.code);

  mkdirSync(KL_DIR, { recursive: true });
  let ok = 0;
  for (const code of codes) {
    const outPath = join(KL_DIR, `${code}.json`);
    if (existsSync(outPath)) continue; // 已抓过
    const secid = (code.startsWith("11") ? "1." : "0.") + code; // sh=1 sz=0
    const url = `${KL_URL}?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=0&end=20500101&lmt=120`;
    const body = await getJson(url, { eastmoneyFetch }) as {
      data?: { klines?: string[] };
    } | null;
    const klines = body?.data?.klines ?? [];
    if (klines.length === 0) continue;
    const bars: Bar[] = klines.map((line) => {
      const [date, o, c, h, l, v] = line.split(",");
      return { date, o: +o, c: +c, h: +h, l: +l, v: +v };
    }).filter((b) => b.o > 0 && b.c > 0);
    writeFileSync(outPath, JSON.stringify({ code, bars }, null, 2));
    ok++;
    await new Promise((r) => setTimeout(r, 300)); // 串行限速
  }
  console.log(`[cb-kline] 抓到 ${ok} 只（目标 ${codes.length}），落盘 ${KL_DIR}`);
}

await main();
