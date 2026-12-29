/**
 * 赤轨今日页统一问答接口：POST /api/ask { text } -> { reply }
 * 通过本机 bridge 文件队列转给唯一问答执行进程处理（10~120 秒内同步返回结果），不单独维护多套路由/进程。
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineEventHandler, readBody, setResponseStatus } from "h3";

const QUEUE = join(process.cwd(), "data", "ask-queue.jsonl");

export default defineEventHandler(async (event) => {
  const method = (event.req.method ?? "POST").toUpperCase();
  if (method !== "POST") {
    setResponseStatus(event, 405);
    return { error: "Method Not Allowed" };
  }
  const body = (await readBody(event)) as { text?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim().slice(0, 2000) : "";
  if (!text) {
    setResponseStatus(event, 400);
    return { error: "请输入问题" };
  }
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await appendFile(QUEUE, JSON.stringify({ id, text, ts: Date.now() }) + "\n", "utf8");

  // 轮询等待处理结果（最多 90 秒）
  const resultFile = join(process.cwd(), "data", `ask-result-${id}.json`);
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    try {
      const raw = await readFile(resultFile, "utf8");
      return JSON.parse(raw);
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { reply: "处理时间较长（超过 90 秒），请稍后再问一次，或先按今日买卖指令操作。" };
});
