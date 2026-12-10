/**
 * 博主观点审计台账（2026-12-09，borrow-list 后续：流沙河方向流验证）。
 *
 * 背景：野哥规则流四层判死（日线机械版无正期望）；股痴流沙河是产业/政策方向流，
 * 其产出是「看多某板块」的预测——预测可以事后审计。本脚本审计台账里**到期**的
 * 观点：观点日 T 起 5/10/20 个交易日，该概念板等权收益 vs 全池等权（同日口径）。
 * 命中 = 跑赢全池。只报事实命中率，不给买卖建议。
 *
 * 台账（data/blog-views.json）由助手逐篇维护（观点抽取是语义活，人做）：
 *   { views: [{ date, source, title, theme, board, direction, note }] }
 *   board = concepts.json 里的概念板名（模糊匹配）；direction: long/watch。
 *
 * 审计口径（预登记）：板块等权 = 板内成员等权日收益复利；全池等权同
 * reconcile-weekly 的口径（样本含幸存者偏差，如实注记）。观点按 theme 去重
 * （同一主题连续多天看多只记首日，避免把「每天喊」刷成高命中）。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/blog-audit.ts
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";

type View = { date: string; source: string; title: string; theme: string; board: string; direction: string; note?: string };
type AuditRow = {
  date: string; theme: string; board: string | null;
  r5: number | null; r10: number | null; r20: number | null;
  ex5: number | null; ex10: number | null; ex20: number | null; // 超额（板块 − 全池）
  hit5: boolean | null; hit10: boolean | null; hit20: boolean | null;
};

const KLINE = "data/backtest/kline";

/** 全池与板块的等权日收益序列（日期 → 倍率），只算收盘对收盘。 */
function buildReturnSeries(members: Set<string> | null): Map<string, number> {
  const ret = new Map<string, number[]>();
  const files = readdirSync(KLINE).filter((f) => f.endsWith(".json"));
  for (const f of files) {
    const id = f.slice(0, -5);
    if (members && !members.has(id)) continue;
    let rows: { date: string; c: number }[];
    try {
      rows = JSON.parse(readFileSync(`${KLINE}/${f}`, "utf8"));
    } catch {
      continue;
    }
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1]!.c, b = rows[i]!.c;
      if (!(a > 0)) continue;
      const arr = ret.get(rows[i]!.date) ?? [];
      arr.push(b / a - 1);
      ret.set(rows[i]!.date, arr);
    }
  }
  const mean = new Map<string, number>();
  for (const [d, arr] of ret) mean.set(d, arr.reduce((s, x) => s + x, 0) / arr.length);
  return mean;
}

/** 累计收益：从 date 起 n 个交易日。观点日不在交易日序列（周末/晚间文章）时
 *  顺延到下一交易日（周日晚的文章＝周一盘前观点）。没走完不给数。 */
function cum(series: Map<string, number>, dates: string[], from: string, n: number): number | null {
  let i = dates.indexOf(from);
  if (i < 0) {
    i = dates.findIndex((d) => d > from); // 顺延到下一交易日
    if (i < 0) return null;
  }
  if (i + n >= dates.length) return null;
  let acc = 1;
  for (let k = i + 1; k <= i + n; k++) acc *= 1 + (series.get(dates[k]!) ?? 0);
  return acc - 1;
}

function main() {
  if (!existsSync("data/blog-views.json")) {
    console.log("台账不存在：data/blog-views.json（先入观点再审计）");
    return;
  }
  const ledger = JSON.parse(readFileSync("data/blog-views.json", "utf8")) as { views: View[] };
  const concepts = JSON.parse(readFileSync("data/backtest/concepts.json", "utf8")) as {
    boards: { name: string; members: string[] }[];
  };
  const byName = new Map(concepts.boards.map((b) => [b.name, b]));

  // 板块匹配：台账 board 字段直接命中，否则按名字包含关系找唯一板
  const boardOf = (v: View): { name: string; members: Set<string> } | null => {
    const direct = byName.get(v.board);
    if (direct) return { name: direct.name, members: new Set(direct.members) };
    const hits = concepts.boards.filter((b) => b.name.includes(v.board) || v.board.includes(b.name));
    if (hits.length === 1) return { name: hits[0]!.name, members: new Set(hits[0]!.members) };
    return null;
  };

  const allSeries = buildReturnSeries(null);
  const dates = [...allSeries.keys()].sort();
  const rows: AuditRow[] = [];
  const seenTheme = new Set<string>();
  for (const v of ledger.views) {
    const key = `${v.theme}`;
    if (seenTheme.has(key)) continue; // 同主题只记首日
    seenTheme.add(key);
    const b = boardOf(v);
    const bs = b ? buildReturnSeries(b.members) : null;
    const ex = (n: number) => {
      if (!bs) return { r: null as number | null, e: null as number | null, hit: null as boolean | null };
      const r = cum(bs, dates, v.date, n);
      const m = cum(allSeries, dates, v.date, n);
      return { r, e: r != null && m != null ? r - m : null, hit: r != null && m != null ? r > m : null };
    };
    const a5 = ex(5), a10 = ex(10), a20 = ex(20);
    rows.push({
      date: v.date, theme: v.theme, board: b?.name ?? null,
      r5: a5.r, r10: a10.r, r20: a20.r,
      ex5: a5.e, ex10: a10.e, ex20: a20.e,
      hit5: a5.hit, hit10: a10.hit, hit20: a20.hit,
    });
  }

  console.log(`观点审计（同主题去重后 ${rows.length} 条）：`);
  console.log("日期        主题            板块              5日超额   命中  10日超额  命中  20日超额  命中");
  for (const r of rows) {
    const fmt = (x: number | null) => (x == null ? "  待走完" : `${(x * 100).toFixed(1)}%`);
    const hf = (h: boolean | null) => (h == null ? " · " : h ? " ✓ " : " ✗ ");
    console.log(
      `${r.date}  ${r.theme.padEnd(14)}${(r.board ?? "未匹配").padEnd(18)}` +
      `${fmt(r.ex5).padStart(8)}${hf(r.hit5)}${fmt(r.ex10).padStart(8)}${hf(r.hit10)}${fmt(r.ex20).padStart(8)}${hf(r.hit20)}`,
    );
  }
  const matured = rows.filter((r) => r.hit10 != null);
  if (matured.length) {
    const w10 = matured.filter((r) => r.hit10).length;
    const avg10 = matured.reduce((s, r) => s + (r.ex10 ?? 0), 0) / matured.length;
    console.log(`\n10 日口径已到期 ${matured.length} 条：命中 ${w10}（${((w10 / matured.length) * 100).toFixed(0)}%）· 平均超额 ${(avg10 * 100).toFixed(2)}%`);
  } else {
    console.log("\n暂无走满 10 日的观点，先攒台账。");
  }
}

main();
