/**
 * 竞价买单推送（2026-11-27）——每天 9:26 竞价审核落盘后，把「今天能真实挂单成交的票」
 * 推到微信。这是把信号送到用户手上的最后一步，必须每天必达。
 *
 * 为什么单独写一个（而不是修 push-decision / review-auction）：
 * - 那两个脚本推送逻辑埋在审核流程里，一旦审核因去重跳过，推送也跟着没了——
 *   2026-11-27 就出现「reviewed.json 有 20 只信号、用户微信一条没收到」的事故。
 * - 本脚本只读已落盘的 reviewed.json，独立判断「今天推没推过」，与审核解耦：
 *   哪怕审核跳过，只要 reviewed.json 是今天的、且今天没推过买单，就补推。
 *
 * 推送内容只含可执行信息：竞价挂单价（能成交）、止损、竞价格、市盈率/题材。
 * 不推盘后理想价、不推封板买不进的票。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/push-buys.ts [--force]
 * 调度：home-server 9:26 后每分钟拉起一次，stamp 防重（每天一条）。
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const FORCE = process.argv.includes("--force");

type Reviewed = {
  date: string;
  signals: {
    id: string; code: string; name: string; strategy: string; leg?: string;
    verdict?: string; auctionPrice?: number | null; auctionGap?: number | null;
    stop?: number | null; target?: number | null; reason?: string;
  }[];
};

async function main() {
  let reviewed: Reviewed;
  try {
    reviewed = JSON.parse(readFileSync("data/signals/reviewed.json", "utf8"));
  } catch {
    console.log("[push-buys] reviewed.json 读不到，跳过");
    return;
  }
  const day = reviewed.date;

  // 独立去重标记：只看「今天买单推没推过」，不看审核跑没跑——审核跳过也要能补推。
  const stamp = join("data", "signals", `buys-pushed-${day}.stamp`);
  if (existsSync(stamp) && !FORCE) {
    console.log("[push-buys] 今天的买单已推过，跳过");
    return;
  }

  // 只有 verdict=ok 且有竞价价 = 9:30 前能真实挂单成交的
  const buys = (reviewed.signals ?? [])
    .filter((s) => s.verdict === "ok" && s.auctionPrice != null && s.auctionPrice > 0);
  if (buys.length === 0) {
    console.log("[push-buys] 今天没有可执行买单");
    return;
  }

  const lines: string[] = [];

  // 昨日自证：读上一交易日的 auction 落档，用今天实时价算表现——
  // 用户最想看到的就是「昨天推的今天赚了多少」，这是建立信任的唯一方式。
  try {
    const { readdirSync } = await import("node:fs");
    const auctionDir = join("data", "signals", "auction");
    const files = readdirSync(auctionDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    const yesterdayFile = files.filter((f) => f.slice(0, 10) < day).slice(-1)[0];
    if (yesterdayFile) {
      const y = JSON.parse(readFileSync(join(auctionDir, yesterdayFile), "utf8")) as {
        date: string; rows: { id: string; name: string; auctionPrice?: number | null }[];
      };
      const uni = JSON.parse(readFileSync("data/universe-cache.json", "utf8")) as {
        payload?: { quotes?: { id: string; price: number }[] };
      };
      const nowPx = new Map((uni.payload?.quotes ?? []).map((q) => [q.id, q.price]));
      const rets: { name: string; ret: number }[] = [];
      for (const r of y.rows) {
        const p0 = r.auctionPrice; const p1 = nowPx.get(r.id);
        if (p0 && p1 && p0 > 0) rets.push({ name: r.name, ret: (p1 / p0 - 1) * 100 });
      }
      if (rets.length) {
        const avg = rets.reduce((s, r) => s + r.ret, 0) / rets.length;
        const win = rets.filter((r) => r.ret > 0).length;
        const best = [...rets].sort((a, b) => b.ret - a.ret).slice(0, 2);
        lines.push(`【昨日自证 · ${y.date} → 今天】`);
        lines.push(`${rets.length} 只竞价买单：平均 ${avg >= 0 ? "+" : ""}${avg.toFixed(2)}% · 胜率 ${Math.round((win / rets.length) * 100)}%`);
        lines.push(`  领涨：${best.map((b) => `${b.name} ${b.ret >= 0 ? "+" : ""}${b.ret.toFixed(1)}%`).join("、")}`);
        lines.push("");
      }
    }
  } catch { /* 自证失败不影响今日买单推送 */ }

  lines.push(`【今日竞价买单 · ${day}】`);
  lines.push(`9:25 竞价出清价落盘、9:26 审核通过——${buys.length} 只可挂单：`);
  lines.push("");
  for (const s of buys.slice(0, 10)) {
    const price = s.auctionPrice!;
    const stop = s.stop ?? +(price * 0.95).toFixed(2);
    const gap = s.auctionGap != null ? `${s.auctionGap > 0 ? "+" : ""}${s.auctionGap.toFixed(2)}%` : "—";
    lines.push(`🟢 ${s.name} ${s.code}`);
    lines.push(`   挂 ${price} | 止损 ${stop} | 竞价 ${gap}`);
  }
  lines.push("");
  lines.push("挂单价=竞价出清价（能成交），不是盘后理想价。9:30 前挂单。");
  lines.push("低估值竞价买单：唯一实盘为正（20笔+3.33pp），但本质银行beta，不承诺超额。");
  lines.push("单笔按自己仓位纪律；跌破止损走。");

  const { sendPushPlus } = await import("../src/lib/market/push.ts");
  const sent = await sendPushPlus(`🟢 今日买单 ${day} · ${buys.length}只`, lines.join("\n"), "txt");
  if (sent) writeFileSync(stamp, new Date().toISOString());
  console.log(`[push-buys] ${buys.length} 只，${sent ? "已推送" : "推送失败"}`);
}

await main();
