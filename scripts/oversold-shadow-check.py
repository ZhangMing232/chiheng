#!/usr/bin/env python3
"""宽基超跌影子记账（预登记 design/预登记-宽基超跌-2026-12-29.md）。
每日收盘后运行：检查 510300/510050 最近交易日跌幅，触发则记影子样本，
持有期满后补结算。只记账，不下单。数据：腾讯 ifzq 日K。"""
import json, urllib.request
from pathlib import Path

ROOT = Path('/Volumes/colorful/chiheng')
LEDGER = ROOT / 'data/group-work/oversold-shadow.jsonl'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def kline(code, count=15):
    url = f'https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param={code},day,,,{count}'
    d = json.loads(opener.open(url, timeout=15).read().decode())
    node = d['data'][code]
    bars = node.get('day') or node.get('qfqday') or []
    return [{'date': b[0], 'o': float(b[1]), 'c': float(b[2])} for b in bars]

def load():
    if not LEDGER.exists(): return []
    return [json.loads(l) for l in LEDGER.read_text().splitlines() if l.strip()]

def save(rows):
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    LEDGER.write_text('\n'.join(json.dumps(r, ensure_ascii=False) for r in rows) + ('\n' if rows else ''))

def main():
    rows = load()
    seen = {(r['code'], r['triggerDate']) for r in rows}
    for code, hold in [('sh510300', 1), ('sh510050', 5)]:
        bars = kline(code)
        for i in range(1, len(bars)):
            drop = (bars[i]['c'] / bars[i-1]['c'] - 1) * 100
            if drop > -2.0 or bars[i]['date'] < '2026-12-29':
                continue
            if (code, bars[i]['date']) in seen:
                continue
            rows.append({'code': code, 'triggerDate': bars[i]['date'], 'dropPct': round(drop, 2),
                         'holdDays': hold, 'buyDate': None, 'buyOpen': None, 'sellDate': None,
                         'sellClose': None, 'netPct': None, 'status': 'pending'})
            print('trigger', code, bars[i]['date'], round(drop, 2))
        # 结算：买入=触发后第1个交易日开盘，卖出=买入日后 hold-1 个交易日收盘
        by_date = {b['date']: idx for idx, b in enumerate(bars)}
        for r in rows:
            if r['code'] != code or r['status'] == 'settled':
                continue
            idx = by_date.get(r['triggerDate'])
            if idx is None or idx + r['holdDays'] >= len(bars):
                continue
            buy = bars[idx + 1]; sell = bars[idx + r['holdDays']]
            r.update(buyDate=buy['date'], buyOpen=buy['o'], sellDate=sell['date'], sellClose=sell['c'],
                     netPct=round((sell['c'] / buy['o'] - 1 - 0.0002) * 100, 3), status='settled')
            print('settled', code, r['triggerDate'], r['netPct'])
    save(rows)
    settled = [r for r in rows if r['status'] == 'settled' and r['code'] == 'sh510300']
    print(f"shadow ledger: {len(rows)} rows, 510300 settled {len(settled)}")

if __name__ == '__main__':
    main()
