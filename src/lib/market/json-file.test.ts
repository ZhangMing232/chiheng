/**
 * 这个文件是干什么的：
 * 钉住 json-file.ts 的两个公共工具：原子写（不留临时文件、覆盖写完整）与读失败三分类。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonFile, writeJsonAtomic } from "@/lib/market/json-file";

function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "chiheng-json-file-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("writeJsonAtomic：目录不存在会建好，写完整 JSON，且不残留临时文件", async () => {
  await withTmp(async (dir) => {
    const target = join(dir, "nested", "cfg.json");
    await writeJsonAtomic(target, { a: 1, b: ["x"] });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { a: 1, b: ["x"] });
    assert.deepEqual(readdirSync(join(dir, "nested")), ["cfg.json"], "不能留下 .tmp 文件");
    // 覆盖写：第二次写后读到的必须是新内容
    await writeJsonAtomic(target, { a: 2 });
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { a: 2 });
  });
});

test("readJsonFile：区分 missing / corrupt / ok 三种结果", async () => {
  await withTmp(async (dir) => {
    const missing = await readJsonFile(join(dir, "nope.json"));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.kind, "missing");

    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{oops", "utf8");
    const corrupt = await readJsonFile(bad);
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) assert.equal(corrupt.kind, "corrupt");

    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ ok: 1 }), "utf8");
    const parsed = await readJsonFile<{ ok: number }>(good);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.data.ok, 1);
  });
});
