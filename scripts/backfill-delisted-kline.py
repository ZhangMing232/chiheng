#!/usr/bin/env python3
"""
退市票日线回填（幸存者偏差校正准备）——按 delist-list.json 补 K 线缓存。

背景：scripts/fetch-delist-list.py 算出「窗口起点在市、终点不在市」的 A 股个股。
这些票在 data/backtest/kline/ 里通常没有缓存（回测池一直只抓今日在市的），
开了 BT_SURVIVORSHIP=1 也抓不到数据——必须先回填。

与 scripts/backfill-kline-baostock.py 的区别：那个只补「已存在但不够长」的票，
这里补的是「根本不存在」的退市票，且**已存在的一律不覆盖**（免得把口径一致的老缓存
换成 baostock 口径，和其它票混用两套 qfq）。

产物：data/backtest/kline/<id>.json，格式与回测引擎一致（{date,o,c,h,l,v}，v 单位手）。

用法：
  python3 scripts/backfill-delisted-kline.py           # 按 delist-list.json 全部补
  python3 scripts/backfill-delisted-kline.py sh600193  # 只补指定代码
"""
import json
import os
import sys
import time

import baostock as bs

OUT = "data/backtest/kline"
LIST = "data/backtest/delist-list.json"


def bs_code(code: str) -> str:
    return f"{code[:2]}.{code[2:]}" if len(code) == 8 and code[:2] in ("sh", "sz") else code


def fetch_one(code: str) -> list:
    rs = bs.query_history_k_data_plus(
        bs_code(code), "date,open,high,low,close,volume", frequency="d", adjustflag="2"
    )
    rows = []
    while rs.next():
        r = rs.get_row_data()
        if not r[0]:
            continue
        try:
            o, h, l, c, v = float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])
        except (ValueError, TypeError):
            continue
        if not (o and h and l and c):
            continue
        rows.append({"date": r[0], "o": round(o, 4), "c": round(c, 4), "h": round(h, 4),
                     "l": round(l, 4), "v": int(round(v / 100))})
    return rows


def main() -> int:
    if len(sys.argv) > 1:
        codes = sys.argv[1:]
    else:
        if not os.path.exists(LIST):
            print(f"读不到 {LIST}——先跑 python3 scripts/fetch-delist-list.py", file=sys.stderr)
            return 1
        data = json.load(open(LIST, encoding="utf-8"))
        codes = [r["id"] for r in data.get("delisted", [])]
    if not codes:
        print("名单为空——没有要补的退市票")
        return 0

    # 已存在的一律不动：老缓存口径一致，换成 baostock 会造成两套 qfq 混用。
    todo = [c for c in codes if not os.path.exists(os.path.join(OUT, f"{c}.json"))]
    print(f"待补 {len(todo)}/{len(codes)} 只（已有的不覆盖）", flush=True)
    if not todo:
        return 0

    lg = bs.login()
    if lg.error_code != "0":
        print(f"baostock 登录失败：{lg.error_code} {lg.error_msg}", file=sys.stderr)
        return 1
    filled = empty = 0
    try:
        for i, code in enumerate(todo, 1):
            rows = fetch_one(code)
            if rows:
                with open(os.path.join(OUT, f"{code}.json"), "w") as f:
                    json.dump(rows, f)
                filled += 1
            else:
                empty += 1
                print(f"  {code} 拿不到 K 线（可能从未上市/数据缺失）", flush=True)
            print(f"  [{i}/{len(todo)}] {code} → {len(rows)} 根", flush=True)
            time.sleep(0.2)
    finally:
        bs.logout()
    print(f"完成：回填 {filled} 只，{empty} 只无数据 → {OUT}/")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
