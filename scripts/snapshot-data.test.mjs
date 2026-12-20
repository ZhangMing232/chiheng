import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("snapshot-data honors CHIHENG_BACKUP_DIR and copies the selected project data", () => {
  const root = mkdtempSync(join(tmpdir(), "chiheng-snapshot-test-"));
  try {
    const project = join(root, "project");
    const backup = join(root, "external-backups");
    mkdirSync(join(project, "data"), { recursive: true });
    writeFileSync(join(project, "data", "sentinel.json"), "{\"kept\":true}");

    const result = spawnSync(process.execPath, [join(process.cwd(), "scripts", "snapshot-data.mjs")], {
      cwd: project,
      env: { ...process.env, CHIHENG_BACKUP_DIR: backup },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const snapshot = result.stdout.match(/✅ 已快照：(.+)/)?.[1]?.trim();
    assert.ok(snapshot, result.stdout);
    assert.equal(readFileSync(join(snapshot, "sentinel.json"), "utf8"), "{\"kept\":true}");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
