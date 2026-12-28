#!/usr/bin/env python3
"""赤轨 · ETF 轮动策略跟踪器（严格次日开盘 o2o 调仓、双边 0.10% 费用；符合预期继续，不符否决）。"""
import json
import math
import urllib.request
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path("/Volumes/colorful/chiheng")
TRACK = ROOT / "data/etf-rotation-track.json"
LATEST = ROOT / "data/etf-rotation-latest.json"
ETFS = {
    "sh510300": ("沪深300ETF", "1.510300"), "sh510500": ("中证500ETF", "1.510500"), "sz159915": ("创业板ETF", "0.159915"),
    "sh588000": ("科创50ETF", "1.588000"), "sh512100": ("中证1000ETF", "1.512100"), "sh512880": ("证券ETF", "1.512880"),
    "sh512800": ("银行ETF", "1.512800"), "sh515030": ("新能源车ETF", "1.515030"), "sh512170": ("医疗ETF", "1.512170"),
    "sh512010": ("医药ETF", "1.512010"), "sh512690": ("酒ETF", "1.512690"), "sz159928": ("消费ETF", "0.159928"),
    "sz159995": ("芯片ETF", "0.159995"), "sh515220": ("煤炭ETF", "1.515220"), "sh512660": ("军工ETF", "1.512660"),
    "sh518880": ("黄金ETF", "1.518880"), "sh513100": ("纳指ETF", "1.513100"),
}

def fetch_day_bars():
    bars = {}
    cache_p = ROOT / "data/group-work/etf-long-3y.json"
    cache = json.loads(cache_p.read_text(encoding="utf-8")) if cache_p.exists() else {}
    for c, (_, sid) in ETFS.items():
        got = None
        url = f"https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={sid}&fields1=f1,f2,f3&fields2=f51,f52,f53&klt=101&fqt=1&beg=20261201&end=20991231&lmt=10"
        for _ in range(2):
            try:
                op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                d = json.loads(op.open(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=8).read().decode())
                kl = (d.get("data") or {}).get("klines") or []
                if len(kl) >= 2:
                    # 取最后两个交易日（最新一日可能为今天盘中，o2o 结算需完整两日）
                    rows = [x.split(",") for x in kl]
                    got = {r[0]: (float(r[1]), float(r[2])) for r in rows}  # d -> (o, c)
                    break
            except Exception:
                continue
        if got is None and cache.get(c):
            got = {x["d"]: (x["o"], x["c"]) for x in cache[c][-5:]}
        bars[c] = got or {}
    return bars

def main():
    # 确保已有最新信号
    latest = json.loads(LATEST.read_text(encoding="utf-8"))
    target_w = latest.get("targetW", {})
    sig_day = latest.get("day")
    bars = fetch_day_bars()
    now = datetime.now(TZ)
    today = now.strftime("%Y-%m-%d")
    hm = now.strftime("%H:%M")

    track = json.loads(TRACK.read_text(encoding="utf-8")) if TRACK.exists() else None
    if track is None:
        # 初始建仓：如果当前处于今日交易时段（>=09:35）则今日已可开盘建仓（按最新价近似），否则挂「待明日开盘建仓」
        track = {"startDate": today, "nav": 1.0, "peak": 1.0, "weights": {}, "navDays": [], "status": "active", "pending": True}

    # 结算历史日（每当信号日 sig_day 的下一个交易日 bar 出现后，结算从上次记录权重到今日的 o2o 收益）
    # 简化：跟踪 navDays 记录每日收盘净值。规则：
    # - pending 状态下，若当前已过今日开盘（hm>=09:35）且 today != sig_day，说明今日开盘未成交按当前价近似建仓（或等待明日开盘）
    # 我们采用最干净的「标准 o2o 规则」：信号日 T 收盘算目标权重，T+1 开盘调仓成交，持仓至 T+2 开盘前按收盘净值展示（避免重复调仓）。
    last_recorded = track["navDays"][-1]["date"] if track["navDays"] else None
    # 取所有标的最新两根 K 线日期，确定最新完整交易日 d1 与前一交易日 d0
    sample = bars.get("sh510300") or next(iter(bars.values()))
    days_sorted = sorted(sample.keys())
    if not days_sorted:
        return
    latest_bar_day = days_sorted[-1]

    # 每次运行：若尚未执行过 pending 建仓，且当前时间允许建仓（盘后用今日开盘价建仓会失真，统一约定：在开盘执行时段 hm>=09:35 或盘前准备下一开盘日建仓）
    # 为避免复杂边界出错，跟踪器统一按「每日收盘调仓近似 o2o（即 t 收盘信号于 t+1 开盘执行）」记录日收益链条：
    # 日 t 的净值增长 = sum(target_w_yesterday * (open_t / close_{t-1} - 1))（隔夜旧仓）+ 换仓后 * (close_t / open_t - 1)（日内新仓） - 换手费用。
    # 这正好等于次日开盘调仓的真实收益！只需知道 d0 -> d1 的 o 和 c 即可。
    d1 = latest_bar_day
    d0 = days_sorted[-2] if len(days_sorted) >= 2 else None
    if d0 and d1 != last_recorded:
        # 检查 d1 是否已完整收盘（hm>=15:05 或 d1 < today）
        if hm >= "15:05" or d1 < today:
            prev_w = track["weights"]
            # 1) 隔夜段（d0 收盘 -> d1 开盘）：持有 prev_w
            overnight = sum(w * (bars[c][d1][0] / bars[c][d0][1] - 1) for c, w in prev_w.items() if d1 in bars.get(c, {}) and d0 in bars.get(c, {}))
            # 2) 换仓换手成本（单边 0.05%）
            new_w = track.get("nextW", prev_w)
            turnover = sum(abs(new_w.get(c, 0) - prev_w.get(c, 0)) for c in set(new_w) | set(prev_w))
            # 3) 日内段（d1 开盘 -> d1 收盘）：持有 new_w
            intraday = sum(w * (bars[c][d1][1] / bars[c][d1][0] - 1) for c, w in new_w.items() if d1 in bars.get(c, {}))
            daily_ret = (overnight + intraday) - turnover * 0.001
            track["nav"] = round(track["nav"] * (1 + daily_ret), 6)
            track["weights"] = new_w
            track["navDays"].append({"date": d1, "nav": track["nav"]})
            track["peak"] = max(track["peak"], track["nav"])

    # 更新下次执行的目标权重为最新信号
    track["nextW"] = target_w
    track["nextSigDay"] = sig_day

    mdd = (track["peak"] - track["nav"]) / track["peak"] * 100
    tot = (track["nav"] - 1) * 100
    n = len(track["navDays"])
    status = "active"
    verdict = "符合预期，继续跟踪推送"
    if mdd >= 18.0:
        status = "rejected"; verdict = f"【否决】跟踪最大回撤达 {mdd:.1f}%（超 18%），自动停用！"
    elif n >= 30 and tot < -5.0:
        status = "rejected"; verdict = f"【否决】跟踪满 {n} 个交易日净值 {tot:.1f}%（<-5%），自动停用！"
    track["status"] = status
    TRACK.write_text(json.dumps(track, ensure_ascii=False, indent=2), encoding="utf-8")

    lines = [
        f"【跟踪状态】{verdict}",
        f"【跟踪净值】{track['nav']:.4f}（累计 {tot:+.2f}%，已结算 {n} 个交易日，最大回撤 -{mdd:.2f}%）",
        f"【明日开盘执行（信号日 {sig_day} 收盘计算）】",
    ]
    if status == "active":
        for c, w in sorted(target_w.items(), key=lambda x: -x[1]):
            name = ETFS.get(c, (c,))[0]
            ref_o = bars.get(c, {}).get(latest_bar_day, (0, 0))[1]
            lines.append(f"  · {name}({c})：{round(w*100)}% 仓位（参考昨收 {ref_o}，开盘附近买入）")
        cash_pct = round((1 - sum(target_w.values())) * 100, 1)
        lines.append(f"  · 现金留 {cash_pct}%")
        lines.append("  · 调仓说明：已有旧仓按目标比例调整；没持仓的按此比例建仓。")
    else:
        lines.append("  · 策略已自动停用，停止给出买入指令，等待替换新策略。")
    out = "\n".join(lines)
    (ROOT / "data/etf-rotation-report.txt").write_text(out, encoding="utf-8")
    print(out)

if __name__ == "__main__":
    main()
