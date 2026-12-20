/**
 * KDJ/MACD 特征工程搜索（预登记：design/KDJ-MACD-信号搜索-预登记.md 的延伸）。
 *
 * 不再只扫单点事件（金叉/拐头），而是把每天 KDJ/MACD 的**状态组合**编码成特征，
 * 在训练期找"哪些状态组合下买入有正超额"，再到样本外一次性验证。
 *
 * 严格：as-of 收盘算特征，次日开盘买，持有10日，减沪深300同期，训练/样本外切分。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { kdj, macd, type Bar } from "@/lib/market/kdj-macd";

const KLINE_DIR = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const CAP = "data/backtest/cap.json";
const SAMPLE = Number(process.env.FEAT_SAMPLE ?? 1200);
const HOLD = 10;

const braw = JSON.parse(readFileSync(BENCH, "utf8"));
const br = (Array.isArray(braw) ? braw : braw.rows ?? braw.bars ?? []) as Bar[];
const bc = new Map(br.map((b) => [b.date.slice(0, 10), b.c]));
const bret = (a: string, b: string) => { const x = bc.get(a), y = bc.get(b); return x && y ? y / x - 1 : 0; };
const capFile = JSON.parse(readFileSync(CAP, "utf8")) as Record<string, number>;

// 特征编码：把某天的 KDJ/MACD 状态编成字符串 key
function feature(k: any, m: any, kp: any, mp: any): string {
  const jZone = k.j < 20 ? "J超卖" : k.j < 50 ? "J低" : k.j < 80 ? "J中" : "J高";
  const kdRel = k.j > k.k && k.j > k.d ? "J上" : k.j < k.k && k.j < k.d ? "J下" : "J中位";
  const jDir = k.j > kp.j ? "J升" : "J降";
  const difZone = m.dif > 0 ? "DIF正" : "DIF负";
  const deaRel = m.dif > m.dea ? "DIF>DEA" : "DIF<DEA";
  const hist = m.hist > 0 ? "红柱" : "绿柱";
  const histDir = m.hist > mp.hist ? "柱增" : "柱缩";
  return [jZone, kdRel, jDir, difZone, deaRel, hist, histDir].join("|");
}

type Row = { date: string; ret: number; ex: number; feat: string };
const rows: Row[] = [];
const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
const step = Math.max(1, Math.floor(files.length / SAMPLE));
const chosen = files.filter((_, i) => i % step === 0).slice(0, SAMPLE);
console.log(`扫描 ${chosen.length} 只票…`);

for (const f of chosen) {
  const id = f.replace(".json", "");
  if ((capFile[id] ?? 0) < 40) continue;
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as any;
  const arr = (Array.isArray(raw) ? raw : raw.rows ?? raw.bars ?? []) as Bar[];
  const bars = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ ...b, date: b.date.slice(0, 10) }));
  if (bars.length < 120) continue;
  const K = kdj(bars), M = macd(bars);
  for (let i = 30; i < bars.length - HOLD; i++) {
    const k = K[i], kp = K[i - 1], m = M[i], mp = M[i - 1];
    if (!k || !kp || !m || !mp) continue;
    const buyIdx = i + 1;
    const buy = bars[buyIdx].o;
    if (!(buy >= 4)) continue;
    const feat = feature(k, m, kp, mp);
    const exitIdx = buyIdx + HOLD - 1;
    if (exitIdx >= bars.length) continue;
    const ret = bars[exitIdx].c / buy - 1;
    const ex = ret - bret(bars[buyIdx].date, bars[exitIdx].date);
    rows.push({ date: bars[buyIdx].date, ret, ex, feat });
  }
}

const split = [...new Set(rows.map((r) => r.date))].sort()[Math.floor([...new Set(rows.map((r) => r.date))].sort().length * 0.6)] ?? "";
function clusterT(rs: Row[]): number {
  const byday = new Map<string, number[]>();
  for (const r of rs) { if (!byday.has(r.date)) byday.set(r.date, []); byday.get(r.date)!.push(r.ex); }
  const ms = [...byday.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const m = ms.reduce((a, b) => a + b, 0) / ms.length;
  const sd = ms.length > 1 ? Math.sqrt(ms.reduce((a, b) => a + (b - m) ** 2, 0) / (ms.length - 1)) : 1;
  return sd > 0 ? m / (sd / Math.sqrt(ms.length)) : 0;
}
function stat(rs: Row[]) {
  return { n: rs.length, ex: rs.length ? rs.reduce((a, b) => a + b.ex, 0) / rs.length * 100 : 0, t: rs.length > 20 ? clusterT(rs) : 0 };
}

// 训练期找候选：n>=100 且 t>=2 且 超额>0
const train = rows.filter((r) => r.date < split);
const oos = rows.filter((r) => r.date >= split);
const featStats = new Map<string, { tr: ReturnType<typeof stat>; oos: ReturnType<typeof stat> }>();
for (const feat of new Set(rows.map((r) => r.feat))) {
  const tr = stat(train.filter((r) => r.feat === feat));
  const os = stat(oos.filter((r) => r.feat === feat));
  featStats.set(feat, { tr, oos: os });
}
const candidates = [...featStats.entries()]
  .filter(([_, v]) => v.tr.n >= 100 && v.tr.t >= 2 && v.tr.ex > 0)
  .sort((a, b) => b[1].tr.t - a[1].tr.t);

console.log(`\n切分点 ${split}；训练期候选（n>=100 且 t>=2 且 超额>0）：${candidates.length} 个`);
console.log("\n特征组合".padEnd(62) + "训练n/超额/t".padEnd(22) + "样本外n/超额/t");
for (const [feat, v] of candidates.slice(0, 20)) {
  console.log(feat.padEnd(62) + `${v.tr.n}/${v.tr.ex.toFixed(2)}/${v.tr.t.toFixed(2)}`.padEnd(22) + `${v.oos.n}/${v.oos.ex.toFixed(2)}/${v.oos.t.toFixed(2)}`);
}
// 样本外通过的
const passed = candidates.filter(([_, v]) => v.oos.n >= 30 && v.oos.t >= 2 && v.oos.ex > 0);
console.log(`\n样本外也通过（n>=30 且 t>=2 且 超额>0）：${passed.length} 个`);
for (const [feat, v] of passed) console.log(`  ✓ ${feat}  训练${v.tr.ex.toFixed(2)}pp/${v.tr.t.toFixed(2)} → 样本外${v.oos.ex.toFixed(2)}pp/${v.oos.t.toFixed(2)}`);
