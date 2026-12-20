import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const listed = execFileSync(
  "git",
  ["ls-files", "scripts/*.ts", "scripts/**/*.ts", "scripts/*.mjs", "scripts/**/*.mjs"],
  { cwd: root, encoding: "utf8" },
);
const files = listed.trim().split("\n").filter(Boolean);

/**
 * 2026-12-20 连着踩了两个：resume-progress 的 writeFile 未导入、review-auction 多一个 `}`。
 * 共同点是 scripts/ 不在 tsconfig include 里，npm test 不 import 它们就永远发现不了。
 * 这里把「所有受控脚本至少能被 node 解析」变成全量守门，运行时逻辑仍由各自的测试负责。
 */
test("all tracked scripts pass node --check (no syntax-level landmines)", () => {
  assert.ok(files.length > 100, `脚本清单异常短：${files.length}`);
  const failures = [];
  for (const file of files) {
    try {
      execFileSync(process.execPath, ["--experimental-strip-types", "--check", file], {
        cwd: root,
        stdio: "pipe",
      });
    } catch (error) {
      const detail = error.stderr?.toString?.().trim().split("\n").slice(0, 3).join(" | ") ?? error.message;
      failures.push(`${file}: ${detail}`);
    }
  }
  assert.deepEqual(failures, [], `有脚本语法不过：\n${failures.join("\n")}`);
});
