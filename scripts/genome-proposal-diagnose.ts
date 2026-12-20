/**
 * 提案层诊断：用固定提案集跑 parseAIChallengerProposals，
 * 统计「被拒/被丢弃原因分布」。修前修后同口径对比。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/genome-proposal-diagnose.ts
 */
// 支持 OLD_AI_MODULE=/tmp/wae/strategy-ai.old.ts 跑 before 同口径诊断。
// 显式 ESM：本文件只有 import type，Node 的 --check 会把纯类型 import 擦掉后误判成 CJS，
// 从而拒绝顶层 await；加一句 export {} 让静态检查和真实运行一致。
export {};
const modulePath = process.env.OLD_AI_MODULE ?? "../src/lib/market/strategy-ai.ts";
const { parseAIChallengerProposals, KNOBS, paramsKey } = await import(modulePath);
import type { Challenger } from "../src/lib/market/challenger.ts";

// 固定诊断提案集：覆盖「合法但被旧白名单挡掉」+ 各种坏提案。
// pricing 字段是任务书要求的新元数据——当前 schema 还没有，会暴露 (a) 缺失。
const DIAG_PROPOSALS = [
  // —— 有金融含义、当前白名单会挡的（任务书要放宽的对象）——
  { id: "p_hold60", style: "value", name: "低估值·长持60日", rationale: "低估值修复需要更久，短线止损太紧反复被扫", holdDays: 60, stopPct: 8, targetPct: 30, pricing: "fill-model.roundTripFee" },
  { id: "p_hold120", style: "value", name: "低估值·超长持120日", rationale: "估值回归常需两个季度，验证长周期持有能否吃掉成本", holdDays: 120, stopPct: 10, targetPct: 45, pricing: "fill-model.roundTripFee" },
  { id: "p_hold250", style: "despair", name: "绝望底仓·持满250日", rationale: "绝望篮子回测是长周期尾部策略，持满才能覆盖亏损样本", holdDays: 250, stopPct: 5, targetPct: 60, pricing: "fill-model.roundTripFee" },
  { id: "p_stop3", style: "value", name: "低估值·紧止损3", rationale: "验证快进快出能否减少深套", holdDays: 8, stopPct: 3, targetPct: 15, pricing: "fill-model.roundTripFee" },
  { id: "p_target80", style: "value", name: "低估值·高目标80", rationale: "让利润奔跑，目标放宽到大牛", holdDays: 30, stopPct: 10, targetPct: 80, pricing: "fill-model.roundTripFee" },
  // —— 中文 style（ai-log 里真实出现过的拒绝原因）——
  { id: "p_cn1", style: "放量突破", name: "放量突破·短持", rationale: "中文策略名应归一成 breakout，这类历史拒绝出现过五次", holdDays: 8, stopPct: 9, targetPct: 20, pricing: "fill-model.roundTripFee" },
  { id: "p_cn2", style: "中期反转", name: "中期反转·持20", rationale: "中文策略名归一成 rebound 后应被接受，不再因中文名拒绝", holdDays: 20, stopPct: 8, targetPct: 25, pricing: "fill-model.roundTripFee" },
  // —— 故意坏掉的提案（rationale 写够长，确保打中它该测的护栏）——
  { id: "p_noparms", style: "value", name: "低估值·复制品", rationale: "三个参数全缺就是冠军复制品，必须被拒", pricing: "fill-model.roundTripFee" },
  { id: "bad_id", style: "rebound", name: "坏id", rationale: "id 用了大写字母开头，这是不合法的 slug 必须拒掉", holdDays: 10, stopPct: 8, targetPct: 20, pricing: "fill-model.roundTripFee" },
  { id: "p_nopricing", style: "rebound", name: "低估值·无费用口径", rationale: "缺 pricing 费用元数据，未来函数也无法校验，必须被拒掉", holdDays: 15, stopPct: 8, targetPct: 25 },
  { id: "p_future", style: "breakout", name: "放量突破·未来函数", rationale: "使用明日开盘价这种未来函数作为买入价必须被严格拒绝", holdDays: 10, stopPct: 8, targetPct: 20, useFutureData: true, pricing: "fill-model.roundTripFee" },
];

// 每个 style 在跑 1 个（MAX_RUNNING_PER_STYLE=2，留 1 个空位），
// 让合法提案有机会通过，护栏测试打中它该测的点。
const EXISTING: Challenger[] = [
  { id: "value-stop10", style: "value", name: "低估值·止损放宽", stopPct: 10, status: "running", since: "2026-10-28" },
  { id: "breakout-hold12", style: "breakout", name: "放量突破·持12", holdDays: 12, status: "running", since: "2026-12-01" },
  { id: "rebound-stop7", style: "rebound", name: "中期反转·止损7", stopPct: 7, status: "running", since: "2026-12-01" },
];

const raw = JSON.stringify(DIAG_PROPOSALS);
const result = parseAIChallengerProposals(raw, EXISTING);

console.log("=== 提案层诊断（fixed corpus " + DIAG_PROPOSALS.length + " 条）===");
console.log("白名单: holdDays[" + KNOBS.holdDays.min + "," + KNOBS.holdDays.max + "] stopPct[" + KNOBS.stopPct.min + "," + KNOBS.stopPct.max + "] targetPct[" + KNOBS.targetPct.min + "," + KNOBS.targetPct.max + "]");
console.log("现有在跑: " + EXISTING.length + " 个 (" + EXISTING.map(c=>paramsKey(c)).join(" | ") + ")");
console.log();
console.log("接受 " + result.accepted.length + " / 拒绝 " + result.rejected.length);
console.log();
console.log("--- 被拒原因分布 ---");
const counts = new Map<string, number>();
for (const r of result.rejected) {
  const key = r.reason
    .replace(/id「[^」]+」已存在/, "id撞名")
    .replace(/style「[^」]+」不在词表/, "style不在词表")
    .replace(/holdDays=\d+ 越界（[^）]+）/, "holdDays越界")
    .replace(/stopPct=\d+ 越界（[^）]+）/, "stopPct越界")
    .replace(/targetPct=\d+ 越界（[^）]+）/, "targetPct越界")
    .replace(/id 缺失或不合法[^\n]*/, "id不合法")
    .replace(/三个参数全缺[^\n]*/, "全缺参数=复制品");
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [k, v] of [...counts.entries()].sort((a,b)=>b[1]-a[1])) {
  console.log("  " + String(v).padStart(2) + "  " + k);
}
console.log();
console.log("--- 逐条明细 ---");
const byId = new Map(DIAG_PROPOSALS.map(p => [p.id, p]));
for (const r of result.rejected) {
  const id = (r.proposal as {id?:string})?.id ?? "?";
  const p = byId.get(id) as Record<string, unknown> | undefined;
  const knobs = p ? "hold=" + (p.holdDays ?? "-") + " stop=" + (p.stopPct ?? "-") + " target=" + (p.targetPct ?? "-") + " pricing=" + (p.pricing ?? "MISSING") : "";
  console.log("  REJECT " + id + ": " + knobs + " | " + r.reason);
}
for (const a of result.accepted) {
  console.log("  ACCEPT " + a.id + ": " + a.style + " / " + a.name + " / hold=" + (a.holdDays??"-") + " stop=" + (a.stopPct??"-") + " target=" + (a.targetPct??"-"));
}
