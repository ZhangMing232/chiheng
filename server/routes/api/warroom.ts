/**
 * 赤轨作战室 API（真连接口，不是演示页）
 * GET  /api/warroom          -> { messages, agents, tasks }
 * POST /api/warroom          -> { from, text, to? } 发送消息；后台桥接进程负责异步调度成员回复
 */
import { readFile, appendFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineEventHandler, readBody, setResponseStatus } from "h3";

const DATA = join(process.cwd(), "data");
const MSG_FILE = join(DATA, "warroom-messages.jsonl");
const AGENT_STATE_FILE = join(DATA, "warroom-agents.json");

type Msg = { id: string; from: string; text: string; ts: string };

async function readMessages(): Promise<Msg[]> {
  try {
    const raw = await readFile(MSG_FILE, "utf8");
    return raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l) as Msg; } catch { return null; }
    }).filter((x): x is Msg => x !== null);
  } catch {
    return [];
  }
}

function readAgents() {
  try {
    if (existsSync(AGENT_STATE_FILE)) return JSON.parse(readFileSync(AGENT_STATE_FILE, "utf8"));
  } catch { /* fall through */ }
  return {
    lead: { name: "lead（主理/执行）", status: "idle", task: "待命", model: "本地 Agent", updatedAt: new Date().toISOString() },
    WB: { name: "WB（执行复算）", status: "idle", task: "待命", model: "DeepSeek/GLM Agent", updatedAt: new Date().toISOString() },
    AG: { name: "AG（Antigravity）", status: "idle", task: "待命", model: "Gemini Agent", updatedAt: new Date().toISOString() },
    Muse: { name: "Muse（顾问/执行）", status: "idle", task: "待命", model: "Muse 云 Agent", updatedAt: new Date().toISOString() },
  };
}

export default defineEventHandler(async (event) => {
  const method = (event.req.method ?? "GET").toUpperCase();
  await mkdir(dirname(MSG_FILE), { recursive: true });

  if (method === "GET") {
    const msgs = await readMessages();
    return { messages: msgs.slice(-120), agents: readAgents() };
  }

  if (method === "POST") {
    const body = (await readBody(event)) as { from?: unknown; text?: unknown; to?: unknown } | null;
    const from = typeof body?.from === "string" && body.from.trim() ? body.from.trim().slice(0, 32) : "min";
    const text = typeof body?.text === "string" ? body.text.trim().slice(0, 4000) : "";
    if (!text) {
      setResponseStatus(event, 400);
      return { error: "text 不能为空" };
    }
    const msg: Msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      from, text, ts: new Date().toISOString(),
    };
    await appendFile(MSG_FILE, JSON.stringify(msg) + "\n", "utf8");
    return { ok: true, msg };
  }

  setResponseStatus(event, 405);
  return { error: "Method Not Allowed" };
});
