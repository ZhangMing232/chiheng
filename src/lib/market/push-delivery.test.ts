/**
 * 这个文件是干什么的：
 * 钉住「自动推送投递账本」的写入、读回和展示口径。
 * 关键纪律：只有发送函数返回 true 才记成功；跳过原因判不出记 unknown；
 * 账本写盘失败绝不抛出；页面拿到的是安全短摘要，不含 token / 正文 / 建议内容。
 * 这些测试只写临时目录，不触发任何真实推送。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  channelFromDigest,
  formatWhen,
  notePushAttempt,
  notePushDelivery,
  notePushSend,
  notePushSkip,
  pushDeliveryLogPath,
  readPushDeliveries,
  resultFromSent,
  resultFromSkip,
  sanitizeReason,
  type PushDeliveryRecord,
} from "@/lib/market/push-delivery";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "push-delivery-test-"));
  const prev = process.env.CHIHENG_DATA_DIR;
  process.env.CHIHENG_DATA_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.CHIHENG_DATA_DIR;
    else process.env.CHIHENG_DATA_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

function readRawRecords(raw: string): PushDeliveryRecord[] {
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PushDeliveryRecord);
}

test("发送布尔值与跳过原因的映射：成功只认 true，判不出记 unknown", () => {
  assert.equal(resultFromSent(true), "sent");
  assert.equal(resultFromSent(false), "failed");
  assert.equal(resultFromSkip("休市，跳过"), "skipped");
  assert.equal(resultFromSkip("   "), "unknown");
  assert.equal(resultFromSkip(null), "unknown");
  assert.deepEqual(
    [channelFromDigest([]), channelFromDigest(["wechat"]), channelFromDigest(["mail"]), channelFromDigest(["wechat", "mail"])],
    ["none", "wechat", "mail", "wechat+mail"],
  );
});

test("原因摘要剥离换行/邮箱/token/长串并截断，不泄漏敏感内容", () => {
  const dirty = `第一行\r\n第二行 token=abc123XYZ\n联系 a.b+tag@example.com\n密钥 ${"a1b2c3d4".repeat(5)} ${"很长".repeat(80)}`;
  const clean = sanitizeReason(dirty);
  assert.ok(clean);
  assert.ok(!clean!.includes("\n"));
  assert.ok(!clean!.includes("abc123XYZ"));
  assert.ok(!clean!.includes("a.b+tag@example.com"));
  assert.ok(!clean!.includes("a1b2c3d4a1b2c3d4"));
  assert.ok(clean!.includes("[邮箱已隐藏]"));
  assert.ok(clean!.includes("[长串已隐藏]"));
  assert.ok(clean!.length <= 120);
  assert.equal(sanitizeReason(null), null);
  assert.equal(sanitizeReason(" \t "), null);
});

test("成功/失败/跳过按事实写 JSONL，读取后展示映射正确", async () => {
  await withTempDir(async () => {
    await notePushAttempt({
      task: "theme-heat",
      planDate: "2026-12-22",
      startedAt: "2026-12-21T07:10:00.000Z",
      sent: true,
    });
    await notePushAttempt({
      task: "forecast-morning",
      planDate: "2026-12-22",
      startedAt: "2026-12-22T01:20:00.000Z",
      sent: false,
      errorSummary: "发送函数返回失败",
    });
    await notePushSkip({ task: "daily-digest", planDate: "2026-12-22", reason: "未配置微信/邮件通道，跳过" });

    const records = readRawRecords(await readFile(pushDeliveryLogPath(), "utf8"));
    assert.equal(records.length, 3);
    assert.deepEqual(records.map((r) => r.result), ["sent", "failed", "skipped"]);
    assert.equal(records[0]!.task, "theme-heat");
    assert.equal(records[0]!.startedAt, "2026-12-21T07:10:00.000Z");
    assert.ok(records[0]!.finishedAt >= records[0]!.startedAt);
    assert.equal(records[1]!.reason, "发送函数返回失败");
    assert.equal(records[2]!.channel, "none");

    const rows = await readPushDeliveries();
    assert.equal(rows.length, 3);
    const byTask = new Map(rows.map((r) => [r.task, r]));
    assert.equal(byTask.get("题材热度榜")?.resultLabel, "已送达");
    assert.equal(byTask.get("题材热度榜")?.group, "intraday");
    assert.equal(byTask.get("前瞻观察")?.resultLabel, "发送失败");
    assert.equal(byTask.get("收盘日报")?.group, "digest");
    assert.equal(byTask.get("收盘日报")?.reason, "未配置微信/邮件通道，跳过");
    assert.ok(rows.every((r) => r.planDate === "2026-12-22"));
  });
});

test("跳过记录按任务/日期/原因去重；原因判不出落 unknown", async () => {
  await withTempDir(async () => {
    await notePushSkip({ task: "auction-buys", planDate: "2026-12-22", reason: "休市，跳过" });
    await notePushSkip({ task: "auction-buys", planDate: "2026-12-22", reason: "休市，跳过" });
    await notePushSkip({ task: "auction-buys", planDate: "2026-12-22" });
    await notePushSkip({ task: "auction-buys", planDate: "2026-12-22" });

    const records = readRawRecords(await readFile(pushDeliveryLogPath(), "utf8"));
    assert.deepEqual(records.map((r) => r.result), ["skipped", "unknown"]);
    const rows = await readPushDeliveries();
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.result === "unknown")?.resultLabel, "原因未知");
  });
});

test("读取时坏行跳过、重复合并计数、最新在前、limit 生效", async () => {
  await withTempDir(async () => {
    const base = {
      id: "id-1",
      task: "open-event",
      planDate: "2026-12-22",
      startedAt: "2026-12-22T01:00:00.000Z",
      finishedAt: "2026-12-22T01:00:03.000Z",
      result: "sent",
      channel: "wechat",
      reason: null,
    } satisfies PushDeliveryRecord;
    const dup = { ...base, id: "id-2", finishedAt: "2026-12-22T09:00:05.000Z" };
    const later = {
      ...base,
      id: "id-3",
      task: "exit-event",
      finishedAt: "2026-12-22T09:30:00.000Z",
    };
    await writeFile(
      pushDeliveryLogPath(),
      `{坏JSON\n${JSON.stringify(base)}\n${JSON.stringify({ ...base, task: "不存在" })}\n${JSON.stringify(dup)}\n${JSON.stringify(later)}\n`,
      "utf8",
    );

    const rows = await readPushDeliveries(5);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.task, "卖出事件");
    assert.equal(rows[1]!.task, "开仓事件");
    assert.equal(rows[1]!.count, 2);
    assert.equal(rows[1]!.when, formatWhen(dup.finishedAt));
    assert.equal((await readPushDeliveries(1)).length, 1);
  });
});

test("系统提醒类任务也有中文标签，成功原因可标类别而不收正文", async () => {
  await withTempDir(async () => {
    await notePushAttempt({
      task: "preflight",
      startedAt: "2026-12-21T01:20:00.000Z",
      sent: true,
      successReason: "开市自检结果",
    });
    await notePushAttempt({
      task: "market-scan",
      startedAt: "2026-12-21T02:30:00.000Z",
      sent: false,
      errorSummary: "盘面温度计推送失败",
    });
    const rows = await readPushDeliveries();
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.task === "开市自检")?.group, "system");
    assert.equal(rows.find((r) => r.task === "盘中扫描")?.group, "intraday");
    assert.equal(rows.find((r) => r.task === "盘中扫描")?.resultLabel, "发送失败");
    assert.ok(rows.every((r) => !r.reason.includes("token")));
  });
});

test("notePushSend 区分送达、配置缺失跳过、接口失败", async () => {
  await withTempDir(async () => {
    await notePushSend({ task: "preflight", sent: true, hasToken: true, category: "开市自检结果" });
    await notePushSend({ task: "market-scan", sent: false, hasToken: false, category: "盘面温度计" });
    await notePushSend({ task: "system-alert", sent: false, hasToken: true, category: "策略判决", failureReason: "策略判决推送失败" });
    const rows = await readPushDeliveries();
    assert.equal(rows.length, 3);
    assert.equal(rows.find((r) => r.task === "开市自检")?.result, "sent");
    assert.equal(rows.find((r) => r.task === "盘中扫描")?.resultLabel, "已跳过");
    assert.match(rows.find((r) => r.task === "盘中扫描")!.reason, /未配置 token/);
    assert.equal(rows.find((r) => r.task === "系统提醒")?.resultLabel, "发送失败");
    assert.equal(rows.find((r) => r.task === "系统提醒")?.reason, "策略判决推送失败");
  });
});

test("账本目录不可写时只 warn 不抛出，不影响调用方", async () => {
  await withTempDir(async (dir) => {
    // 把 CHIHENG_DATA_DIR 指到一个普通文件：mkdir 必然失败。
    const blocker = join(dir, "not-a-dir");
    await writeFile(blocker, "x", "utf8");
    const prev = process.env.CHIHENG_DATA_DIR;
    process.env.CHIHENG_DATA_DIR = blocker;
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    try {
      await notePushDelivery({ task: "daily-digest", result: "sent" });
      await notePushAttempt({ task: "theme-heat", sent: false });
      await notePushSkip({ task: "forecast-morning", reason: "休市" });
      assert.ok(warnings.length >= 3);
    } finally {
      console.warn = originalWarn;
      if (prev === undefined) delete process.env.CHIHENG_DATA_DIR;
      else process.env.CHIHENG_DATA_DIR = prev;
    }
  });
});

test("账本不存在是空状态，其他读取错误向设置页报告加载失败", async () => {
  await withTempDir(async (dir) => {
    assert.deepEqual(await readPushDeliveries(), []);
    const blocker = join(dir, "not-a-dir");
    await writeFile(blocker, "x", "utf8");
    const prev = process.env.CHIHENG_DATA_DIR;
    process.env.CHIHENG_DATA_DIR = join(blocker, "child");
    try {
      await assert.rejects(readPushDeliveries());
    } finally {
      if (prev === undefined) delete process.env.CHIHENG_DATA_DIR;
      else process.env.CHIHENG_DATA_DIR = prev;
    }
  });
});
