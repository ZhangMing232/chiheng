/**
 * 变体独立后的口径测试（2026-12-15 收尾）：
 * - D-RESUME 豁免变体的对照基准必须是「同期」(since 起算)，不是全量
 * - 挑战者名额只算 running：promoted 已毕业，不占名额
 */
import test from "node:test";
import assert from "node:assert/strict";
import { bucketReturns } from "./challenger.ts";

const days = [
  { date: "2026-11-10", signalTime: "09:30", trades: [{ entry: 10, exit: 11, style: "value" }] },
  { date: "2026-11-20", signalTime: "09:30", trades: [{ entry: 10, exit: 12, style: "value" }, { entry: 10, exit: 9, style: "rebound", variant: "rebound-hold12" }] },
];

test("D-RESUME 对照基准：since 截断的 value:champion 只有同期样本", () => {
  const all = bucketReturns(days);
  const since = bucketReturns(days, "2026-11-17");
  assert.equal((all.get("value:champion") ?? []).length, 2, "全量两笔");
  assert.equal((since.get("value:champion") ?? []).length, 1, "同期只有 11-20 那笔");
});

test("promoted 变体不占挑战者名额（名额只算 running）", async () => {
  const { parseAIChallengerProposals } = await import("./strategy-ai.ts");
  const existing = [
    { id: "c1", style: "value", name: "甲", status: "running", since: "2026-11-01" },
    { id: "c2", style: "value", name: "乙", status: "promoted", since: "2026-10-01" },
  ];
  // 有一个 running，名额上限 2 → 还能再提一个（promoted 不占名额）
  const raw = JSON.stringify([{ id: "c_new", style: "value", name: "丙策略", rationale: "这是一条足够长的调参理由说明", pricing: "fill-model.roundTripFee", stopPct: 12 }]);
  const { accepted } = parseAIChallengerProposals(raw, existing as never);
  assert.equal(accepted.length, 1, "promoted 已毕业，不占名额");
});


test("守门：豁免变体的对照基准取自 since 截断桶（注释与实现一致）", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("scripts/record-journal.ts", "utf8");
  assert.match(
    src,
    /dresExempt\.has\(chal\.id\)\s*\n?\s*\? \(\(retsByBucketSince \?\? retsByBucket\)\.get\(`value:champion`\)/,
    "豁免变体的 champRets 必须用 retsByBucketSince（同期），不许退化成全量",
  );
});
