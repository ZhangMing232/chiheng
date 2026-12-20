import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { collectCompleteBacktestUniverse } from "./backtest-selection.mjs";

const outputPath = process.argv[2];
if (!outputPath) {
  throw new Error("Usage: node scripts/snapshot-backtest-universe.mjs <output.json> [YYYY-MM-DD]");
}

const endpoint = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData";
const pageSize = 100;
const fetchedAt = new Date().toISOString();
const asOfDate = process.argv[3] ?? new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());

const universe = await collectCompleteBacktestUniverse(async (page) => {
  const url = `${endpoint}?page=${page}&num=${pageSize}&sort=symbol&asc=1&node=hs_a`;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
          referer: "https://finance.sina.com.cn/",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error(`page ${page} response was not an array`);
      return rows;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await delay(500 * (attempt + 1));
    }
  }
  throw new Error(`Sina page ${page} failed after 3 attempts: ${lastError}`);
});

const payload = {
  source: `Sina Market_Center.getHQNodeData node=hs_a, sort=symbol asc, num=${pageSize}`,
  asOfDate,
  fetchedAt,
  rowCount: universe.ids.length,
  pageSummary: universe.pageSummary,
  ids: universe.ids,
};
const target = resolve(outputPath);
await mkdir(dirname(target), { recursive: true });
const temporary = `${target}.tmp-${process.pid}`;
await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
await rename(temporary, target);
console.log(`Saved ${payload.rowCount} unique sh/sz ids from ${payload.pageSummary.length} complete pages to ${target}`);
