/**
 * 账本字段回填（任务书 005）——先预览、再落盘，幂等可审计。
 *
 * 用法：
 *   node ... scripts/backfill-book-meta.ts --preview   # 只出统计，不写
 *   node ... scripts/backfill-book-meta.ts             # 落盘
 *
 * 只补元数据，绝不改 entry/exit/日期；推断不出留空；补过的打 backfilled + 规则来源。
 * 逻辑在 lib/market/book-backfill.ts（有单测），这里只做 IO 与落盘。
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planBackfill, applyBackfill, type BackfillDay } from "../src/lib/market/book-backfill.ts";

const PREVIEW = process.argv.includes("--preview");
const path = join("data", "books", "dev-user.json");

const book = JSON.parse(await readFile(path, "utf8")) as {
  joinedAt?: string;
  days: BackfillDay[];
};
const chal = JSON.parse(await readFile("data/challengers.json", "utf8")) as {
  list: { id: string; since: string; status?: string }[];
};

const plan = planBackfill(book.days, chal.list);
console.log(`[backfill] 总 ${plan.stats.total} 笔 · exitKind 回填 ${plan.stats.exitKindBackfill} · provenance 疑点 ${plan.stats.provenanceFlag} · variant 留空(冠军) ${plan.stats.variantLeftBlank} · deepScan 留空 ${plan.stats.deepScanLeftBlank}`);
for (const c of plan.changes.slice(0, 5)) console.log(`  ${c.day} ${c.id}: ${c.rules.join("；")}`);
if (plan.changes.length > 5) console.log(`  …另有 ${plan.changes.length - 5} 笔`);

if (PREVIEW) {
  console.log("[backfill] --preview：只出统计，未写盘");
  process.exit(0);
}
if (plan.changes.length === 0) {
  console.log("[backfill] 无需回填（幂等：已全部处理过）");
  process.exit(0);
}

const next = { ...book, days: applyBackfill(book.days, plan) };
// 原子写：先写 tmp 再 rename，避免半截文件把账本毁掉（book-file.ts 的教训）。
const tmp = `${path}.tmp`;
await writeFile(tmp, JSON.stringify(next, null, 2));
const { rename } = await import("node:fs/promises");
await rename(tmp, path);
console.log(`[backfill] 已落盘 ${plan.changes.length} 笔元数据（entry/exit/日期一律未动）`);
