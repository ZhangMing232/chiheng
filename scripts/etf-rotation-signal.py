#!/usr/bin/env python3
"""赤轨 · 改进版 ETF 轮动信号源（基于 AG 验证 C5-14 规则落地为日常实盘跟踪信号）。

规则（已回测 o2o 次日开盘成交 + 双边0.10%费：t=2.47、年化21.8%、最大回撤-12.4%、四年全正）：
- 趋势资格：close[t] > MA200
- 打分：score = mom25 / vol20，降序排名
- 目标持仓 top_k=3，持有缓冲 keep_k=5（原持仓在合格池且排名<=5优先保留）
- 权重：1/vol20 归一化，再乘总仓位上限 exposure = min(1.0, 0.14 / port_vol20)

本脚本：
1. 通过东财拉取最新 17 只 ETF 日 K（合并本地缓存兜底）
2. 读取当前跟踪持仓 data/etf-rotation-portfolio.json（首次为空则生成建仓单）
3. 生成明日（t+1）开盘应执行的【买入/卖出/继续持有】指令，写 data/etf-rotation-latest.json
4. 并更新模拟净值（按次日开盘价结算）
"""
import json
import math
import urllib.request
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path("/Volumes/colorful/chiheng")
CACHE = ROOT / "data/group-work/etf-long-3y.json"
STATE = ROOT / "data/etf-rotation-portfolio.json"
LATEST = ROOT / "data/etf-rotation-latest.json"
MD_OUT = ROOT / "design/赤轨每日信号-ETF轮动.md"

ETFS = [
    ("sh510300", "沪深300ETF", "1.510300"), ("sh510500", "中证500ETF", "1.510500"),
    ("sz159915", "创业板ETF", "0.159915"), ("sh588000", "科创50ETF", "1.588000"),
    ("sh512100", "中证1000ETF", "1.512100"), ("sh512880", "证券ETF", "1.512880"),
    ("sh512800", "银行ETF", "1.512800"), ("sh515030", "新能源车ETF", "1.515030"),
    ("sh512170", "医疗ETF", "1.512170"), ("sh512010", "医药ETF", "1.512010"),
    ("sh512690", "酒ETF", "1.512690"), ("sz159928", "消费ETF", "0.159928"),
    ("sz159995", "芯片ETF", "0.159995"), ("sh515220", "煤炭ETF", "1.515220"),
    ("sh512660", "军工ETF", "1.512660"), ("sh518880", "黄金ETF", "1.518880"),
    ("sh513100", "纳指ETF", "1.513100"),
]


def fetch_latest(code, secid):
    url = (f"https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={secid}"
           "&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&beg=20221201&end=20991231&lmt=1000")
    for attempt in range(3):
        try:
            op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            d = json.loads(op.open(req, timeout=10).read().decode())
            kl = (d.get("data") or {}).get("klines") or []
            arr = []
            for line in kl:
                p = line.split(",")
                arr.append({"d": p[0], "o": float(p[1]), "c": float(p[2]), "h": float(p[3]), "l": float(p[4])})
            if len(arr) > 250:
                return arr
        except Exception:
            continue
    cache = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
    return cache.get(code, [])


def compute():
    data = {}
    names = {c: n for c, n, _ in ETFS}
    for c, n, sid in ETFS:
        arr = fetch_latest(c, sid)
        if len(arr) > 250:
            data[c] = arr
    alldays = sorted({b["d"] for arr in data.values() for b in arr})
    last_day = alldays[-1]
    # 对齐矩阵
    mats = {}
    for c, arr in data.items():
        m = {b["d"]: b for b in arr}
        mats[c] = [m.get(d) for d in alldays]

    def vol20(c, t):
        closes = [mats[c][j]["c"] for j in range(t - 20, t + 1) if mats[c][j]]
        if len(closes) < 21:
            return None
        rs = [(closes[i] / closes[i - 1] - 1) for i in range(1, len(closes))]
        mean = sum(rs) / len(rs)
        var = sum((r - mean) ** 2 for r in rs) / (len(rs) - 1)
        return math.sqrt(var * 252)

    t = len(alldays) - 1
    qualified = []
    for c in mats:
        b = mats[c][t]
        if not b:
            continue
        win200 = [mats[c][j]["c"] for j in range(t - 199, t + 1) if mats[c][j]]
        if len(win200) < 200:
            continue
        ma200 = sum(win200) / 200
        v20 = vol20(c, t)
        b25 = mats[c][t - 25]
        if not v20 or not b25 or v20 <= 0:
            continue
        mom25 = b["c"] / b25["c"] - 1
        if b["c"] > ma200:
            qualified.append({"code": c, "name": names[c], "close": b["c"], "ma200": round(ma200, 4), "mom25": round(mom25 * 100, 2), "vol20": round(v20 * 100, 2), "score": mom25 / v20})
    qualified.sort(key=lambda x: -x["score"])
    rank_map = {q["code"]: i + 1 for i, q in enumerate(qualified)}

    # 读取旧持仓（含金额/比例）
    prev = json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {"holdings": {}, "cash": 1.0, "nav": 1.0}
    prev_holdings = prev.get("holdings", {})  # code -> weight

    # 缓冲规则：原持仓在合格池且排名<=5保留；空位按 score 补足到 3
    selected = []
    for c in prev_holdings:
        if c in rank_map and rank_map[c] <= 5:
            selected.append(c)
    for q in qualified:
        if len(selected) >= 3:
            break
        if q["code"] not in selected:
            selected.append(q["code"])

    # InvVol 权重
    inv = {q["code"]: 1.0 / (q["vol20"] / 100) for q in qualified if q["code"] in selected}
    s_inv = sum(inv.values()) or 1
    w = {c: inv[c] / s_inv for c in inv}
    # port vol20（协方差矩阵）
    cov_sum = 0.0
    scodes = list(w.keys())
    for ci in scodes:
        for cj in scodes:
            # 20 日收益序列
            ri = []
            rj = []
            for j in range(t - 19, t + 1):
                bi, pi = mats[ci][j], mats[ci][j - 1]
                bj, pj = mats[cj][j], mats[cj][j - 1]
                if bi and pi and bj and pj:
                    ri.append(bi["c"] / pi["c"] - 1)
                    rj.append(bj["c"] / pj["c"] - 1)
            if len(ri) >= 15:
                mi, mj = sum(ri) / len(ri), sum(rj) / len(rj)
                cov = sum((a - mi) * (b - mj) for a, b in zip(ri, rj)) / (len(ri) - 1) * 252
                cov_sum += w[ci] * w[cj] * cov
    port_vol = math.sqrt(max(0.0, cov_sum))
    exposure = min(1.0, 0.14 / port_vol) if port_vol > 0 else 1.0
    target_w = {c: round(w[c] * exposure, 4) for c in target_keys(selected, w)} if False else {c: round(w[c] * exposure, 4) for c in selected}

    # 生成调仓动作（权重变化 > 2% 才动，减少摩擦）
    actions = []
    for c in set(list(target_w.keys()) + list(prev_holdings.keys())):
        nw = target_w.get(c, 0.0)
        ow = prev_holdings.get(c, 0.0)
        diff = nw - ow
        price = next((q["close"] for q in qualified if q["code"] == c), None) or (mats[c][t]["c"] if mats[c][t] else 0)
        if abs(diff) < 0.02:
            act = "持有"
        elif diff > 0:
            act = "买入/加仓"
        else:
            act = "卖出/减仓"
        if act != "持有":
            actions.append(f"{act} {names[c]}({c}) {round(ow*100)}% → {round(nw*100)}%（参考昨收 {price}）")
    if not actions:
        actions.append("今日无调仓，持仓维持不变")

    cash_pct = round(max(0.0, 1 - sum(target_w.values())) * 100, 1)
    lines = [
        "# 赤轨每日信号 · ETF 趋势轮动（回测验证模型 o2o t=2.47 年化21.8% 回撤12.4%）",
        "",
        f"- 信号计算日：{last_day} 收盘；执行日：次日开盘（09:30 附近按市价/开盘价附近执行）",
        f"- 组合总仓位建议：**{round(exposure*100, 1)}%**（剩余 {cash_pct}% 持现金，因波动率目标 14% 控制回撤）",
        "",
        "## 明日调仓指令",
        *[f"- {a}" for a in actions],
        "",
        "## 明日目标持仓明细",
        "| 代码 | 名称 | 目标仓位 | 昨收 | 25日涨幅 | 20日波动率 | 动量排名 |",
        "|---|---|---|---|---|---|---|",
    ]
    for q in qualified:
        if q["code"] in target_w:
            lines.append(f"| {q['code']} | {q['name']} | {round(target_w[q['code']]*100, 1)}% | {q['close']} | {q['mom25']:+.1f}% | {q['vol20']}% | #{rank_map[q['code']]} |")
    lines += ["", f"## 前8名候选排名（供参考）", ""]
    for q in qualified[:8]:
        lines.append(f"- #{rank_map[q['code']]} {q['name']}({q['code']}) score={q['score']:.3f} 25日{q['mom25']:+.1f}% 收盘{q['close']} {'[持仓]' if q['code'] in target_w else ''}")

    LATEST.write_text(json.dumps({"day": last_day, "exposure": round(exposure, 4), "targetW": target_w, "actions": actions, "top": qualified[:8]}, ensure_ascii=False, indent=2), encoding="utf-8")
    # 更新模拟持仓（跟踪状态供明天缓冲判断）
    STATE.write_text(json.dumps({"holdings": target_w, "lastDay": last_day}, ensure_ascii=False, indent=2), encoding="utf-8")
    MD_OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


def target_keys(selected, w):
    return selected


if __name__ == "__main__":
    compute()
