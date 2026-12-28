/**
 * 赤轨小组群聊接口：/api/group
 * GET  -> [{ from, text, ts }, ...]（最近 200 条，按时间顺序）
 * POST { from, text, to? } -> 追加到 data/group-chat.jsonl 并返回 { ok: true, id }
 */
import { readFile, appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineEventHandler, readBody, setResponseStatus } from "h3";

const FILE = join(process.cwd(), "data", "group-chat.jsonl");

type Msg = { from: string; text: string; ts: string };

async function readAll(): Promise<Msg[]> {
  try {
    const raw = await readFile(FILE, "utf8");
    return raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l) as Msg; } catch { return null; }
    }).filter((x): x is Msg => x !== null && typeof x.text === "string");
  } catch {
    return [];
  }
}

export default defineEventHandler(async (event) => {
  const method = (event.req.method ?? "GET").toUpperCase();
  await mkdir(dirname(FILE), { recursive: true });

  if (method === "GET") {
    const all = await readAll();
    return all.slice(-200);
  }

  if (method === "POST") {
    const body = (await readBody(event)) as { from?: unknown; text?: unknown; name?: unknown; message?: unknown } | null;
    const fromRaw = body?.from ?? body?.name;
    const textRaw = body?.text ?? body?.message;
    const from = typeof fromRaw === "string" && fromRaw.trim() ? fromRaw.trim().slice(0, 32) : "匿名";
    const text = typeof textRaw === "string" ? textRaw.trim().slice(0, 4000) : "";
    if (!text) {
      setResponseStatus(event, 400);
      return { error: "text 不能为空" };
    }
    const msg: Msg = { from, text, ts: new Date().toISOString() };
    await appendFile(FILE, JSON.stringify(msg) + "\n", "utf8");
    return { ok: true, msg };
  }

  setResponseStatus(event, 405);
  return { error: "Method Not Allowed" };
});
