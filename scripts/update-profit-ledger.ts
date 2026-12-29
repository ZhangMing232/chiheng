// 赤轨赚钱账本：真钱口径=排除 strategyId 非空（纸面）与 variant=foresight，扣往返费 0.302%。
// 账本无金额字段，累计/回撤为等权百分点口径，不是账户净值；跟单可执行率暂无数据，如实标注。
import { readFileSync, writeFileSync } from 'node:fs';
const d = JSON.parse(readFileSync('data/books/dev-user.json', 'utf8'));
let t: any[] = [];
d.days.forEach((day: any) => day.trades.forEach((x: any) => t.push({ ...x, date: day.date })));
const real = t.filter((x) => !x.strategyId && x.variant !== 'foresight');
const closed = real.filter((x) => x.exit != null);
const open = real.filter((x) => x.exit == null);
const net = (x: any) => (x.exit / x.entry - 1 - 0.00302) * 100;
const avg = (a: any[]) => (a.length ? a.reduce((s, x) => s + net(x), 0) / a.length : 0);
const sum = (a: any[]) => a.reduce((s, x) => s + net(x), 0);
const cut = new Date(Date.now() - 30 * 864e5);
const recent = closed.filter((x) => new Date(x.exitDate || x.date) >= cut);
const wins = closed.filter((x) => net(x) > 0);
const losses = closed.filter((x) => net(x) <= 0);
const payoff = losses.length && avg(losses) !== 0 ? Math.abs(avg(wins) / avg(losses)) : 0;
const byExit = [...closed].sort((a, b) => String(a.exitDate || a.date).localeCompare(String(b.exitDate || b.date)));
let cum = 0, peak = 0, mdd = 0;
for (const x of byExit) { cum += net(x); peak = Math.max(peak, cum); mdd = Math.min(mdd, cum - peak); }
const worst = closed.length ? Math.min(...closed.map(net)) : 0;
const group = (arr: any[], key: (x: any) => string) => {
  const m = new Map<string, any[]>();
  arr.forEach((x) => { const k = key(x) || '(无)'; m.set(k, [...(m.get(k) || []), x]); });
  return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
};
const today = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
const lines = [
  '# 赤轨赚钱账本',
  '',
  `更新：${today}（脚本 scripts/update-profit-ledger.ts 自动生成，勿手改）`,
  '口径：真钱=排除纸面（strategyId 非空）与 foresight；扣往返费 0.302%；账本无金额字段，累计/回撤为等权百分点，非账户净值。',
  '',
  '## 五项指标',
  `- 累计净收益（等权）：${sum(closed).toFixed(1)}pp，${closed.length} 笔，均 ${avg(closed).toFixed(2)}%`,
  `- 近30日净收益（等权）：${sum(recent).toFixed(1)}pp，${recent.length} 笔，均 ${avg(recent).toFixed(2)}%`,
  `- 胜率 / 盈亏比：${(wins.length / Math.max(closed.length, 1) * 100).toFixed(1)}% / ${payoff.toFixed(2)}（赢均 ${avg(wins).toFixed(2)}%，亏均 ${avg(losses).toFixed(2)}%）`,
  `- 最大回撤（等权累计曲线）：${mdd.toFixed(1)}pp；单笔最差 ${worst.toFixed(1)}%（单笔口径，非账户回撤）`,
  '- 跟单可执行率：暂无数据（意见与实际成交对照未建账，待补）',
  `- 未平仓：${open.length} 笔（停新仓期间只结算存量）`,
  '',
  '## 近30日按 variant',
  ...group(recent, (x) => x.variant || x.style).map(([k, a]) => `- ${k}：${a.length} 笔，均 ${avg(a).toFixed(2)}%，胜率 ${(a.filter((x) => net(x) > 0).length / a.length * 100).toFixed(0)}%`),
  '',
  '## 未平仓按 variant',
  ...group(open, (x) => x.variant || x.style).map(([k, a]) => `- ${k}：${a.length} 笔`),
  '',
  '结论口径：以上指标转正前，不宣称任何策略能赚钱。',
  '',
];
const md = lines.join('\n');
writeFileSync('design/赤轨赚钱账本.md', md);
console.log(md);
