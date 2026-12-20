import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./monitor-verdict-progress.ts", import.meta.url), "utf8");

/**
 * 自动提醒会每天跑；任何写操作都可能污染账本或判决前样本。
 * 这里钉住「只读」和「同源口径」两件事。
 */
test("verdict monitor is read-only", () => {
  assert.doesNotMatch(source, /\bwriteFile\b/);
  assert.doesNotMatch(source, /\bwriteJsonAtomic\b/);
  assert.doesNotMatch(source, /\bappendFile\b/);
  assert.match(source, /from ["']node:fs\/promises["']/);
  assert.match(source, /import\s*\{[^}]*\breadFile\b[^}]*\}\s*from\s*["']node:fs\/promises["']/s);
});

test("verdict monitor uses the same challenger口径 as the daily report", () => {
  assert.match(source, /verdictProgressOf\(/);
  assert.match(source, /formatVerdictProgress\(/);
  assert.match(source, /loadChallengerRule\(/);
  assert.match(source, /const TARGET = ["']rebound-hold12["']/);
  assert.doesNotMatch(source, /promote\(/);
  assert.doesNotMatch(source, /reject\(/);
});

test("verdict monitor parses under node --check", () => {
  execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--check", "scripts/monitor-verdict-progress.ts"],
    { stdio: "pipe" },
  );
});
