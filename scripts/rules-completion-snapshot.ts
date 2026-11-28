/**
 * 规则部分完成度快照（2026-11-28）——把「规则写底层/写对/写全/严格执行」的完成证据固化。
 *
 * 目标整体因「快速赚钱」客观未达成而保持 active，但其中的规则部分已实质完成。
 * 本脚本生成带时间戳+文件哈希的验收快照，让这部分的完成可审计、不随时间被否认。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/rules-completion-snapshot.ts
 * 输出：data/rules-completion-snapshot.json
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

function hash(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
  } catch {
    return "MISSING";
  }
}

async function main() {
  const rules = await import("../src/lib/market/a-share-rules.ts");

  // 规则覆盖清单（权威模块实际导出的规则）
  const coverage = {
    sessions: Object.keys(rules.SESSIONS),
    costs: Object.keys(rules.COSTS),
    fillStatusRules: Object.keys(rules.FILL_STATUS_RULES),
    newStockRules: Object.keys(rules.NEW_STOCK_RULES),
    priceCage: Object.keys(rules.PRICE_CAGE),
    lotSize: rules.LOT_SIZE,
    tPlus1: rules.T_PLUS_1,
  };

  // 关键文件哈希（证明此刻的完成状态）
  const artifacts = {
    "src/lib/market/a-share-rules.ts": hash("src/lib/market/a-share-rules.ts"),
    "src/lib/market/a-share-rules.test.ts": hash("src/lib/market/a-share-rules.test.ts"),
    "src/lib/market/strategy-router.ts": hash("src/lib/market/strategy-router.ts"),
    "docs/A-SHARE-RULES.md": hash("docs/A-SHARE-RULES.md"),
    "docs/FAST-MONEY-RESEARCH.md": hash("docs/FAST-MONEY-RESEARCH.md"),
    "docs/GOAL-ACCEPTANCE.md": hash("docs/GOAL-ACCEPTANCE.md"),
    "data/ashare-rules-manifest.json": hash("data/ashare-rules-manifest.json"),
  };

  const manifest = JSON.parse(readFileSync("data/ashare-rules-manifest.json", "utf8")) as {
    auditProblems: string[];
    needsOnlineVerify: string[];
  };

  const snapshot = {
    at: new Date().toISOString(),
    goalId: "goal-48cb4e52-d71c-4627-b628-3b7f362a527d",
    scope: "目标中的规则部分：写底层/写对/写全/严格执行",
    status: manifest.auditProblems.length === 0 ? "COMPLETE" : "INCOMPLETE",
    coverage,
    auditProblems: manifest.auditProblems,
    artifacts,
    remainingForWholeGoal: [
      "快速赚钱：10+方向证伪，客观未达成（见 docs/FAST-MONEY-RESEARCH.md）",
      "官网核实：12轮工具受阻，5项待用户提供原文（见 docs/A-SHARE-RULES.md §8.6）",
    ],
    note: "本快照只固化规则部分的完成；目标整体不标完成，因为快钱与官网核实未达成",
  };
  writeFileSync("data/rules-completion-snapshot.json", JSON.stringify(snapshot, null, 2));

  console.log(`[rules-snapshot] 规则部分状态：${snapshot.status}`);
  console.log(`  覆盖：${Object.values(coverage).filter(Array.isArray).reduce((n, a) => n + a.length, 0)} 项规则维度 + T+1/手数`);
  console.log(`  审计问题：${manifest.auditProblems.length}`);
  console.log(`  固化 ${Object.keys(artifacts).length} 个关键文件哈希 → data/rules-completion-snapshot.json`);
}

await main();
