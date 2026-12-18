import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { watchRetryableChild } from "./retryable-child.mjs";

function observe(child) {
  const calls = [];
  watchRetryableChild(child, {
    onSuccess: () => calls.push(["success"]),
    onFailure: (failure) => calls.push(["failure", failure]),
  });
  return calls;
}

test("retryable child succeeds only on exit code zero", () => {
  const child = new EventEmitter();
  const calls = observe(child);
  child.emit("exit", 0);
  assert.deepEqual(calls, [["success"]]);
});

test("retryable child treats null exit as failure", () => {
  const child = new EventEmitter();
  const calls = observe(child);
  child.emit("exit", null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "failure");
  assert.deepEqual(calls[0][1], { type: "exit", code: null });
});

test("spawn error releases through one failure callback despite a later exit", () => {
  const child = new EventEmitter();
  const calls = observe(child);
  const error = new Error("spawn failed");
  child.emit("error", error);
  child.emit("exit", 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "failure");
  assert.equal(calls[0][1].type, "error");
  assert.equal(calls[0][1].error, error);
});
