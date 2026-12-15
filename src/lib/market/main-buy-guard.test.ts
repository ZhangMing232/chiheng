/**
 * 主买入区静默失效的防复发测试（任务书 006）。
 *
 * 2026-12-15 事故：d46e587 引入 watchList(await enrich(universe.quotes), ...) 三处调用，
 * 但 enrich 从未定义（loadUniverse 内部已经富化过 df，这里本就不该再调）。
 * 每次跑到主买入区就 ReferenceError，吞在短命进程里，用户侧表现是
 * 「触价不成交 + 信号零行 + 没推送」，而前瞻腿补买正常——极难察觉。
 *
 * 这里用静态守门 + 结构测试钉死：主买入区不得引用未定义标识符，
 * 且触价链路（watchList → takeBuys → additions）必须完整存在。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { takeBuys, MAX_POSITIONS, type Listed } from "./strategies.ts";

const src = readFileSync("scripts/record-journal.ts", "utf8");

const row = (id: string, buy: number, hit: boolean): Listed => ({
  quote: { id, code: id.replace(/^[a-z]+/i, ""), name: id, price: buy, chg: 0, amount: 1e8, turnover: 1 } as never,
  score: 1, reasons: [], buy, sell: buy * 1.1, stop: buy * 0.95, hit,
});

test("防复发：record-journal 不得出现未定义的 enrich( 调用", () => {
  // 曾经三处 `await enrich(universe.quotes)` 让主买入区每次崩，用户侧全静默。
  // loadUniverse 已内部富化 df（quotes.functions.ts:191），这里不需要也不许再调。
  assert.doesNotMatch(src, /\benrich\s*\(/, "主买入区只能传 universe.quotes，不许调不存在的 enrich");
});

test("防复发：主买入区三个环节都在（watchList / takeBuys / appendSignals）", () => {
  assert.match(src, /watchList\(universe\.quotes, style, rules/, "watchList 直接用已富化的 quotes");
  assert.match(src, /takeBuys\(list, held, style, todayTrades\)/, "触价产生 additions 的入口在");
  assert.match(src, /appendSignals\(\s*phase\.date/, "没成交的候选也要留痕");
});

test("触价链路：hit=true 的候选经 takeBuys 产生 additions（可买）", () => {
  const list = [row("sh600001", 10, true), row("sh600002", 20, true)];
  const buys = takeBuys(list, [], "value", []);
  assert.equal(buys.length, 2, "触价的两只都进 additions");
  assert.deepEqual(buys.map((b) => b.quote.id), ["sh600001", "sh600002"]);
});

test("触价链路：hit=false 的候选不进 additions（等触价）", () => {
  const list = [row("sh600001", 10, false), row("sh600002", 20, true)];
  const buys = takeBuys(list, [], "value", []);
  assert.deepEqual(buys.map((b) => b.quote.id), ["sh600002"], "没触价的不买");
});

test("触价链路：已持仓的票不重复买（held 挡）", () => {
  const held = [{ id: "sh600001", style: "value" as const, exit: null }];
  const buys = takeBuys([row("sh600001", 10, true), row("sh600002", 20, true)], held, "value", []);
  assert.deepEqual(buys.map((b) => b.quote.id), ["sh600002"]);
});

test("静默留痕：任何跳过都写日志或 gate-blocks（源码守门）", () => {
  // hard 闸拦下时写 gate-blocks（本来想买什么），不许只 continue 不出声。
  assert.match(src, /appendGateLog\(\{[\s\S]{0,200}gate: "hard"/, "硬闸拦截必须留痕候选");
  // 主买入区崩掉的异常不许被空 catch 吞掉。
  assert.doesNotMatch(src, /\}\s*catch\s*\{\s*\}\s*\n\s*\/\/\s*主买入/, "主买入区不许空 catch");
});

test("防复发：styleOf 必须认出所有 STYLE_IDS（含 despair）", async () => {
  // 2026-12-15 事故：styleOf 漏了 despair → 每次 runBook 开头把今日 despair 交易
  // 全部 filter 掉，主买入区又重买一遍，账本每分钟被重写（bought 4 循环）。
  const { styleOf, STYLE_IDS, ACTIVE_STYLES } = await import("./strategies.ts");
  for (const id of STYLE_IDS) {
    assert.equal(styleOf({ style: id }), id, `styleOf 不认 ${id}`);
  }
  for (const id of ACTIVE_STYLES) {
    assert.equal(styleOf({ style: id }), id, `ACTIVE_STYLES 里的 ${id} 必须被 styleOf 认出`);
  }
  assert.equal(styleOf({ style: "not-a-style" }), null, "未知 style 返回 null");
});
