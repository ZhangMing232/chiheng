/**
 * 绝望底仓因子构建（2026-12-14）：K 线 → data/despair-factors.json。
 * 每天 15:12（K 线刷新之后、信号生成之前）跑，公式与 backtest buildSlowFactorMaps 一致。
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/build-despair-factors.ts
 */
import { readFile, writeFile, readdir } from "node:fs/promises";

const KLINE = "data/backtest/kline";

type Row = { date: string; o: number; c: number; h: number; l: number };

async function main() {
  const files = (await readdir(KLINE)).filter((f) => f.endsWith(".json"));
  const factors: Record<string, { near52w: number; highAge: number; loRatio: number }> = {};
  for (const f of files) {
    const id = f.slice(0, -5);
    let rows: Row[];
    try {
      rows = JSON.parse(await readFile(`${KLINE}/${f}`, "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(rows) || rows.length < 250) continue;
    const i = rows.length - 1;
    const r = rows[i]!;
    let maxH = -Infinity, hiAge = 0, loL = Infinity;
    for (let j = Math.max(0, i - 249); j <= i; j++) {
      const h = rows[j]!.h;
      if (h > maxH) {
        maxH = h;
        hiAge = i - j;
      }
      loL = Math.min(loL, rows[j]!.l);
    }
    if (!(maxH > 0) || !(loL > 0) || !(r.c > 0)) continue;
    factors[id] = {
      near52w: +(r.c / maxH).toFixed(4),
      highAge: hiAge,
      loRatio: +(r.c / loL).toFixed(4),
    };
  }
  await writeFile(
    "data/despair-factors.json",
    JSON.stringify({ generatedAt: new Date().toISOString(), count: Object.keys(factors).length, factors }),
  );
  console.log(`绝望底仓因子：${Object.keys(factors).length} 只 → data/despair-factors.json`);
}

main();
