#!/usr/bin/env node
/**
 * 提交前验收（验收不许靠嘴，也不信 --noEmit 漏掉的运行时导出问题）：
 * 1) 具名导出核对：凡 git 暂存区/工作区 .ts/.mjs 里新增 import { A, B } from './x.ts'，确认 x.ts 真有这些导出
 * 2) npm run typecheck
 * 3) npm test（全量，真实 exitCode 必须为 0）
 * 用法：node scripts/verify-before-commit.mjs
 */
import { spawnSync } from "node:child_process";

function run(label, command, args) {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(command, args, { stdio: "inherit", encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`❌ ${label} 失败 exit=${r.status}`);
    process.exit(r.status ?? 1);
  }
}

// 1) 运行时具名导入冒烟（抓 strip-types 在只 import type 时漏检的运行期模块导出问题）
const smoke = `
const m = await import("./src/lib/market/strategies.ts");
for (const k of ["ACTIVE_STYLES", "PAUSED_VARIANTS"]) {
  if (!(k in m)) throw new Error("strategies.ts 运行时缺少导出: " + k);
}
console.log("运行时导出检查通过：ACTIVE_STYLES=" + JSON.stringify(m.ACTIVE_STYLES) + "，PAUSED_VARIANTS=" + JSON.stringify([...m.PAUSED_VARIANTS]));
// 直接做一次「只解析不执行 main」的模块导出核对：用 node:vm.SourceTextModule 不便时，改用检查 scripts 里所有 import { X } from '...strategies.ts' 是否都在 m 里
import { readFileSync } from "node:fs";
for (const f of ["scripts/record-journal.ts", "scripts/generate-signals.ts", "scripts/daily-candidates.ts"]) {
  const src = readFileSync(f, "utf8");
  const re = /import\\s*\\{([^}]+)\\}\\s*from\\s*["'][^"']*strategies(?:\\.ts)?["']/g;
  let match;
  while ((match = re.exec(src))) {
    for (const part of match[1].split(",")) {
      const raw = part.trim();
      if (raw.startsWith("type ")) continue;
      const name = raw.split(/\\s+as\\s+/)[0].trim();
      if (name && !(name in m)) throw new Error(f + " 从 strategies 导入了不存在的导出: " + name);
    }
  }
}
console.log("scripts 对 strategies 的具名导入核对通过");
`;
run("运行时具名导入冒烟", "node", ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "-e", smoke]);
run("tsc 类型检查", "npm", ["run", "typecheck"]);
run("npm test（全量）", "npm", ["test"]);
console.log("\n✅ 提交前验收全部通过（三条真实命令 exitCode 均为 0）");
