import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { defineEventHandler } from "h3";

export default defineEventHandler(async () => {
  const dataDir = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
  const p = join(dataDir, "team-tasks.json");
  if (!existsSync(p)) return { members: [] };
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return { members: [] }; }
});
