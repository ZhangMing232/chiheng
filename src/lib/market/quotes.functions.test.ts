/**
 * 这个文件是干什么的：
 * 钉住 loadKline 的复权口径——账本/结算只能用不复权 day，不能用前复权 qfqday。
 *
 * 为什么值得单测：loadKline 以前写的是 `node?.qfqday ?? node?.day`，一旦上游把
 * qfqday 也返回就会静默切到复权价，除权日会被误判成跌停/止损（见 quotes.functions.ts 函数头）。
 * 这里用假 fetch 把「同时返回 day 与 qfqday」「只返回 qfqday」两种响应钉死。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadKline } from "@/lib/market/quotes.functions";

type FetchOrig = typeof globalThis.fetch;

async function withMockFetch<T>(payload: unknown, fn: () => Promise<T>): Promise<T> {
  const orig: FetchOrig = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as FetchOrig;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

test("loadKline：同时返回 day 与 qfqday 时只取不复权 day", async () => {
  // 两个 id 都合法且不同，避免命中模块内 klineCache
  const payload = {
    data: {
      sh600101: {
        day: [["2026-12-15", "10.00", "10.50", "10.60", "9.90", "1000"]],
        qfqday: [["2026-12-15", "5.00", "5.25", "5.30", "4.95", "1000"]],
      },
    },
  };
  const { bars } = await withMockFetch(payload, () => loadKline("sh600101"));
  assert.equal(bars.length, 1);
  assert.equal(bars[0].c, 10.5, "收盘价必须取 day 的 10.50（不复权），不能取 qfqday 的 5.25");
  assert.equal(bars[0].o, 10);
});

test("loadKline：只返回 qfqday 时拒绝使用并抛错，不静默用复权价", async () => {
  const payload = {
    data: {
      sh600102: {
        qfqday: [["2026-12-15", "5.00", "5.25", "5.30", "4.95", "1000"]],
      },
    },
  };
  await withMockFetch(payload, async () => {
    await assert.rejects(() => loadKline("sh600102"), /前复权/);
  });
});
