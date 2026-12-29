/**
 * 赤轨四人真群聊接口（共享消息流，四人都读同一条流）
 * GET  /api/room            -> { messages, members }（最近 80 条）
 * POST /api/room { from, text } -> 追加消息到共享流（后台群引擎读取并调度成员在群里发言）
 */
import { appendFile, readFile, mkdir } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineEventHandler, readBody, setResponseStatus } from "h3";

const DATA = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
const MSG_FILE = join(DATA, "group-room.jsonl");
const STATUS_FILE = join(DATA, "group-room-members.json");

async function readMsgs() {
  try {
    const raw = await readFile(MSG_FILE, "utf8");
    return raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function readMembers() {
  const def = {
    lead: { status: "online", note: "平级成员" },
    Muse: { status: "online", note: "平级成员" },
    WB: { status: "online", note: "平级成员" },
    AG: { status: "online", note: "平级成员" },
  };
  try {
    if (existsSync(STATUS_FILE)) return { ...def, ...JSON.parse(readFileSync(STATUS_FILE, "utf8")) };
  } catch { /* ignore */ }
  return def;
}

export default defineEventHandler(async (event) => {
  const method = (event.req.method ?? "GET").toUpperCase();
  await mkdir(dirname(MSG_FILE), { recursive: true });

  if (method === "GET") {
    const msgs = await readMsgs();
    return { messages: msgs.slice(-80), members: readMembers() };
  }

  if (method === "POST") {
    const body = (await readBody(event)) as { from?: unknown; text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim().slice(0, 3000) : "";
    const from = typeof body?.from === "string" && body.from.trim() ? body.from.trim().slice(0, 20) : "min";
    if (!text) {
      setResponseStatus(event, 400);
      return { error: "消息不能为空" };
    }
    const msg = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, from, text, ts: new Date().toISOString() };
    await appendFile(MSG_FILE, JSON.stringify(msg) + "\n", "utf8");
    return { ok: true, msg };
  }

  setResponseStatus(event, 405);
  return { error: "Method Not Allowed" };
});
