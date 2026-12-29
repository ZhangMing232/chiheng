/**
 * 赤轨原生 · ETF 趋势轮动信号与跟踪（替代外部 Python 爬虫版，统一走赤轨行情域与微信推送）
 *
 * 规则（AG C5-14，次日开盘成交 o2o 复核 t=2.24 年化~21%）：
 * - 标的池 17 只主流宽基/行业/避险 ETF
 * - 资格：收盘价 > MA200
 * - 排名：score = mom25 / vol20（25日动量 ÷ 20日年化波动率）
 * - 缓冲：最多 3 只，原持仓排名 ≤5 优先留仓
 * - 权重：1/vol20 归一化 × 总仓位暴露 min(1, 0.14/portVol)
 * - 纪律（用户拍板：符合预期继续，不符合就否决）：
 *   跟踪最大回撤 ≥ 18% 或 结算满 30 交易日累计净值 < -5% → 自动停用买入建议并微信告警。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { sendPushPlus } from "@/lib/market/push";

const ETF_POOL: { id: string; name: string }[] = [
  { id: "sh510300", name: "沪深300ETF" }, { id: "sh510500", name: "中证500ETF" },
  { id: "sz159915", name: "创业板ETF" }, { id: "sh588000", name: "科创50ETF" },
  { id: "sh512100", name: "中证1000ETF" }, { id: "sh512880", name: "证券ETF" },
  { id: "sh512800", name: "银行ETF" }, { id: "sh515030", name: "新能源车ETF" },
  { id: "sh512170", name: "医疗ETF" }, { id: "sh512010", name: "医药ETF" },
  { id: "sh512690", name: "酒ETF" }, { id: "sz159928", name: "消费ETF" },
  { id: "sz159995", name: "芯片ETF" }, { id: "sh515220", name: "煤炭ETF" },
  { id: "sh512660", name: "军工ETF" }, { id: "sh518880", name: "黄金ETF" },
  { id: "sh513100", name: "纳指ETF" },
];

const NAMES = Object.fromEntries(ETF_POOL.map((x) => [x.id, x.name]));
type Bar = { date: string; o: number; c: number };
type Track = {
  nav: number; peak: number; weights: Record<string, number>;
  nextW: Record<string, number>; nextSigDay: string;
  navDays: { date: string; nav: number }[]; status: "active" | "rejected"; startedAt: string;
};
const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const TRACK_FILE = `${DATA}/etf-rotation-native-track.json`;
const REPORT_MD = "design/赤轨每日信号-ETF轮动.md";

const KLINE_HEADERS = { "User-Agent": "Mozilla/5.0", Referer: "https://gu.qq.com/" };

async function loadDaily(id: string): Promise<Bar[]> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${id},day,,,320`;
  const res = await fetch(url, { headers: KLINE_HEADERS, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`${id} HTTP ${res.status}`);
  const body = (await res.json()) as { data?: Record<string, { day?: string[][] }> };
  const rows = body.data?.[id]?.day ?? [];
  return rows.map((r) => ({ date: r[0]!, o: Number(r[1]), c: Number(r[2]) })).filter((b) => b.o > 0 && b.c > 0);
}

function stdVol(closes: number[]): number {
  if (closes.length < 20) return 0;
  const rs: number[] = [];
  for (let i = 1; i < closes.length; i++) rs.push(closes[i]! / closes[i - 1]! - 1);
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / (rs.length - 1) * 252);
}


// 可交易性过滤（2026-12-29 四人共识，Muse落地）：停牌/无量/低流动性/高溢价一律剔除，顺延替补
type Quote = { volume: number; amountWan: number; bid: number; ask: number; premiumPct: number | null };
async function loadQuotes(ids: string[]): Promise<Record<string, Quote>> {
  const out: Record<string, Quote> = {};
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${ids.join(",")}`, { headers: KLINE_HEADERS, signal: AbortSignal.timeout(12_000) });
    const text = new TextDecoder("gbk").decode(await res.arrayBuffer());
    for (const line of text.split(";")) {
      const m = line.match(/v_(\w+)="([^"]*)"/);
      if (!m) continue;
      const f = m[2]!.split("~");
      const premium = Number(f[77]);
      out[m[1]!] = { volume: Number(f[36]) || 0, amountWan: Number(f[37]) || 0, bid: Number(f[9]) || 0, ask: Number(f[19]) || 0, premiumPct: Number.isFinite(premium) && f[77] !== "" ? premium : null };
    }
  } catch { /* 行情失败时不误杀，靠K线资格 */ }
  return out;
}
function tradable(q: Quote | undefined): string | null {
  if (!q) return null;
  if (q.volume <= 0 || q.bid <= 0 || q.ask <= 0) return "停牌或无买卖盘";
  if (q.amountWan < 500) return `流动性不足(成交额${Math.round(q.amountWan)}万<500万)`;
  if (q.premiumPct != null && Math.abs(q.premiumPct) > 3) return `溢价${q.premiumPct.toFixed(2)}%超3%`;
  return null;
}

export async function computeRotation() {
  const raw = await Promise.all(ETF_POOL.map(async (e) => ({ id: e.id, bars: await loadDaily(e.id) })));
  const byId: Record<string, Bar[]> = {};
  for (const r of raw) if (r.bars.length >= 205) byId[r.id] = r.bars;
  const ids = Object.keys(byId);
  const days = byId["sh510300"]!.map((b) => b.date);
  const idxOf = (id: string, date: string) => byId[id]!.findIndex((b) => b.date === date);
  const t = days.length - 1;

  type Q = { id: string; close: number; score: number; mom25: number; vol20: number };
  const qs: Q[] = [];
  for (const id of ids) {
    const arr = byId[id]!;
    const i = arr.findIndex((b) => b.date === days[t]);
    if (i < 200) continue;
    const cur = arr[i]!.c;
    const ma200 = arr.slice(i - 199, i + 1).reduce((a, b) => a + b.c, 0) / 200;
    const v20 = stdVol(arr.slice(i - 20, i + 1).map((b) => b.c));
    const mom = cur / arr[i - 25]!.c - 1;
    if (cur > ma200 && v20 > 0) qs.push({ id, close: cur, score: mom / v20, mom25: mom * 100, vol20: v20 * 100 });
  }
  qs.sort((a, b) => b.score - a.score);
  const quotes = await loadQuotes(ids);
  const excluded: string[] = [];
  for (let i = qs.length - 1; i >= 0; i--) {
    const why = tradable(quotes[qs[i]!.id]);
    if (why) { excluded.push(`${NAMES[qs[i]!.id]}(${qs[i]!.id}) ${why}`); qs.splice(i, 1); }
  }

  const track: Track = existsSync(TRACK_FILE)
    ? JSON.parse(readFileSync(TRACK_FILE, "utf8"))
    : { nav: 1, peak: 1, weights: {}, nextW: {}, nextSigDay: "", navDays: [], status: "active", startedAt: days[t]! };

  // 结算：若出现晚于 nextSigDay 的完整新交易日（即执行调仓的那一天），按「前收盘->开盘(旧仓) + 开盘->收盘(新仓) - 换手成本」计净值
  const d0 = days[t - 1]!, d1 = days[t]!;
  const hm = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(11, 16);
  const todayCN = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const barComplete = hm >= "15:05" || d1 < todayCN;

  if (track.nextSigDay && track.nextSigDay < d1 && barComplete && track.navDays[track.navDays.length - 1]?.date !== d1) {
    const findBar = (id: string, date: string) => byId[id]?.find((b) => b.date === date);
    let overnight = 0;
    for (const [c, w] of Object.entries(track.weights)) {
      const b0 = findBar(c, track.nextSigDay), b1 = findBar(c, d1);
      if (b0 && b1) overnight += w * (b1.o / b0.c - 1);
    }
    const newW = track.nextW;
    const turnover = new Set([...Object.keys(track.weights), ...Object.keys(newW)]).size
      ? [...new Set([...Object.keys(track.weights), ...Object.keys(newW)])].reduce((s, c) => s + Math.abs((newW[c] ?? 0) - (track.weights[c] ?? 0)), 0)
      : 0;
    let intraday = 0;
    for (const [c, w] of Object.entries(newW)) {
      const b1 = findBar(c, d1);
      if (b1) intraday += w * (b1.c / b1.o - 1);
    }
    track.nav = Math.round(track.nav * (1 + overnight + intraday - turnover * 0.001) * 1e6) / 1e6;
    track.weights = { ...newW };
    track.navDays.push({ date: d1, nav: track.nav });
    track.peak = Math.max(track.peak, track.nav);
  }

  // 目标持仓（缓冲 keep<=5，取 3）
  const rankMap = new Map(qs.map((q, i) => [q.id, i + 1]));
  const heldIds = Object.keys(track.weights);
  const sel: string[] = [];
  for (const c of heldIds) if ((rankMap.get(c) ?? 999) <= 5) sel.push(c);
  for (const q of qs) {
    if (sel.length >= 3) break;
    if (!sel.includes(q.id)) sel.push(q.id);
  }
  const inv: Record<string, number> = {};
  for (const c of sel) {
    const v = qs.find((q) => q.id === c)!.vol20 / 100;
    inv[c] = 1 / v;
  }
  const sumInv = Object.values(inv).reduce((a, b) => a + b, 0) || 1;
  const w: Record<string, number> = {};
  for (const c of sel) w[c] = inv[c]! / sumInv;

  // 组合波动（协方差近似）
  let pv = 0;
  const scodes = [...sel];
  for (const ci of scodes) {
    for (const cj of scodes) {
      const r1: number[] = [], r2: number[] = [];
      for (let k = t - 19; k <= t; k++) {
        const i1 = idxOf(ci, days[k]!), i0 = idxOf(ci, days[k - 1]!), j1 = idxOf(cj, days[k]!), j0 = idxOf(cj, days[k - 1]!);
        const a1 = byId[ci]![i1], a0 = byId[ci]![i0], b1 = byId[cj]![j1], b0 = byId[cj]![j0];
        if (a1 && a0 && b1 && b0) { r1.push(a1.c / a0.c - 1); r2.push(b1.c / b0.c - 1); }
      }
      if (r1.length >= 15) {
        const m1 = r1.reduce((a, b) => a + b, 0) / r1.length, m2 = r2.reduce((a, b) => a + b, 0) / r2.length;
        const cov = r1.reduce((s, x, idx) => s + (x - m1) * (r2[idx]! - m2), 0) / (r1.length - 1) * 252;
        pv += w[ci]! * w[cj]! * cov;
      }
    }
  }
  const portVol = Math.sqrt(Math.max(0, pv));
  const exposure = portVol > 0 ? Math.min(1, 0.14 / portVol) : 1;
  const targetW: Record<string, number> = {};
  for (const c of sel) targetW[c] = Math.round(w[c]! * exposure * 1000) / 1000;

  track.nextW = targetW;
  track.nextSigDay = days[t]!;
  const mdd = ((track.peak - track.nav) / track.peak) * 100;
  const totRet = (track.nav - 1) * 100;
  const n = track.navDays.length;
  if (mdd >= 18 || (n >= 30 && totRet < -5)) {
    track.status = "rejected";
  }
  writeFileSync(TRACK_FILE, JSON.stringify(track, null, 2));

  const lines: string[] = [];
  lines.push(`# 赤轨每日信号 · ETF 趋势轮动（信号日 ${days[t]}）`);
  lines.push("");
  if (track.status === "active") {
    lines.push(`**状态：继续执行（模型跟踪净值 ${track.nav.toFixed(4)}，累计 ${totRet >= 0 ? "+" : ""}${totRet.toFixed(2)}%，最大回撤 -${mdd.toFixed(2)}%）**`);
    lines.push("");
    lines.push(`**建议总仓位：${Math.round(exposure * 100)}%**（其余 ${(100 - Math.round(exposure * 100)).toFixed(0)}% 留现金）`);
    for (const c of Object.keys(targetW).sort((a, b) => targetW[b]! - targetW[a]!)) {
      const p = qs.find((q) => q.id === c)?.close ?? byId[c]![byId[c]!.length - 1]!.c;
      lines.push(`- **${NAMES[c]}（${c}）**：${Math.round(targetW[c]! * 100)}% 仓位（参考收盘 ${p}）`);
    }
    lines.push("");
    lines.push("操作：开盘附近按上述比例建仓或调仓；持仓在 Top5 内模型会自动缓冲少动。");
    if (excluded.length) lines.push(`可交易性过滤剔除：${excluded.join("；")}`);
  } else {
    lines.push(`**【已否决停用】模型跟踪最大回撤 ${mdd.toFixed(1)}%（超18%）或满30日亏损超5%，本策略自动停止给出买入信号。**`);
  }

  const md = lines.join("\n") + "\n";
  writeFileSync(REPORT_MD, md, "utf8");
  writeFileSync(`${DATA}/etf-rotation-report.txt`, md.replace(/^#.*\n\n/, ""), "utf8");
  return { md, status: track.status, targetW, nav: track.nav, totRet, mdd };
}

async function main() {
  const { md, status } = await computeRotation();
  console.log(md);
  const pushFlag = process.argv.includes("--push") || process.env.PUSH_ETF === "1";
  if (pushFlag) {
    // 跨重启去重：用 .stamp 记录「信号日 + 推送时段」
    const sigDay = md.split("（信号日 ")[1]?.split("）")[0] ?? "";
    const mode = process.argv.includes("--am") ? "am" : "pm";
    const stampFile = `${DATA}/etf-rotation-push-${sigDay}-${mode}.stamp`;
    if (!existsSync(stampFile)) {
      const ok = await sendPushPlus(`赤轨买卖单（ETF轮动）${status === "active" ? "" : "【策略已否决停用】"}`, md, "txt");
      if (ok) writeFileSync(stampFile, new Date().toISOString());
    }
  }
}

if (process.argv[1]?.endsWith("etf-rotation-native.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
