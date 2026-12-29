import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { defineEventHandler } from "h3";

// 状态卡数据源：任务文件（在做/卡住）+ git 最近提交（已做，自动）+ 群聊成员忙闲（自动）
export default defineEventHandler(async () => {
  const dataDir = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
  let base: { updatedAt?: string; members?: Record<string, unknown>[] } = { members: [] };
  const p = join(dataDir, "team-tasks.json");
  if (existsSync(p)) { try { base = JSON.parse(readFileSync(p, "utf8")); } catch { /* ignore */ } }
  let commits: string[] = [];
  try {
    commits = execSync("git log -5 --pretty=format:'%h %s'", { cwd: process.cwd(), timeout: 5000 }).toString().split("\n").filter(Boolean);
  } catch { /* ignore */ }
  let busy: Record<string, { status?: string }> = {};
  const mp = join(dataDir, "group-room-members.json");
  if (existsSync(mp)) { try { busy = JSON.parse(readFileSync(mp, "utf8")); } catch { /* ignore */ } }
  const members = (base.members ?? []).map((m) => {
    const key = String(m.key ?? "");
    const live = busy[key]?.status === "busy" ? "working" : m.status;
    return { ...m, status: live };
  });
  return { updatedAt: new Date().toISOString(), members, recentCommits: commits };
});
