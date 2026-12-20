import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./resume-progress.ts", import.meta.url), "utf8");

/**
 * 脚本不在 tsconfig include 里，import 漏写不会被 typecheck 抓住。
 * 这条守门只钉两件真踩过的坑：写 index-closes 时 writeFile 未导入；
 * 以及判决进度另造 style:champion 口径，和正式判决/统一基准对不上。
 */
test("resume-progress 导入了 writeFile，温度计落盘不会在运行时抛 ReferenceError", () => {
  assert.match(source, /from ["']node:fs\/promises["']/);
  assert.match(source, /\bwriteFile\b/);
  assert.match(source, /import\s*\{[^}]*\bwriteFile\b[^}]*\}\s*from\s*["']node:fs\/promises["']/s);
  assert.match(source, /writeFile\(join\(process\.cwd\(\), ["']data["'], ["']index-closes\.json["']\)/);
});

test("resume-progress 的判决进度走 challenger 同源口径，不另造母策略基准", () => {
  assert.match(source, /verdictProgressOf\(/);
  assert.match(source, /formatVerdictProgress\(/);
  assert.match(source, /loadChallengerRule\(/);
  assert.doesNotMatch(source, /\$\{[^}]+\}:champion/);
});
