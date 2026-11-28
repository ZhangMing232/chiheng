import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 资金性质偏好持久化测试：读写 + fail-closed（坏数据不误判成长线资金）。
 * 用临时目录隔离，不碰真 data/horizon-pref.json。
 */
test("horizon 偏好：默认 short、读 long、坏数据 fail-closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "horizon-test-"));
  process.env.CHIHENG_DATA_DIR = dir;
  const { readHorizonPref, writeHorizonPref } = await import("./horizon-pref.ts");

  // 无文件 → 默认 short
  assert.equal(readHorizonPref(), "short");

  // 写入 long → 读到 long
  writeHorizonPref("long");
  assert.equal(readHorizonPref(), "long");

  // 写回 short
  writeHorizonPref("short");
  assert.equal(readHorizonPref(), "short");

  // 坏数据 → fail-closed 回 short（不擅自当长期资金）
  writeFileSync(join(dir, "horizon-pref.json"), "{ this is not json");
  assert.equal(readHorizonPref(), "short");

  // 非法字段值 → short
  writeFileSync(join(dir, "horizon-pref.json"), JSON.stringify({ horizon: "oracle" }));
  assert.equal(readHorizonPref(), "short");

  delete process.env.CHIHENG_DATA_DIR;
});
