import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { auctionReviewPolicy, validateAuctionCandidates } from "./auction-review-policy.mjs";

test("only the morning auction window can send orders or publish reviewed signals", () => {
  for (const minute of [0, 9 * 60 + 25, 12 * 60, 15 * 60, -1, 1440, 566.5]) {
    assert.deepEqual(auctionReviewPolicy(minute), {
      inWindow: false,
      sendPushes: false,
      persistReviewed: false,
    });
  }
  for (const minute of [9 * 60 + 26, 11 * 60 + 59]) {
    assert.deepEqual(auctionReviewPolicy(minute), {
      inWindow: true,
      sendPushes: true,
      persistReviewed: true,
    });
  }
});

test("invalid candidate rows are rejected before the review loop dereferences them", () => {
  const valid = {
    date: "2026-12-16",
    signals: [{ id: "sh600000", code: "600000", name: "浦发银行", strategy: "低估值", buyPrice: 10, score: 1, reason: "测试" }],
  };
  assert.deepEqual(validateAuctionCandidates(valid), valid);
  for (const signals of [[null], ["bad"], [{ id: "sh600000" }], [{ ...valid.signals[0], buyPrice: NaN }]]) {
    assert.throws(() => validateAuctionCandidates({ ...valid, signals }));
  }
});

test("review-auction only publishes reviewed and sends pushes inside the auction window", () => {
  const source = readFileSync("scripts/review-auction.ts", "utf8");
  assert.match(source, /const \{ inWindow, sendPushes, persistReviewed \} = auctionReviewPolicy\(hm\)/);
  assert.match(source, /if \(sendPushes && !pushSent\) try/);
  assert.match(source, /if \(persistReviewed\) \{[\s\S]*?reviewed\.json/);
  assert.match(source, /date: executionDay,[\s\S]*?selectionDate: candidates\.date/);
  assert.match(source, /auction-preview/);
  assert.match(source, /validateAuctionCandidates\(parsed\)/);
});
