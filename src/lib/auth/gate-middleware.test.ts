/**
 * 这个文件是干什么的：
 * 钉住访问口令闸的几道加固（2026-12-16）：防爆破、恒时比较、回环精确匹配、cookie 放行。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import gateMiddleware from "../../../server/middleware/gate.ts";

type GateEvent = {
  url: URL;
  req: { method: string; headers: Headers; text?: () => Promise<string> };
  node?: { req?: { socket?: { remoteAddress?: string } } };
};

function ev(
  path: string,
  opts: { ip?: string; cf?: string; method?: string; body?: string; cookie?: string } = {},
): GateEvent {
  const headers = new Headers();
  if (opts.cf) headers.set("cf-connecting-ip", opts.cf);
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const method = opts.method ?? "GET";
  const req: GateEvent["req"] = { method, headers };
  if (opts.body != null) req.text = async () => opts.body!;
  return { url: new URL(`https://meanwhy.top${path}`), req, node: { req: { socket: { remoteAddress: opts.ip ?? "1.2.3.4" } } } };
}

const ok = async () => new Response("ok", { status: 200 });
const withPass = async (pass: string | undefined, fn: () => Promise<void>) => {
  const prev = process.env.CHIHENG_GATE_PASS;
  if (pass === undefined) delete process.env.CHIHENG_GATE_PASS;
  else process.env.CHIHENG_GATE_PASS = pass;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.CHIHENG_GATE_PASS;
    else process.env.CHIHENG_GATE_PASS = prev;
  }
};

test("未设口令：闸门不启用，直接放行", async () => {
  await withPass(undefined, async () => {
    const res = (await gateMiddleware(ev("/", { cf: "8.8.8.8" }) as never, ok)) as Response;
    assert.equal(res.status, 200);
  });
});

test("回环豁免必须精确匹配：伪造以 127.0.0.1 结尾的地址不再被当成回环", async () => {
  await withPass("s3cret", async () => {
    const local = (await gateMiddleware(ev("/", { ip: "127.0.0.1" }) as never, ok)) as Response;
    assert.equal(await local.text(), "ok", "真实回环放行");
    const spoof = (await gateMiddleware(ev("/", { cf: "evil127.0.0.1" }) as never, ok)) as Response;
    assert.equal(spoof.status, 200);
    assert.match(await spoof.text(), /访问口令/, "伪造地址应看到登录页，不能放行");
  });
});

test("防爆破：同一 IP 连续输错 10 次后，第 11 次返回 429，正确口令也先被拦", async () => {
  await withPass("s3cret", async () => {
    const ip = "9.9.9.1";
    for (let i = 0; i < 10; i += 1) {
      const res = (await gateMiddleware(ev("/__gate", { cf: ip, method: "POST", body: "pass=wrong" }) as never, ok)) as Response;
      assert.equal(res.status, 401, `第 ${i + 1} 次失败应返回 401`);
    }
    const blocked = (await gateMiddleware(ev("/__gate", { cf: ip, method: "POST", body: "pass=s3cret" }) as never, ok)) as Response;
    assert.equal(blocked.status, 429, "超过失败上限后应被限流");
    assert.match(await blocked.text(), /尝试次数过多/);
  });
});

test("口令正确：下发 cookie，带 cookie 的后续请求放行；cookie 无效仍拦", async () => {
  await withPass("s3cret", async () => {
    const ip = "9.9.9.2";
    const login = (await gateMiddleware(ev("/__gate", { cf: ip, method: "POST", body: "pass=s3cret" }) as never, ok)) as Response;
    assert.equal(login.status, 302);
    const setCookie = login.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /chiheng_gate=\d+\.[0-9a-f]{64}/);
    const cookie = setCookie.split(";")[0]!;

    const passed = (await gateMiddleware(ev("/today", { cf: ip, cookie }) as never, ok)) as Response;
    assert.equal(await passed.text(), "ok", "有效 cookie 放行");

    const bad = (await gateMiddleware(ev("/today", { cf: ip, cookie: "chiheng_gate=1.deadbeef" }) as never, ok)) as Response;
    assert.match(await bad.text(), /访问口令/, "伪造 cookie 应回登录页");
  });
});
