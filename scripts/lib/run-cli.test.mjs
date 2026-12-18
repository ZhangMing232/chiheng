import assert from "node:assert/strict";
import test from "node:test";
import { runCli } from "./run-cli.mjs";

test("runCli preserves an exit code assigned by a completed command", async () => {
  const processRef = { exitCode: 1 };
  const errors = [];
  await runCli(async () => {}, { processRef, logger: { error: (error) => errors.push(error) } });
  assert.equal(processRef.exitCode, 1);
  assert.deepEqual(errors, []);
});

test("runCli records failures without forcing an immediate process exit", async () => {
  const processRef = { exitCode: 0 };
  const error = new Error("push failed");
  const errors = [];
  await runCli(async () => { throw error; }, { processRef, logger: { error: (value) => errors.push(value) } });
  assert.equal(processRef.exitCode, 1);
  assert.deepEqual(errors, [error]);
});
