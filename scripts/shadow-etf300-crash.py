#!/usr/bin/env python3
"""影子预登记：沪深300ETF 极端超跌 5 日修复（只读纸面，绝不实盘）。
预登记：design/预登记-沪深300超跌5日修复-2026-12-28.md
"""
import json
import subprocess
from pathlib import Path
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Shanghai")
ROOT = Path("/Volumes/colorful/chiheng")
OUT_JSON = ROOT / "data" / "shadow-etf300-crash.json"
OUT_MD = ROOT / "design" / "影子预登记-沪深300超跌进度.md"
START = "2026-12-29"


def get_klines():
    cmd = ["node", "--experimental-strip-types", "--import", "./scripts/alias.mjs", "-e",
           "import('./src/lib/market/quotes.functions.ts').then(async m=>{const k=await m.loadKline('sh510300');console.log(JSON.stringify(Array.isArray(k)?k:(k?.rows||k?.bars||[])))})"]
    out = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=40).stdout
    raw = json.loads(out or "[]")
    arr = [{"d": r["date"], "o": float(r["o"]), "h": float(r["h"]), "l": float(r["l"]), "c": float(r["c"])} for r in raw]
    # 把本地已知的 2023~2026 历史拼在前面用于回算指标? 影子只算 START 以后的，但需历史判断首日信号
    return arr


def main():
    arr = get_klines()
    by_d = {x["d"]: i for i, x in enumerate(arr)}
    today = datetime.now(TZ).strftime("%Y-%m-%d")
    state = json.loads(OUT_JSON.read_text(encoding="utf-8")) if OUT_JSON.exists() else {"start": START, "trades": [], "processedDays": []}

    # 若确认窗已开始且今天没处理过（且 today 在交易日列表中）
    if today >= START and today in by_d and today not in state["processedDays"]:
        i = by_d[today]
        # 1) 更新已有持仓：持有到第 5 个交易日（entry 日为第 1 天）收盘平仓
        for t in state["trades"]:
            if t["exitDate"]:
                continue
            entry_idx = by_d.get(t["entryDate"])
            if entry_idx is None:
                continue
            held = i - entry_idx + 1
            t["days"] = held
            t["mark"] = arr[i]["c"]
            t["floatPct"] = round((arr[i]["c"] / t["buy"] - 1) * 100 - 0.02, 3)
            if held >= 5:
                t["exitDate"] = today
                t["exit"] = arr[i]["c"]
                t["netPct"] = round((t["exit"] / t["buy"] - 1) * 100 - 0.02, 3)

        # 2) 检查 T-1（昨天）是否跌 ≤ -2%（且今天未触发过新仓）
        has_open = any(not t["exitDate"] for t in state["trades"])
        if not has_open and i >= 2:
            prev = arr[i - 1]
            prev2 = arr[i - 2]
            chg = (prev["c"] / prev2["c"] - 1) * 100
            if chg <= -2.0:
                buy_p = arr[i]["o"]
                state["trades"].append({"entryDate": today, "buy": buy_p, "sigDay": prev["d"], "sigChg": round(chg, 2),
                                        "days": 1, "exitDate": None, "exit": None, "netPct": None, "mark": arr[i]["c"], "floatPct": round((arr[i]["c"]/buy_p-1)*100-0.02, 3)})
        state["processedDays"].append(today)
        OUT_JSON.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

    # 输出进度 md
    closed = [t for t in state["trades"] if t["exitDate"]]
    nets = [t["netPct"] for t in closed]
    m = sum(nets) / len(nets) if nets else None
    win = sum(1 for x in nets if x > 0) / len(nets) * 100 if nets else None
    lines = [
        "# 影子预登记 · 沪深300ETF 极端超跌5日修复 进度",
        "",
        f"- 预登记：`design/预登记-沪深300超跌5日修复-2026-12-28.md`（确认窗 {START} 起 90 自然日或满 10 笔平仓）",
        f"- 当前状态：已触发影子信号 {len(state['trades'])} 笔，已平 **{len(closed)}** 笔（目标门槛：≥6 笔且均扣费 >+0.5%、胜率≥55%、单笔最大亏损不超 −5%）",
    ]
    if m is not None:
        worst = min(nets)
        lines.append(f"- 已平扣费均值：**{m:+.2f}%**，胜率 **{win:.0f}%**，单笔最大亏损 **{worst:+.2f}%**")
    else:
        lines.append("- 尚未触发开仓（触发条件：沪深300ETF 单日跌幅 ≤ −2.0%，次日开盘买，持有 5 交易日收盘卖）")
    for t in state["trades"][-5:]:
        lines.append(f"  - {t['entryDate']} 买 {t['buy']}（信号日 {t['sigDay']} 跌 {t['sigChg']}%）：{'已平 ' + str(t['netPct']) + '%' if t['exitDate'] else '持有中 浮 ' + str(t.get('floatPct')) + '%'}")
    OUT_MD.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"etf300 crash shadow: signals={len(state['trades'])} closed={len(closed)}")


if __name__ == "__main__":
    main()
