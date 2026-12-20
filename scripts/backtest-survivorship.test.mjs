import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const backtest = readFileSync(new URL("./backtest.ts", import.meta.url), "utf8");
const verdict = readFileSync(new URL("./strategy-verdict.ts", import.meta.url), "utf8");

/**
 * 2026-12-20 真踩过的坑：读到 delist-list.json 就把 survivorshipAware 设 true，
 * 但退市票没有 K 线缓存时它们会被 loadKlines 丢掉——证据报告于是把「名单读到」
 * 当成「偏差修好了」。scripts/ 不在 tsconfig include 里，必须显式钉住。
 */
test("backtest 的校正生效由退市票真实 K 线覆盖决定，不看名单是否读到", () => {
  assert.match(backtest, /survivorshipAddedIds\.filter\(\(id\) => klines\.has\(id\)\)\.length/);
  assert.match(backtest, /const survivorshipAware = survivorshipState\.aware/);
  assert.match(backtest, /survivorshipStateOf\(survivorshipInput\)/);
  assert.match(backtest, /survivorshipCovered,/);
  assert.doesNotMatch(backtest, /survivorshipAware\s*=\s*true/);
});

test("strategy-verdict 把校正明细整组交给证据报告，不只传一个布尔值", () => {
  assert.match(verdict, /survivorship:\s*\{/);
  assert.match(verdict, /survivorshipListed/);
  assert.match(verdict, /survivorshipAdded/);
  assert.match(verdict, /survivorshipCovered/);
});
