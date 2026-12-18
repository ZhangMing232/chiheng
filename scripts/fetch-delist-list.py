#!/usr/bin/env python3
"""
退市/消失股票名单（幸存者偏差校正用）——baostock 逐日快照差集。

为什么需要它：
  回测股票池来自「今天还在交易的股票」（新浪全市场快照），已退市的票不在里面。
  于是回测里买不到「后来退市的公司」——而它们恰恰是亏损最惨的一批。所有回测数字
  因此系统性偏乐观，evidence-report.json 的 survivorshipAware 一直 false、
  任何策略的 actionable 都是 false。

怎么算：
  baostock 的 query_all_stock(day=某天) 返回**那天**在市的全部证券（含后来退市的）。
  对回测窗口内每个交易日取快照，和窗口结束日的快照做差集，
  消失的那些就是「当时在市、后来退市/被吸收」的票。

产物：data/backtest/delist-list.json
  { generatedAt, windowFrom, windowTo, counts, delisted: [{id, lastSeen}] }

口径说明（如实写进文件）：
  - 只收 A 股个股代码段（sh 600/601/603/605/688；sz 000/001/002/003/300/301），
    排除指数与 ETF/基金。
  - 「消失」= 后期快照里不再出现，包含真正退市，也包含被吸收合并后摘牌的。
    两者对回测的影响相同（当时在市、后来买不到/卖不掉），不强行区分。
  - 快照是「那天在市」的名单，不含停牌但未退市的票——那种票 K 线还在，
    回测能正常跑到，不算幸存者偏差。

用法：
  python3 scripts/fetch-delist-list.py [--from 2025-12-18] [--to 2026-12-18]
"""
import argparse
import json
import os
import re
import sys
import time
from datetime import date, datetime, timedelta

import baostock as bs

OUT = "data/backtest/delist-list.json"

# A 股个股代码段（前三位）。指数是 sh.000xxx / sz.399xxx；ETF/基金是 sh.5xxxxx / sz.1xxxxx。
A_SH = ("600", "601", "603", "605", "688")
A_SZ = ("000", "001", "002", "003", "300", "301")


def is_ashare(code: str) -> bool:
    """code 是 baostock 格式 sh.600519 / sz.000001。"""
    m = re.match(r"^(sh|sz)\.(\d{6})$", code)
    if not m:
        return False
    ex, num = m.groups()
    return (ex == "sh" and num[:3] in A_SH) or (ex == "sz" and num[:3] in A_SZ)


def snapshot(day: str) -> set:
    """某一天在市的全部 A 股个股 id（sh600519 形式）。"""
    rs = bs.query_all_stock(day=day)
    if rs.error_code != "0":
        raise RuntimeError(f"query_all_stock({day}) 失败：{rs.error_code} {rs.error_msg}")
    out = set()
    while rs.next():
        row = rs.get_row_data()
        if len(row) >= 3 and is_ashare(row[0]):
            out.add(row[0].replace(".", ""))
    return out


def sample_days(start: date, end: date) -> list:
    """窗口内的**月末 + 窗口首尾**（加上起点当天）。

    为什么不是逐日：baostock 的 query_all_stock 单次快照要几分钟（实测 7000+ 行），
    262 个工作日逐日抓不可行。退市是低频事件（一年 ~30 只），月初/月末采样足以
    覆盖：只要某只票在窗口内消失，月末快照的差集一定能抓到它，只是 lastSeen
    的精度到「上一个采样日」而非「最后一个交易日」。
    """
    days = {start, end}
    cur = date(start.year, start.month, 1)
    while cur <= end:
        # 该月最后一天（若超出窗口就用窗口终点）
        if cur.month == 12:
            last = date(cur.year, 12, 31)
        else:
            last = date(cur.year, cur.month + 1, 1) - timedelta(days=1)
        if last > end:
            last = end
        if last >= start:
            days.add(last)
        cur = date(cur.year + (cur.month // 12), (cur.month % 12) + 1, 1)
    out = sorted(d for d in days if start <= d <= end)
    # 采样日落在周末就往前挪到周五（那天没快照会返回空）
    fixed = []
    for d in out:
        while d.weekday() >= 5:
            d -= timedelta(days=1)
        if not fixed or fixed[-1] != d:
            fixed.append(d)
    return fixed


def main() -> int:
    parser = argparse.ArgumentParser(description="抓退市/消失股票名单（幸存者偏差校正）")
    parser.add_argument("--from", dest="start", default=None, help="窗口起点 YYYY-MM-DD（默认：今天往前 250 个自然日≈一年）")
    parser.add_argument("--to", dest="end", default=None, help="窗口终点 YYYY-MM-DD（默认：今天）")
    args = parser.parse_args()

    end = datetime.strptime(args.end, "%Y-%m-%d").date() if args.end else date.today()
    start = datetime.strptime(args.start, "%Y-%m-%d").date() if args.start else end - timedelta(days=365)

    lg = bs.login()
    if lg.error_code != "0":
        print(f"baostock 登录失败：{lg.error_code} {lg.error_msg}", file=sys.stderr)
        return 1

    try:
        days = sample_days(start, end)
        print(f"窗口 {start} → {end}，采样 {len(days)} 个日期（月末+首尾；单次快照约数分钟）…", flush=True)
        for d in days:
            print(f"  采样日 {d}", flush=True)

        first: set = set()
        last_seen: dict = {}  # id → 最后一次出现在快照里的日期
        empty_days = 0
        for i, d in enumerate(days, 1):
            try:
                snap = snapshot(d.strftime("%Y-%m-%d"))
            except RuntimeError as e:
                print(f"  {d} 快照失败（跳过）：{e}", file=sys.stderr)
                continue
            if not snap:
                empty_days += 1
                continue
            if not first:
                first = set(snap)
            for sid in snap:
                last_seen[sid] = d.strftime("%Y-%m-%d")
            print(f"  [{i}/{len(days)}] {d} 在市 {len(snap)} 只", flush=True)
            time.sleep(0.15)  # 别把 baostock 打限流

        if not first:
            print("一个快照都没拿到——不写文件（宁可没有，不写假的）", file=sys.stderr)
            return 2

        final = snapshot(end.strftime("%Y-%m-%d"))
        delisted = sorted(first - final)
        rows = [{"id": sid, "lastSeen": last_seen.get(sid, "")} for sid in delisted]

        payload = {
            "generatedAt": datetime.now().isoformat(timespec="seconds"),
            "source": "baostock query_all_stock 逐日快照差集",
            "windowFrom": start.strftime("%Y-%m-%d"),
            "windowTo": end.strftime("%Y-%m-%d"),
            "counts": {
                "snapshotDays": len(days) - empty_days,
                "sampling": "月末 + 窗口首尾（非逐日）",
                "atWindowStart": len(first),
                "atWindowEnd": len(final),
                "delisted": len(rows),
            },
            "definition": (
                "「消失」= 窗口起点在市、窗口终点不在市的 A 股个股。含真正退市与被吸收合并后摘牌；"
                "两者对回测影响相同（当时在市、后来买不到）。只收个股代码段，排除指数与 ETF。"
            ),
            "delisted": rows,
        }
        os.makedirs(os.path.dirname(OUT), exist_ok=True)
        with open(OUT, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        print(f"已写入 {OUT}：窗口内消失 {len(rows)} 只（起点 {len(first)} → 终点 {len(final)}）")
        return 0
    finally:
        bs.logout()


if __name__ == "__main__":
    raise SystemExit(main())
