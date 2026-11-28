/**
 * 指数收盘序列刷新（2026-11-28）——修 index-closes.json 停更10天的假新鲜缺口。
 *
 * 影响链：index-closes.json → regime-thermometer(温度计) → strategy-router(决策)
 *   → daily-signal-gate(判决) → 页面/推送。数据停更 = 温度计用10天前的行情判牛熊，
 *   决策引擎整个输入就是假的。resume-progress 是唯一写入方但会静默失败，
 *   所以单独建一个必跑的刷新脚本（收盘后，腾讯指数接口，追加去重）。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/refresh-index-closes.ts [--force]
 * 输出：更新 data/index-closes.json（去重追加）
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const OUT = join("data", "index-closes.json");
const IDX_URL = "https://web.sqt.gtimg.cn/utf8/q=sh000300";

async function main() {
  const FORCE = process.argv.includes("--force");
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  let closes: { date: string; close: number }[] = [];
  try {
    closes = JSON.parse(readFileSync(OUT, "utf8")) as { date: string; close: number }[];
    if (!Array.isArray(closes) || closes.length === 0) closes = [];
  } catch {
    closes = [];
  }
  const lastDate = closes.length ? closes[closes.length - 1].date : "";
  if (!FORCE && lastDate === today) {
    console.log(`[idx-closes] ${today} 已有当日收盘，跳过`);
    return;
  }

  const got = await fetch(IDX_URL).catch(() => null);
  if (!got || !got.ok) { console.log("[idx-closes] 腾讯指数拉取失败"); process.exitCode = 1; return; }
  const text = await got.text();
  // v_sh000300="1~沪深300~000300~4063.06(现价)~3900.55(昨收)~3909.08(今开)~...~20261127161409(时间)~..."
  const m = text.match(/v_sh000300="([^"]+)"/);
  if (!m) { console.log("[idx-closes] 响应解析失败"); process.exitCode = 1; return; }
  const parts = m[1].split("~");
  const price = parseFloat(parts[3]);
  const stamp = parts[30] ?? ""; // yyyymmddHHMMSS
  if (!(price > 0) || stamp.length < 8) { console.log("[idx-closes] 字段缺失"); process.exitCode = 1; return; }
  const date = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
  // 只信收盘后的价格作为当日收盘（15:00 后时间戳才写；盘中调用不写，避免拿现价冒充收盘）
  const hhmm = stamp.slice(8, 12);
  if (hhmm < "1500") {
    console.log(`[idx-closes] 数据时间 ${stamp.slice(8)} 未收盘，不写当日（防拿现价冒充收盘价）`);
    return;
  }
  // 追加或更新当日
  if (closes.length && closes[closes.length - 1].date === date) {
    closes[closes.length - 1].close = price;
  } else if (date > lastDate) {
    closes.push({ date, close: price });
  } else {
    console.log(`[idx-closes] 拉到日期 ${date} 不新于已有 ${lastDate}，不写`);
    return;
  }
  // 只保留 500 天
  closes = closes.slice(-500);
  writeFileSync(OUT, JSON.stringify(closes));
  console.log(`[idx-closes] 已刷新到 ${date} 收盘 ${price}（共 ${closes.length} 天）`);
}

await main();
