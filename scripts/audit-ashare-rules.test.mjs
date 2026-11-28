import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";

/**
 * A股规则一致性审计的测试包装（2026-11-28）。
 * 每次跑测试都会核对：权威模块 vs 散落常量、时段边界、硬闸门。
 * 任何人改了某处规则常量导致口径分裂，这里先红。
 */
test("A股规则全项目一致性：费用/涨跌停/时段/闸门无分裂", () => {
  const out = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/audit-ashare-rules.ts"],
    { encoding: "utf8", cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test" } },
  );
  assert.match(out, /全部一致/, `规则审计未通过：\n${out}`);
  assert.doesNotMatch(out, /❌/, `发现规则不一致：\n${out}`);
});
