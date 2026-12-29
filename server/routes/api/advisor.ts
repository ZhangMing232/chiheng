/**
 * 赤轨今日页投顾面板数据接口：GET /api/advisor
 * 返回最新买卖指令文本 + 当前跟单持仓列表 + 已平仓战绩，供 /today 页面直接展示。
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { defineEventHandler } from "h3";

export default defineEventHandler(async () => {
  const dataDir = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
  let pushText = "";
  let positions: unknown[] = [];
  let stats = { closed: 0, winRate: 0, avgPnl: 0 };

  try {
    const p = join(dataDir, "advisor-latest-push.txt");
    if (existsSync(p)) pushText = readFileSync(p, "utf8");
  } catch { /* ignore */ }

  try {
    const b = JSON.parse(readFileSync(join(dataDir, "min-copy-positions.json"), "utf8")) as {
      positions?: { code: string; name: string; openPrice: number; entryLimit: number; stop: number; target: number; buyDate: string; status: string; pnlPct?: number; exitReason?: string }[];
    };
    const all = b.positions ?? [];
    positions = all.filter((x) => x.status === "open" || x.status === "pending").slice(-10);
    const closed = all.filter((x) => x.status === "closed" && typeof x.pnlPct === "number");
    if (closed.length) {
      const win = closed.filter((x) => (x.pnlPct ?? 0) > 0).length / closed.length;
      stats = {
        closed: closed.length,
        winRate: Math.round(win * 100),
        avgPnl: Math.round(closed.reduce((s, x) => s + (x.pnlPct ?? 0), 0) / closed.length * 100) / 100,
      };
    }
  } catch { /* ignore */ }

  return { pushText, positions, stats };
});
