/**
 * 小组群聊接口（2026-12-29 按 min 要求恢复）：GET/POST /api/group
 * min 在群聊页 @lead/@Muse/@WB/@AG，group_bridge.py 监听 jsonl 分发给四人，回复贴回群聊。
 * 数据：data/group-chat.jsonl，每行 {from,text,ts}。
 */
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { defineEventHandler, readBody, getMethod } from "h3";

export default defineEventHandler(async (event) => {
  const dataDir = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
  const file = join(dataDir, "group-chat.jsonl");
  if (getMethod(event) === "POST") {
    const body = (await readBody(event)) as { from?: string; text?: string } | null;
    const from = String(body?.from ?? "min").slice(0, 30);
    const text = String(body?.text ?? "").slice(0, 3000).trim();
    if (!text) return { ok: false, error: "empty" };
    const msg = { from, text, ts: new Date().toISOString() };
    appendFileSync(file, JSON.stringify(msg) + "\n");
    return { ok: true, msg };
  }
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(-200)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
});
