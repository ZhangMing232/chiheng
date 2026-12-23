import test from "node:test";
import assert from "node:assert/strict";
import { RECORDER_STALE_MS, recorderStatusDisplay, recorderStatusOf } from "./recorder-status.ts";

const now = 1_000_000;

test("记账状态使用统一的五分钟心跳阈值", () => {
  assert.equal(recorderStatusOf({ at: now - RECORDER_STALE_MS + 1, ok: true }, now), "normal");
  assert.equal(recorderStatusOf({ at: now - RECORDER_STALE_MS, ok: true }, now), "stale");
});

test("无记录和进程异常与心跳过期分开显示", () => {
  assert.equal(recorderStatusOf(null, now), "missing");
  assert.equal(recorderStatusOf({ at: null, ok: true }, now), "missing");
  assert.equal(recorderStatusOf({ at: now, ok: false }, now), "failed");
});

test("读取状态不会伪装成记账进程离线或尚无记录", () => {
  assert.equal(recorderStatusDisplay("missing", "loading"), "读取中");
  assert.equal(recorderStatusDisplay("normal", "error"), "读取失败");
  assert.equal(recorderStatusDisplay("missing", "ready"), "尚无记录");
  assert.equal(recorderStatusDisplay("normal", "ready"), "正常");
});
