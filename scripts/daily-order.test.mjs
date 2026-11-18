import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSellLines, pickBuys, MAX_PCT_PER_TRADE } from "./lib/daily-order.ts";
import { boardOf, tradableAccounts } from "../src/lib/market/account-rules.ts";
import { sizeOf, canSubmit } from "../src/lib/market/sizing.ts";

/** 真实依赖（纯函数，直接复用生产逻辑，不 mock 掉） */
const realDeps = { boardOf, tradableAccounts, sizeOf, canSubmit };

/** @returns {import("./lib/daily-order.ts").Ledger} */
function emptyLedger(overrides = {}) {
  return {
    asOf: "2026-11-18",
    accounts: {
      国泰海通: { totalAsset: 55954, cash: 11600, positions: [] },
      东莞证券: { totalAsset: 99044, cash: 68460, positions: [] },
      广发证券: { totalAsset: 9154, cash: 9154, positions: [] },
    },
    sellRules: { default: "开盘全卖，不等反弹" },
    ...overrides,
  };
}

test("卖出段只读 toSell 标记，toSell=false 的持仓不出现", () => {
  const ledger = emptyLedger({
    accounts: {
      国泰海通: {
        totalAsset: 55954,
        cash: 11600,
        positions: [
          { code: "sh603127", name: "昭衍新药", qty: 1000, avgCost: 43.87, toSell: true },
          { code: "sz300767", name: "震安科技", qty: 500, avgCost: 19.66, toSell: true },
          { code: "sh600183", name: "生益科技", qty: 100, avgCost: 59.88, toSell: false },
        ],
      },
      东莞证券: { totalAsset: 99044, cash: 68460, positions: [] },
      广发证券: { totalAsset: 9154, cash: 9154, positions: [] },
    },
  });
  const lines = buildSellLines(ledger);
  assert.equal(lines.length, 2, "只有 2 条 toSell=true 的卖单");
  assert.match(lines[0], /国泰海通 昭衍新药 1000股/);
  assert.match(lines[1], /国泰海通 震安科技 500股/);
  assert.ok(!lines.some((l) => l.includes("生益科技")), "toSell=false 的生益科技不出现");
});

test("科创板 688 票 → 广发不可买，被权限关跳过并给出原因", () => {
  const ledger = emptyLedger();
  const cand = { name: "生益电子", code: "sh688183", price: 60, chg: -6, volRatio: 1.1, themes: ["半导体概念"] };
  const r = pickBuys([cand], "广发证券", ledger.accounts["广发证券"], realDeps);
  assert.equal(r.buys.length, 0, "688 票广发买不了");
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0], /star 板，仅 国泰海通 可买/);
});

test("688 票给国泰海通（有权限）→ 通过权限关，能出买单", () => {
  const ledger = emptyLedger();
  const cand = { name: "生益电子", code: "sh688183", price: 60, chg: -6, volRatio: 1.1, themes: ["半导体概念"] };
  const r = pickBuys([cand], "国泰海通", ledger.accounts["国泰海通"], realDeps);
  assert.equal(r.buys.length, 1, "国泰能买科创板");
  assert.match(r.buys[0], /国泰海通 生益电子/);
});

test("仓位关：单笔不超过 20%，买多少股由 sizeOf 算，不是拍脑袋", () => {
  const ledger = emptyLedger();
  const cand = { name: "郑中设计", code: "sz002811", price: 15.8, chg: -9.87, volRatio: 1.11, themes: ["人工智能"] };
  const r = pickBuys([cand], "广发证券", ledger.accounts["广发证券"], realDeps);
  assert.equal(r.buys.length, 1);
  // 广发 9154，20% = 1830.8 元，15.8 元/股 → 可买 100 股 ≈1580，买不起 200 股 ≈3160
  assert.match(r.buys[0], /约100股/);
  assert.match(r.buys[0], /≈ 1580元/);
});

test("仓位关：额度不足一手 → sizeOf 返回 0 → 跳过，不硬凑 0 股废单", () => {
  const ledger = emptyLedger({
    accounts: {
      国泰海通: { totalAsset: 55954, cash: 11600, positions: [] },
      东莞证券: { totalAsset: 99044, cash: 68460, positions: [] },
      广发证券: { totalAsset: 90, cash: 90, positions: [] }, // 只有 90 元，买不起任何一手
    },
  });
  const cand = { name: "郑中设计", code: "sz002811", price: 15.8, chg: -9.87, volRatio: 1.11, themes: ["人工智能"] };
  const r = pickBuys([cand], "广发证券", ledger.accounts["广发证券"], realDeps);
  assert.equal(r.buys.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0], /额度不足一手/);
});

test("候选为空 → 买入段空、卖出段正常，不崩", () => {
  const ledger = emptyLedger({
    accounts: {
      国泰海通: {
        totalAsset: 55954,
        cash: 11600,
        positions: [{ code: "sh603127", name: "昭衍新药", qty: 1000, avgCost: 43.87, toSell: true }],
      },
      东莞证券: { totalAsset: 99044, cash: 68460, positions: [] },
      广发证券: { totalAsset: 9154, cash: 9154, positions: [] },
    },
  });
  const r = pickBuys([], "广发证券", ledger.accounts["广发证券"], realDeps);
  assert.equal(r.buys.length, 0);
  assert.equal(r.skipped.length, 0);
  const sells = buildSellLines(ledger);
  assert.equal(sells.length, 1, "卖出段仍有 1 条止血单");
});

test("单笔 20% 上限是常量，防止有人改坏参数", () => {
  assert.equal(MAX_PCT_PER_TRADE, 0.2, "硬上限 20% 不许动");
});
