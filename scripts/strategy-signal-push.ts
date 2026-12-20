/**
 * 策略选股实时提醒（推送2）。
 *
 * 策略选出/更新候选时推送：策略名 + 股票 + 买入价 + 目标价 + 止损价 + 理由。
 * 名单实质变化才推（新增/移除），不变不推，避免轰炸。
 * 与 push-buys（低估值底仓/跟单方案）解耦，独立快照去重。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/strategy-signal-push.ts
 * 调度：home-server 盘中定时拉起（9:26~14:55）；DRY_RUN=1 只预览不推。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const DATA = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
const REVIEWED = join(DATA, "signals", "reviewed.json");
const SNAPSHOT = join(DATA, "signals", "strategy-signal-snapshot.json");
const DRY = process.env.DRY_RUN === "1";

type Signal = {
  id: string; code: string; name: string; strategy: string; leg?: string;
  buyPrice?: number; stop?: number | null; target?: number | null; reason?: string; verdict?: string;
};
type Reviewed = { date: string; signals: Signal[] };

function loadReviewed(): Reviewed | null {
  try { return JSON.parse(readFileSync(REVIEWED, "utf8")) as Reviewed; } catch { return null; }
}
function loadSnapshot(): { date: string; codes: string[] } | null {
  try { return JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { date: string; codes: string[] }; } catch { return null; }
}
function fmt(s: Signal): string {
  const buy = s.buyPrice != null ? `买${s.buyPrice}` : "买?";
  const tgt = s.target != null ? `目${s.target}` : "目?";
  const stp = s.stop != null ? `止${s.stop}` : "止?";
  const reason = s.reason ? `｜${s.reason}` : "";
  return `  ${s.name} ${buy}/${tgt}/${stp}${reason}`;
}

const rv = loadReviewed();
if (!rv || !rv.signals?.length) {
  console.log("[strategy-signal-push] 无选股数据，跳过");
  process.exit(0);
}
// 只取 verdict=ok（审核通过）或没有 verdict 字段的候选
const signals = rv.signals.filter((s) => !s.verdict || s.verdict === "ok");
const codes = signals.map((s) => s.id).sort();
const prev = loadSnapshot();
const changed = !prev || prev.date !== rv.date || JSON.stringify(prev.codes) !== JSON.stringify(codes);

if (!changed && !DRY) {
  console.log("[strategy-signal-push] 名单未变，跳过");
  process.exit(0);
}

const lines: string[] = [`【策略选股 · ${rv.date}】`];
const byStrategy = new Map<string, Signal[]>();
for (const s of signals) {
  if (!byStrategy.has(s.strategy)) byStrategy.set(s.strategy, []);
  byStrategy.get(s.strategy)!.push(s);
}
for (const [strategy, list] of byStrategy) {
  lines.push(`${strategy}（${list.length}只）：`);
  for (const s of list.slice(0, 5)) lines.push(fmt(s));
  if (list.length > 5) lines.push(`  …等 ${list.length} 只`);
}
lines.push("选股提醒，非买入指令；挂单价限价等触价，成交后另推『赤轨开仓』。");

const title = `策略选股 ${rv.date}${prev && prev.date === rv.date ? " · 名单更新" : ""}`;
if (DRY) {
  console.log(`【预览】${title}\n${lines.join("\n")}`);
  process.exit(0);
}
const { sendPushPlus } = await import("../src/lib/market/push.ts");
const sent = await sendPushPlus(title, lines.join("\n"), "txt");
if (sent) writeFileSync(SNAPSHOT, JSON.stringify({ date: rv.date, codes }, null, 2));
console.log(sent ? `[strategy-signal-push] 已推送（${signals.length}只）` : "[strategy-signal-push] 推送未发出，下轮重试");
