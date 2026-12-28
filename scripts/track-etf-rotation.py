#!/usr/bin/env python3
"""赤轨 · ETF 轮动策略「实盘模拟跟踪 + 信号推送」（按用户逻辑：符合预期继续，不符合否决）。

每天运行（收盘后/早上）：
- 先结算当前跟踪组合净值（按最新价/开盘价标记净值）
- 生成明日开盘调仓指令（复用 etf-rotation-signal.py 输出，但保持组合跟踪自身状态独立）
- 判定是否「符合预期」：
  - 滚动最大回撤 <= -18% → 否决（暂停推送买入指令，微信告警用户）
  - 累计跟踪满 30 个交易日且收益 < -5% → 否决复核（标记 watch）
"""
import json
import math
import subprocess
import sys
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path("/Volumes/colorful/chiheng")
SIGNAL_STATE = ROOT / "data/etf-rotation-portfolio.json"
TRACK = ROOT / "data/etf-rotation-track.json"
LATEST = ROOT / "data/etf-rotation-latest.json"
MD = ROOT / "design/赤轨每日信号-ETF轮动.md"


def get_prices():
    """拉最新日K收盘价（东财直连，失败则用缓存）。"""
    url_map = {
        "sh510300": "1.510300", "sh510500": "1.510500", "sz159915": "0.159915", "sh588000": "1.588000",
        "sh512100": "1.512100", "sh512880": "1.512880", "sh512800": "1.512800", "sh515030": "1.515030",
        "sh512170": "1.512170", "sh512010": "1.512010", "sh512690": "1.512690", "sz159928": "0.159928",
        "sz159995": "0.159995", "sh515220": "1.515220", "sh512660": "1.512660", "sh518880": "1.518880", "sh513100": "1.513100",
    }
    import urllib.request
    px = {}
    cache = json.loads((ROOT / "data/group-work/etf-long-3y.json").read_text(encoding="utf-8")) if (ROOT / "data/group-work/etf-long-3y.json").exists() else {}
    for c, sid in url_map.items():
        url = f"https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={sid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&beg=20261201&end=20991231&lmt=30"
        got = None
        for _ in range(2):
            try:
                op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                d = json.loads(op.open(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=8).read().decode())
                kl = (d.get("data") or {}).get("klines") or []
                if kl:
                    p = kl[-1].split(",")
                    got = (p[0], float(p[1]), float(p[2]))  # (日期, 开, 收)
                    break
            except Exception:
                continue
        if not got and cache.get(c):
            last = cache[c][-1]
            got = (last["d"], last["o"], last["c"])
        if got:
            px[c] = got
    return px


def main():
    # 1. 先跑信号脚本（内部已更新 etf-rotation-portfolio.json 为最新目标持仓，我们用自己的跟踪文件记录真实模拟成交）
    # 注意：为了缓冲规则连续性，etf-rotation-signal 读的是 portfolio.json 的上期持仓——
    # 跟踪器直接把 targetW 作为新持仓，按今日开盘或最新收盘执行调仓（模拟）
    track = json.loads(TRACK.read_text(encoding="utf-8")) if TRACK.exists() else {
        "startDate": datetime.now(TZ).strftime("%Y-%m-%d"), "nav": 1.0, "peak": 1.0,
        "holdings": {}, "cash": 1.0, "history": [], "status": "active",
    }
    px = get_prices()

    # 标记旧持仓到最新价
    total_val = track["cash"]
    new_hold_val = {}
    for c, w in track.get("holdings", {}).items():
        p = px.get(c)
        # holdings 里存的是上次调仓后的目标权重，简化按上次净值份额跟踪：存份额
        pass
    # 用份额法更准（重写：holdings 存 {code: shares}）
    if "shares" not in track:
        # 从首次建仓开始：首次运行用上一期目标权重在最新价建仓
        track["shares"] = {}
        track["cash"] = 1.0
        init_w = track.get("initW") or {}
        # 若上次存的是权重，直接用其建仓
        if track.get("holdings") and not track["history"]:
            for c, w in track["holdings"].items():
                if c in px and w > 0:
                    p = px[c][2]
                    shares = (track["nav"] * w) / p
                    track["shares"][c] = shares
                    track["cash"] -= shares * p * (1 + 0.0005)
            track["initW"] = {}

    # 读取最新目标权重（etf-rotation-signal 刚写好的 latest.json）
    latest = json.loads(LATEST.read_text(encoding="utf-8"))
    target_w = latest.get("targetW", {})

    # 当前总市值
    cur_val = track["cash"] + sum(s * px[c][2] for c, s in track["shares"].items() if c in px)
    # 按 target_w 调仓到当前价（收盘近似执行，费用双边0.10%）
    new_shares = {}
    turnover_val = 0.0
    new_val_total = cur_val
    for c in set(list(target_w.keys()) + list(track["shares"].keys())):
        if c not in px:
            continue
        p = px[c][2]
        target_val = cur_val * target_w.get(c, 0.0)
        cur_sh = track["shares"].get(c, 0.0)
        new_sh = target_val / p
        turnover_val += abs(new_sh - cur_sh) * p
        new_shares[c] = new_sh if target_val > 1e-6 else 0.0
    cost = (turnover_val / 2) * 0.001  # 单边换手部分 * 0.1%（双边共0.2%? AG口径 turnover*0.001，此处按双边0.10%：cost = turnover_val * 0.001）
    cost = turnover_val * 0.001
    track["nav"] = (cur_val - cost) / 1.0  # 初始资金1元
    # 重新精确算每单位净值：初始投入1元 -> 现在净值 = (cur_val - cost)（因为初始1元份额单位，持有权重独立）
    # 更简单：跟踪净值按日收益率复利
    track["nav"] = round((cur_val - cost), 6)
    track["cash"] = track["nav"] - sum(s * px[c][2] for c, s in new_shares.items() if c in px)
    track["shares"] = {c: s for c, s in new_shares.items() if s > 0}
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    if not track["history"] or track["history"][-1]["date"] != today:
        track["history"].append({"date": today, "nav": round(track["nav"], 5)})
    track["peak"] = max(track["peak"], track["nav"])
    mdd = (track["peak"] - track["nav"]) / track["peak"] * 100
    tot_ret = (track["nav"] - 1) * 100

    status = "active"
    verdict = "符合预期，继续跟踪推送"
    if mdd >= 18.0:
        status = "rejected"
        verdict = f"【否决】跟踪最大回撤达 {mdd:.1f}%（超阈值 18%），自动停止推送买入指令！"
    elif len(track["history"]) >= 30 and tot_ret < -5:
        status = "rejected"
        verdict = f"【否决】跟踪满 {len(track['history'])} 个交易日净值 {tot_ret:.1f}%（< -5%），自动否决该策略！"
    track["status"] = status
    TRACK.write_text(json.dumps(track, ensure_ascii=False, indent=2), encoding="utf-8")

    names = {"sh510300": "沪深300ETF", "sh510500": "中证500ETF", "sz159915": "创业板ETF", "sh588000": "科创50ETF", "sh512100": "中证1000ETF", "sh512880": "证券ETF", "sh512800": "银行ETF", "sh515030": "新能源车ETF", "sh512170": "医疗ETF", "sh512010": "医药ETF", "sh512690": "酒ETF", "sz159928": "消费ETF", "sz159995": "芯片ETF", "sh515220": "煤炭ETF", "sh512660": "军工ETF", "sh518880": "黄金ETF", "sh513100": "纳指ETF"}
    lines = [
        f"【跟踪状态】{verdict}",
        f"【跟踪净值】{track['nav']:.4f}（累计 {tot_ret:+.2f}%，跟踪起始 {track['startDate']}，最大回撤 -{mdd:.2f}%）",
        f"【信号日期】{latest.get('day')} 收盘 → 明日开盘执行",
        "【明日目标仓位】" if status == "active" else "【已暂停买入】",
    ]
    if status == "active":
        for c, w in sorted(target_w.items(), key=lambda x: -x[1]):
            lines.append(f"  · {names.get(c, c)}({c})：{round(w*100)}% 仓位（昨收 {px.get(c, ('', '', 0))[2]}）")
        cash_pct = round((1 - sum(target_w.values())) * 100, 1)
        lines.append(f"  · 现金留 {cash_pct}%")
        lines.append("【调仓动作】" + "；".join(latest.get("actions", [])[:4]))
    else:
        lines.append("（策略已自动停用，请等待小组复核或新信号替换）")
    out = "\n".join(lines)
    (ROOT / "data/etf-rotation-report.txt").write_text(out, encoding="utf-8")
    print(out)


if __name__ == "__main__":
    main()
