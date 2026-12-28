#!/usr/bin/env python3
"""影子预登记：rebound-hold12 + d20≤-12%（只读影子记录，绝不写实盘账本）。

规则预登记文件：design/预登记-rebound-d20-2026-12-28.md（2026-12-28 冻结）
- 确认窗：2026-12-29 起连续 60 个交易日
- 选股：universe-cache 按 d60 升序（跌得最多优先），取 T-1 收盘计算 d20_prev = C[t-1]/C[t-21]-1 <= -12%
- 入场：T 日开盘价（过滤在 T-1 收盘已定，无前瞻）
- 出场：止盈 buy*1.20 / 止损 buy*0.75（同日双触保守记止损）/ 满 12 交易日收盘卖；往返费 0.302%
- 输出：data/shadow-rebound-d20.json + design/影子预登记-rebound-d20进度.md
"""
import json
import sys
import time
import urllib.request
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path("/Volumes/colorful/chiheng")
OUT_JSON = ROOT / "data" / "shadow-rebound-d20.json"
OUT_MD = ROOT / "design" / "影子预登记-rebound-d20进度.md"
START_DAY = "2026-12-29"
WINDOW_DAYS = 60


import subprocess

def fetch_bars(code: str, n: int = 40) -> list[dict]:
    """通过仓库的 loadKline 获取日 K（自带缓存与数据源适配，避免外站 WAF）。"""
    node_cmd = [
        "node", "--experimental-strip-types", "--import", "./scripts/alias.mjs", "-e",
        f"import('./src/lib/market/quotes.functions.ts').then(async m=>{{const k=await m.loadKline('{code}');const r=Array.isArray(k)?k:(k?.rows||k?.bars||[]);console.log(JSON.stringify(r.slice(-{n})))}})",
    ]
    out = subprocess.run(node_cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=30).stdout
    rows = json.loads(out or "[]")
    res = []
    for r in rows:
        try:
            res.append({"date": r["date"], "o": float(r["o"]), "c": float(r["c"]), "h": float(r["h"]), "l": float(r["l"])})
        except Exception:
            continue
    return res

def main() -> None:
    dry = "--dry" in sys.argv  # dry 跑不写文件，仅验证逻辑
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    uni = json.loads((ROOT / "data" / "universe-cache.json").read_text(encoding="utf-8"))["payload"]["quotes"]
    # 按 60 日跌幅从小到大排（跌得最多的在最前）
    cand = [q for q in uni if isinstance(q.get("d60"), (int, float)) and q.get("price", 0) > 0 and (q.get("amount") or 0) >= 3000]
    cand.sort(key=lambda q: q["d60"])

    state = {"startDay": START_DAY, "windowDays": WINDOW_DAYS, "trades": [], "seenDays": [], "signalsCount": 0}
    if OUT_JSON.exists():
        state = json.loads(OUT_JSON.read_text(encoding="utf-8"))

    # 今天是否已处理过（用北京时间今天日期标记已处理，只对确认窗内且沪深300在交易日才计入）
    is_trading_day = False
    benchmark_bars = []
    try:
        benchmark_bars = fetch_bars("sh510300", 40)
        is_trading_day = any(b["date"] == today for b in benchmark_bars)
    except Exception as e:
        print(f"benchmark fetch err: {e}")

    day_seen = today in state["seenDays"]
    processed_today = False

    if is_trading_day and today >= START_DAY and today not in state["seenDays"]:
        state["seenDays"].append(today)
        day_seen = True
        # 1) 先结算已有未平 shadow trades（用今天日线的 o/h/l/c）
        bars_cache: dict[str, list[dict]] = {}
        for t in state["trades"]:
            if t["exit"] is not None:
                continue
            try:
                b = fetch_bars(t["code"], 40)
            except Exception:
                continue
            bars_cache[t["code"]] = b
            bar = next((x for x in b if x["date"] == today), None)
            if not bar:
                continue
            t["lastMark"] = bar["c"]
            t["lastDate"] = today
            stop_p, sell_p = t["buy"] * 0.75, t["buy"] * 1.20
            # 当日双触保守记止损
            if bar["l"] <= stop_p:
                t.update({"exit": round(stop_p, 4), "exitDate": today, "reason": "stop", "netPct": round((stop_p / t["buy"] - 1) * 100 - 0.302, 3)})
            elif bar["h"] >= sell_p:
                t.update({"exit": round(sell_p, 4), "exitDate": today, "reason": "target", "netPct": round((sell_p / t["buy"] - 1) * 100 - 0.302, 3)})
            else:
                # 持有交易日计数（按该票有 K 线天数，入场日=第1天）
                held_days = len([x for x in b if t["entryDate"] <= x["date"] <= today])
                if held_days >= 12:
                    t.update({"exit": bar["c"], "exitDate": today, "reason": "time", "netPct": round((bar["c"] / t["buy"] - 1) * 100 - 0.302, 3)})

        # 2) 新开影子记录：找 T-1 收盘 d20 <= -12% 且 d60 最深的第一只（未持有、未涨停开盘）
        open_codes = {t["code"] for t in state["trades"] if t["exit"] is None}
        new_trade = None
        for q in cand[:40]:
            code = q["id"]
            if code in open_codes:
                continue
            try:
                b = fetch_bars(code, 40)
            except Exception:
                continue
            # T 日 bar 与 T-1 之前的 bar
            bar_t = next((x for x in b if x["date"] == today), None)
            before_t = [x for x in b if x["date"] < today]
            if not bar_t or len(before_t) < 21:
                continue
            c_prev = before_t[-1]["c"]
            c_21 = before_t[-21]["c"]
            if not (c_prev > 0 and c_21 > 0):
                continue
            d20_prev = (c_prev / c_21 - 1) * 100
            if d20_prev > -12.0:
                continue
            open_p = bar_t["o"]
            # 开盘封死涨停买不到（较昨收涨>=9.5%近似视作封板无法成交）
            if open_p >= c_prev * 1.095:
                continue
            new_trade = {
                "code": code, "name": q["name"], "entryDate": today, "buy": open_p,
                "d60": q["d60"], "d20Prev": round(d20_prev, 2),
                "exit": None, "exitDate": None, "reason": None, "netPct": None,
            }
            state["trades"].append(new_trade)
            state["signalsCount"] += 1
            break
        processed_today = True

    # 汇总统计
    closed = [t for t in state["trades"] if t.get("exit") is not None]
    nets = [t["netPct"] for t in closed]
    mean = sum(nets) / len(nets) if nets else None
    t_stat = None
    if len(nets) >= 2:
        import math
        m = mean
        sd = math.sqrt(sum((x - m) ** 2 for x in nets) / (len(nets) - 1))
        t_stat = m / (sd / math.sqrt(len(nets))) if sd > 0 else None
    half = len(nets) // 2
    h1 = sum(nets[:half]) / half if half else None
    h2 = sum(nets[half:]) / (len(nets) - half) if len(nets) > half else None
    elapsed_days = len(state["seenDays"])

    lines = [
        "# 影子预登记 · rebound-hold12 + d20≤-12% 进度（只纸面，不推实盘）",
        "",
        f"- 规则身份：预登记文档 `design/预登记-rebound-d20-2026-12-28.md`（2026-12-28 冻结）",
        f"- 确认窗起点：`{START_DAY}`，窗口 {WINDOW_DAYS} 个完整交易日",
        f"- 当前进度：**窗口已走 {elapsed_days}/{WINDOW_DAYS} 个交易日**；已触发影子信号 {state['signalsCount']} 笔；已平 {len(closed)} 笔、未平 {len(state['trades']) - len(closed)} 笔",
    ]
    if mean is not None:
        lines += [
            f"- 已平扣费均值：**{mean:+.2f}%**；t 值：**{t_stat if t_stat is None else round(t_stat, 2)}**；前半均值 {h1:+.2f}% / 后半均值 {h2:+.2f}%",
            f"- 判决门槛（冻结）：已平 ≥15 笔且扣费均值 >0 且 t≥1.5 且前后半段均 >0；满 {WINDOW_DAYS} 交易日窗口后判定，不达归档",
        ]
    else:
        lines.append("- 尚未有平仓样本（确认窗 2026-12-29 开启后自动开始记录）")
    if state["trades"][-8:]:
        lines += ["", "## 最近影子单（最多 8 条）", "", "| 代码 | 名称 | 入场日 | 买入 | d20(前日) | 平仓日 | 净收益% | 出场 |", "|---|---|---|---|---|---|---|---|"]
        for t in state["trades"][-8:]:
            lines.append(f"| {t['code']} | {t['name']} | {t['entryDate']} | {t['buy']} | {t['d20Prev']}% | {t['exitDate'] or '持有中'} | {t['netPct'] if t['netPct'] is not None else '-'} | {t['reason'] or '-'} |")
    md = "\n".join(lines) + "\n"
    if dry:
        print(md)
        print("DRY summary:", json.dumps({"today": today, "isTradingDay": is_trading_day, "processed": processed_today}, ensure_ascii=False))
    else:
        OUT_JSON.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        OUT_MD.write_text(md, encoding="utf-8")
        print(f"shadow updated: day={today} trading={is_trading_day} closed={len(closed)} elapsed={elapsed_days}/{WINDOW_DAYS}")


if __name__ == "__main__":
    main()
