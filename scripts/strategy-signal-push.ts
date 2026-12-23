/**
 * 策略选股实时提醒（推送2）。
 *
 * 策略选出/更新候选时推送：策略名 + 股票 + 买入价 + 目标价 + 止损价 + 理由。
 * 名单实质变化才推（新增/移除），不变不推，避免轰炸。
 * 与 push-buys（低估值底仓/跟单方案）解耦，独立快照去重。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/strategy-signal-push.ts
 * 调度状态（2026-12-20 核实）：home-server 已停掉本脚本的盘中调度，选股提醒统一走
 * review-auction 的竞价审核推送。本脚本仅保留手动/兼容运行；投递账本只在真实运行时记录，
 * 不应在设置页被当作正在自动运行的任务。DRY_RUN=1 只预览不推、不记账。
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
const { notePushSend, notePushSkip } = await import("../src/lib/market/push-delivery.ts");
if (!rv || !rv.signals?.length) {
  if (!DRY) await notePushSkip({ task: "market-scan", reason: "策略选股提醒：无审核通过名单" });
  console.log("[strategy-signal-push] 无选股数据，跳过");
  process.exit(0);
}
// 只取 verdict=ok（审核通过）或没有 verdict 字段的候选
const signals = rv.signals.filter((s) => !s.verdict || s.verdict === "ok");
const codes = signals.map((s) => s.id).sort();
const prev = loadSnapshot();
const changed = !prev || prev.date !== rv.date || JSON.stringify(prev.codes) !== JSON.stringify(codes);

if (!changed && !DRY) {
  await notePushSkip({ task: "market-scan", planDate: rv.date, reason: "策略选股提醒：名单未变，去重跳过" });
  console.log("[strategy-signal-push] 名单未变，跳过");
  process.exit(0);
}

// 具体策略名：从 daily-candidates.json 的 names（id→中文名）反查，
// 把 reviewed 的中文显示名映射回具体策略 id；一个母策略有多个变体在跑时全部列出。
let idToName: Record<string, string> = {};
let runningIds: string[] = [];
try {
  const dc = JSON.parse(readFileSync(join(DATA, "daily-candidates.json"), "utf8")) as { names?: Record<string, string> };
  idToName = dc.names ?? {};
} catch { /* 映射缺失退化成中文名 */ }
try {
  const book = JSON.parse(readFileSync(join(DATA, "books", "dev-user.json"), "utf8")) as {
    days: { date: string; trades: { strategyId?: string; variant?: string; style?: string }[] }[];
  };
  const sorted = [...book.days].sort((a, b) => a.date.localeCompare(b.date));
  const recent = new Set(sorted.slice(-5).map((d) => d.date));
  const ids = new Set<string>();
  for (const d of sorted) {
    if (!recent.has(d.date)) continue;
    for (const t of d.trades) { const id = t.strategyId || t.variant || t.style; if (id) ids.add(id); }
  }
  runningIds = [...ids];
} catch { /* 账本缺失不阻断 */ }

// reviewed 的中文显示名 → 母策略 id（generate-signals 里写死的中文名）
const CN_ALIAS: Record<string, string> = { 绝望底仓: "despair", "热点·题材补涨": "relay", 低估值: "value" };
function strategyLabel(cnName: string): string {
  const baseId = CN_ALIAS[cnName] ?? cnName;
  // 母策略 id 前缀：value-stop10 / despair-hold90 等都归属母策略 baseId
  const ids = runningIds.filter((id) => id === baseId || id.startsWith(`${baseId}-`) || CN_ALIAS[id] === baseId);
  if (!ids.length) return `${baseId}(${cnName})`;
  return ids.map((id) => `${id}(${idToName[id] ?? cnName})`).join("、");
}

const lines: string[] = [`【策略选股 · ${rv.date}】`];
const byStrategy = new Map<string, Signal[]>();
for (const s of signals) {
  if (!byStrategy.has(s.strategy)) byStrategy.set(s.strategy, []);
  byStrategy.get(s.strategy)!.push(s);
}
for (const [strategy, list] of byStrategy) {
  const label = strategyLabel(strategy);
  // label 可能含多个变体（value-stop10、value-stop8、value），太长时只显示母策略 + 变体数
  const shortened = label.length > 40 ? `${label.split("、")[0]!.split("(")[0]} 等${label.split("、").length}个变体` : label;
  lines.push(`${shortened}（${list.length}只）：`);
  for (const s of list.slice(0, 5)) lines.push(fmt(s));
  if (list.length > 5) lines.push(`  …等 ${list.length} 只`);
}
lines.push("选股提醒，非买入指令；挂单价限价等触价，成交后另推『赤轨开仓』。");

const title = `策略选股 ${rv.date}${prev && prev.date === rv.date ? " · 名单更新" : ""}`;
if (DRY) {
  console.log(`【预览】${title}\n${lines.join("\n")}`);
  process.exit(0);
}
const { readPushToken, sendPushPlus } = await import("../src/lib/market/push.ts");
const pushStartedAt = new Date().toISOString();
const hasToken = Boolean(await readPushToken());
const sent = hasToken ? await sendPushPlus(title, lines.join("\n"), "txt") : false;
await notePushSend({
  task: "market-scan",
  planDate: rv.date,
  startedAt: pushStartedAt,
  sent,
  hasToken,
  category: "策略选股提醒",
});
if (sent) writeFileSync(SNAPSHOT, JSON.stringify({ date: rv.date, codes }, null, 2));
console.log(sent ? `[strategy-signal-push] 已推送（${signals.length}只）` : "[strategy-signal-push] 推送未发出，下轮重试");
