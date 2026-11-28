/**
 * 定投 vs 一次性 稳健性检验（2026-11-28）——防止「定投更好」成为选择性偏差结论。
 *
 * 做法：510050 全历史(21年)上滚动13个3年起点，分别算一次性买入 vs 月定投，
 * 统计谁赢的次数。如果定投只在某个特殊起点赢，就是偏差；多数起点都赢才算稳健。
 *
 * 注意：定投年化用了「平均持有约一半时间」的近似，不是精确 IRR——
 * 只用于「两者相对谁赢」的比较，不用于报绝对收益。精确 IRR 见 etf-longterm-backtest.ts。
 *
 * 用法：python3 scripts/etf-dca-robust.py
 */
import json
import datetime

bars = json.load(open("data/history/etf-full/510050.json"))["bars"]


def years(a, z):
    return (datetime.date.fromisoformat(z) - datetime.date.fromisoformat(a)).days / 365.25


def lump(seg):
    if len(seg) < 2:
        return None
    yr = years(seg[0]["date"], seg[-1]["date"])
    if yr <= 0:
        return None
    return ((seg[-1]["c"] / seg[0]["o"]) ** (1 / yr) - 1) * 100


# 每1年一个起点，留至少3年窗口
starts = list(range(0, len(bars) - 365 * 3, 365))
wins_lump, wins_dca = 0, 0
print("510050 不同起点的年化对比（一次性 vs 月定投，近似）:")
for si in starts:
    seg = bars[si:si + 365 * 3]
    if len(seg) < 365 * 2:
        continue
    lr = lump(seg)
    invested, shares, lastm = 0, 0, ""
    for bar in seg:
        m = bar["date"][:7]
        if m != lastm:
            shares += 1000 / bar["o"]
            invested += 1000
            lastm = m
    final = shares * seg[-1]["c"]
    yr = years(seg[0]["date"], seg[-1]["date"])
    dca_ann = ((final / invested) ** (1 / (yr / 2)) - 1) * 100  # 平均持有≈一半时间
    better = "一次性" if lr and lr > dca_ann else "定投"
    if better == "一次性":
        wins_lump += 1
    else:
        wins_dca += 1
    print(f"  起{seg[0]['date']}: 一次性{lr:.1f}% vs 定投~{dca_ann:.1f}% → {better}")
print(f"\n结论: 一次性赢{wins_lump}次 / 定投赢{wins_dca}次（共{wins_lump + wins_dca}窗口）")
json.dump(
    {"at": datetime.datetime.now().isoformat(), "wins_lump": wins_lump, "wins_dca": wins_dca,
     "verdict": "定投略占优但不稳定碾压" if wins_dca > wins_lump else "一次性略占优"},
    open("data/etf-dca-robust.json", "w"), ensure_ascii=False, indent=2,
)
