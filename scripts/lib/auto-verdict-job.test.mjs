import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AUTO_VERDICT_STALE_RUNNING_MS,
  attachAutoVerdictPid,
  autoVerdictStampPath,
  autoVerdictStatePath,
  markAutoVerdictDone,
  markAutoVerdictFailed,
  markAutoVerdictStarted,
  prepareAutoVerdictLaunch,
} from "./auto-verdict-job.mjs";

function makeDir() {
  return mkdtempSync(join(tmpdir(), "chiheng-auto-verdict-"));
}

test("自动判决首次启动、运行中防重、失败冷却后续跑并保留因子进度", () => {
  const stampDir = makeDir();
  const first = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 1_000 });
  assert.equal(attachAutoVerdictPid({ stampDir, day: "2026-12-17", runId: first.runId, pid: 12345, now: 1_000 }), true);
  assert.equal(first.action, "launch");
  assert.equal(first.attempt, 1);
  assert.ok(first.runId);

  const running = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 2_000,
    isPidAlive: () => true,
  });
  assert.equal(running.action, "skip");
  assert.equal(running.reason, "running");

  assert.equal(
    markAutoVerdictFailed({
      stampDir,
      day: "2026-12-17",
      runId: first.runId,
      factorDone: true,
      now: 3_000,
    }),
    true,
  );
  const cooldown = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 4_000,
    isPidAlive: () => false,
  });
  assert.equal(cooldown.action, "skip");
  assert.equal(cooldown.reason, "cooldown");

  const retryAt = 3_000 + 5 * 60_000;
  const retry = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: retryAt,
    isPidAlive: () => false,
  });
  assert.equal(retry.action, "launch");
  assert.equal(retry.attempt, 2);
  assert.equal(retry.factorDone, true);
});

test("过期但仍存活的旧进程不会被误判为可并发运行", () => {
  const stampDir = makeDir();
  const first = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 1_000 });
  assert.equal(attachAutoVerdictPid({ stampDir, day: "2026-12-17", runId: first.runId, pid: 12345, now: 1_000 }), true);
  const beforeStale = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 1_000 + AUTO_VERDICT_STALE_RUNNING_MS - 1,
    isPidAlive: () => true,
  });
  assert.equal(beforeStale.reason, "running");
  const afterStale = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 1_000 + AUTO_VERDICT_STALE_RUNNING_MS + 1,
    isPidAlive: () => true,
  });
  assert.equal(afterStale.reason, "cooldown");
  assert.equal(afterStale.recoveredFromCrash, true);
  assert.equal(first.runId, afterStale.state?.runId);
});

test("旧 runId 不能覆盖新轮状态或写完成 stamp", () => {
  const stampDir = makeDir();
  const first = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 1_000 });
  assert.equal(markAutoVerdictFailed({ stampDir, day: "2026-12-17", runId: first.runId, now: 2_000 }), true);
  const second = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 2_000 + 5 * 60_000,
    isPidAlive: () => false,
  });
  assert.equal(second.action, "launch");
  assert.equal(markAutoVerdictDone({ stampDir, day: "2026-12-17", runId: first.runId, now: 9_000 }), false);
  assert.equal(markAutoVerdictFailed({ stampDir, day: "2026-12-17", runId: first.runId, now: 9_000 }), false);
  assert.equal(markAutoVerdictStarted({ stampDir, day: "2026-12-17", runId: first.runId, now: 9_000 }).staleRun, true);
  assert.equal(readFileSync(autoVerdictStatePath(stampDir, "2026-12-17"), "utf8").includes(second.runId), true);
  assert.throws(() => readFileSync(autoVerdictStampPath(stampDir, "2026-12-17"), "utf8"), { code: "ENOENT" });
});

test("完整成功才写 stamp，随后跳过重复执行", () => {
  const stampDir = makeDir();
  const first = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 1_000 });
  assert.equal(markAutoVerdictDone({ stampDir, day: "2026-12-17", runId: first.runId, now: 2_000 }), true);
  assert.equal(readFileSync(autoVerdictStampPath(stampDir, "2026-12-17"), "utf8"), "2000");
  const done = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 3_000 });
  assert.equal(done.action, "skip");
  assert.equal(done.reason, "done");
});

test("达到最大尝试次数后停止自动重试", () => {
  const stampDir = makeDir();
  const first = prepareAutoVerdictLaunch({ stampDir, day: "2026-12-17", now: 1_000, maxAttempts: 2 });
  markAutoVerdictFailed({ stampDir, day: "2026-12-17", runId: first.runId, now: 2_000 });
  const second = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 2_000 + 5 * 60_000,
    maxAttempts: 2,
    isPidAlive: () => false,
  });
  assert.equal(second.action, "launch");
  markAutoVerdictFailed({ stampDir, day: "2026-12-17", runId: second.runId, now: 2_000 + 5 * 60_000 + 1 });
  const exhausted = prepareAutoVerdictLaunch({
    stampDir,
    day: "2026-12-17",
    now: 2_000 + 5 * 60_000 + 2,
    maxAttempts: 2,
    isPidAlive: () => false,
  });
  assert.equal(exhausted.action, "skip");
  assert.equal(exhausted.reason, "exhausted");
});
