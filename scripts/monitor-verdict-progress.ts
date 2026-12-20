/**
 * 只读监控：rebound-hold12 判决进度。
 *
 * 为什么单独做：
 * 日报已经有进度段，但自动提醒需要一条独立、短、只读的命令。
 * 本脚本只读取账本/配置并打印进度，绝不写 data、不改参数、不触发判决。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/monitor-verdict-progress.ts
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { shanghaiDate } from "@/lib/market/session";
import { formatVerdictProgress, loadChallengerRule, verdictProgressOf } from "../src/lib/market/challenger.ts";

const OWNER_ID = "dev-user";
const TARGET = "rebound-hold12";

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function main(): Promise<void> {
  const root = process.cwd();
  const [allow, rule, cfg, book] = await Promise.all([
    readJson<{ at?: string }>(join(root, "data", "experiment-allowlist.json")),
    loadChallengerRule(),
    readJson<{ list?: { id?: string; style?: string; status?: string }[] }>(join(root, "data", "challengers.json")),
    readJson<{
      days: { date: string; trades: { id: string; variant?: string; ret?: number; exitDate?: string | null }[] }[];
    }>(join(root, "data", "books", `${OWNER_ID}.json`)),
  ]);

  const target = cfg.list?.find((c) => c.id === TARGET);
  if (!target) {
    console.log(`${shanghaiDate()} | ${TARGET} | 配置里找不到该挑战者，请检查 data/challengers.json`);
    return;
  }
  if (typeof target.style !== "string") {
    console.log(`${shanghaiDate()} | ${TARGET} | status=${target.status ?? "unknown"} | 配置缺 style，无法定位判决桶`);
    return;
  }

  const progress = verdictProgressOf({
    days: book.days as never,
    since: allow.at ?? "2026-11-17",
    style: target.style,
    variant: TARGET,
    minTrades: rule.minTrades,
  });

  console.log(`${shanghaiDate()} | ${TARGET} | status=${target.status ?? "unknown"} | since=${allow.at ?? "2026-11-17"}`);
  console.log(formatVerdictProgress(progress));
  console.log("只读监控：不写数据、不触发 promote/reject、不改参数或判决规则。");
  if (target.status !== "running") {
    console.log(`状态已变化：请查看 data/challengers.json 与 ai-log/challenger-verdicts 留档。`);
  }
}

await main();
