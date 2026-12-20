import assert from "node:assert/strict";
import { test } from "node:test";
import { survivorshipStateOf } from "@/lib/market/survivorship";

test("没开开关：名单再全也不许说已校正", () => {
  const s = survivorshipStateOf({ enabled: false, listRead: true, listed: 30, added: 30, covered: 30 });
  assert.equal(s.aware, false);
  assert.match(s.reason, /未开启/);
  assert.match(s.limitation, /未校正/);
  assert.match(s.blocker, /幸存者偏差未校正/);
});

test("开关开了但名单没读到：未校正", () => {
  const s = survivorshipStateOf({ enabled: true, listRead: false, listed: 0, added: 0, covered: 0 });
  assert.equal(s.aware, false);
  assert.match(s.reason, /名单没读到/);
  assert.match(s.limitation, /读不到退市名单/);
});

test("🔴 名单读到但退市票 K 线覆盖为 0：绝不能冒充已校正", () => {
  const s = survivorshipStateOf({ enabled: true, listRead: true, listed: 27, added: 27, covered: 0 });
  assert.equal(s.aware, false);
  assert.match(s.reason, /覆盖为 0/);
  assert.match(s.limitation, /没有可用 K 线/);
  assert.match(s.blocker, /校正未生效/);
});

test("有退市票真正进入样本才算校正；部分覆盖如实写清", () => {
  const s = survivorshipStateOf({ enabled: true, listRead: true, listed: 27, added: 25, covered: 18 });
  assert.equal(s.aware, true);
  assert.equal(s.blocker, "");
  assert.match(s.limitation, /已校正/);
  assert.match(s.limitation, /18\/25/);
  assert.match(s.reason, /18\/25 只进入回测样本/);
});

test("名单里没有退市票：也能说已校正，但不能编覆盖数", () => {
  const s = survivorshipStateOf({ enabled: true, listRead: true, listed: 0, added: 0, covered: 0 });
  assert.equal(s.aware, true);
  assert.match(s.reason, /没有需要追加/);
  assert.ok(!s.limitation.match(/\d+\/\d+/));
});

test("覆盖数据不自洽时 fail closed，不因为数字好看放行", () => {
  const bad = survivorshipStateOf({ enabled: true, listRead: true, listed: 5, added: 2, covered: 3 });
  assert.equal(bad.aware, false);
  assert.match(bad.reason, /不自洽/);
  assert.match(bad.limitation, /未校正/);
});
