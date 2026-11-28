/**
 * 可转债全市场快照抓取（2026-11-28）——为 T+0 策略攒数据。
 *
 * 为什么做这个：目标要「不同市场环境下快速赚钱」。A股股票 T+1 无法当天进出，
 * 而可转债是 T+0（当天买当天卖），是唯一理论上能做「短平快」的品种。
 * 但没有数据就没有回测——本脚本每天收盘后抓全市场可转债快照，按日落盘。
 *
 * 数据源：东财 push2 clist（b:MK0354 = 可转债板块，实测 316 只）。
 * 字段：f2现价/100 f3涨幅/100 f5成交量 f6成交额 f8换手 f12代码 f14名称 f18昨收/100。
 * 限速：走 eastmoneyFetch，串行，不并发（东财会封 IP）。
 *
 * 纪律：只落盘真实抓到的数据；抓不到写 why，不拿旧值冒充新值。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/capture-convertible.ts
 * 输出：data/history/convertible/<date>.json
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const LIST_URL = "https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=500&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:MK0354&fields=f2,f3,f5,f6,f8,f12,f14,f18,f20";
const OUT_DIR = join("data", "history", "convertible");

type Row = {
  code: string;
  name: string;
  price: number;      // 现价
  chgPct: number;     // 涨幅%
  volume: number;     // 成交量(手)
  amount: number;     // 成交额(元)
  turnover: number;   // 换手%
  prevClose: number;  // 昨收
  cap: number;        // 市值
};

async function main() {
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const outPath = join(OUT_DIR, `${day}.json`);
  const FORCE = process.argv.includes("--force");
  if (!FORCE && existsSync(outPath)) {
    const prev = JSON.parse(readFileSync(outPath, "utf8")) as { ok: boolean };
    if (prev.ok) {
      console.log(`[convertible] ${day} 已抓过，跳过（--force 重抓）`);
      return;
    }
  }

  const { eastmoneyFetch } = await import("../src/lib/market/eastmoney-fetch.ts");
  const got = await eastmoneyFetch(LIST_URL, {
    headers: { referer: "https://quote.eastmoney.com/" },
    timeoutMs: 15_000,
  });
  if (!got.ok) {
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(outPath, JSON.stringify({ date: day, ok: false, why: "东财抓取失败", rows: [] }, null, 2));
    console.log("[convertible] 抓取失败，已记 why");
    return;
  }

  const body = await got.res.json() as {
    data?: { total: number; diff: Record<string, Record<string, number | string>> };
  };
  const diff = body.data?.diff ?? {};
  // fltt=2 时东财已返回缩放后的真实值（f2=222.742 即 222.74 元，f3=20.0 即 +20%），
  // 不能再除 100——早先误除导致价格变成 2.2 元、涨幅 0.20%，是错的。
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const asRows = Array.isArray(diff) ? diff : Object.values(diff);
  const rows: Row[] = asRows.map((r) => ({
    code: String(r.f12 ?? ""),
    name: String(r.f14 ?? ""),
    price: num(r.f2),
    chgPct: num(r.f3),
    volume: num(r.f5),
    amount: num(r.f6),
    turnover: num(r.f8),
    prevClose: num(r.f18),
    cap: num(r.f20),
  })).filter((r) => r.code && r.price > 0 && !r.name.includes("退"));

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(outPath, JSON.stringify({
    date: day,
    at: new Date().toISOString(),
    ok: true,
    source: "东财 push2 clist b:MK0354",
    total: body.data?.total ?? rows.length,
    rows,
  }, null, 2));

  console.log(`[convertible] ${day}：抓到 ${rows.length} 只可转债（东财报 ${body.data?.total ?? "?"}）`);
  const top = [...rows].sort((a, b) => b.chgPct - a.chgPct).slice(0, 5);
  for (const r of top) console.log(`  ${r.name}(${r.code}) ${r.chgPct >= 0 ? "+" : ""}${r.chgPct.toFixed(2)}% 价${r.price} 换手${r.turnover}%`);
}

await main();
