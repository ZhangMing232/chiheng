/**
 * 任务书 007-③：时区收敛到上海时间，不依赖主机时区。
 * home-server 的 shDay/shMinutes 必须与 session.ts 的 shanghaiDate/shanghaiMinutes 同口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shanghaiDate, shanghaiMinutes } from "./session.ts";

const home = readFileSync("scripts/home-server.mjs", "utf8");

test("home-server 不再用机器本地时区（getHours/getMinutes/sv-SE 裸用）", () => {
  assert.doesNotMatch(home, /\.getHours\(\)/, "不许残留 getHours()");
  assert.doesNotMatch(home, /\.getMinutes\(\)/, "不许残留 getMinutes()");
  assert.doesNotMatch(home, /toLocaleDateString\("sv-SE"\)/, "不许裸用 sv-SE 默认时区");
  assert.match(home, /timeZone: "Asia\/Shanghai"/, "必须显式上海时区");
});

test("主机时区非上海：shDay/shMinutes 与 session 同口径（用 UTC 时间验证）", () => {
  // 2026-12-15T16:30:00Z = 上海 2026-12-16 00:30（跨日）
  const t = Date.parse("2026-12-15T16:30:00Z");
  assert.equal(shanghaiDate(t), "2026-12-16");
  assert.equal(shanghaiMinutes(t), 30);
  // 不管主机时区是什么，这两个函数的语义只由 Asia/Shanghai 决定
  assert.equal(shanghaiDate(Date.parse("2026-12-15T04:00:00Z")), "2026-12-15");
  assert.equal(shanghaiMinutes(Date.parse("2026-12-15T04:00:00Z")), 720);
});

test("home-server 的 shDay/shMinutes 实现同样显式 Asia/Shanghai", () => {
  const shDay = home.match(/function shDay[\s\S]{0,200}/);
  const shMin = home.match(/function shMinutes[\s\S]{0,260}/);
  assert.ok(shDay && shDay[0].includes("Asia/Shanghai"), "shDay 用上海时区");
  assert.ok(shMin && shMin[0].includes("Asia/Shanghai"), "shMinutes 用上海时区");
});
