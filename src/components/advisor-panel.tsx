import { useEffect, useState } from "react";

type AdvisorData = {
  pushText: string;
  positions: { code: string; name: string; status: string; entryLimit: number; openPrice: number; stop: number; target: number; buyDate: string }[];
  stats: { closed: number; winRate: number; avgPnl: number };
};

/**
 * 赤轨统一投顾面板（嵌在今日页第一屏）
 * 只给 min 看：今日买卖指令 + 跟单持仓 + 直接提问框（连赤轨统一 /api/ask，不再另开聊天网页）。
 */
export function AdvisorPanel() {
  const [data, setData] = useState<AdvisorData | null>(null);
  const [q, setQ] = useState("");
  const [chat, setChat] = useState<{ role: "me" | "bot"; text: string }[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const load = () => fetch("/api/advisor", { cache: "no-store" }).then((r) => r.json()).then(setData).catch(() => {});
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, []);

  const ask = async () => {
    const text = q.trim();
    if (!text || loading) return;
    setQ("");
    setChat((c) => [...c, { role: "me", text }]);
    setLoading(true);
    try {
      const r = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      const d = await r.json();
      setChat((c) => [...c, { role: "bot", text: d.reply || "暂无回复" }]);
    } catch {
      setChat((c) => [...c, { role: "bot", text: "请求超时或失败，请重试。" }]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="border-2 border-brand bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-brand/5 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="bg-brand px-2 py-0.5 text-xs font-bold text-white">赤轨买卖指令</span>
          <h2 className="text-base font-bold text-fg">每天最多 5 只 · 没有就空仓 · 买卖都由赤轨喊你</h2>
        </div>
        {data && data.stats.closed > 0 && (
          <div className="text-xs text-muted">
            已跟单卖 {data.stats.closed} 笔 · 胜率 {data.stats.winRate}% · 均 {data.stats.avgPnl >= 0 ? "+" : ""}{data.stats.avgPnl}%
          </div>
        )}
      </div>

      <div className="p-4">
        <pre className="whitespace-pre-wrap font-sans text-sm leading-6 text-fg">
          {data?.pushText || "今日买卖指令生成中（每个交易日 08:50 自动推送微信并在此更新）…"}
        </pre>

        {data && data.positions.length > 0 && (
          <div className="mt-3 overflow-x-auto border border-line">
            <table className="w-full text-left text-xs">
              <thead className="bg-surface-2 text-muted">
                <tr>
                  <th className="px-2 py-1.5">标的</th>
                  <th className="px-2 py-1.5">状态</th>
                  <th className="px-2 py-1.5">买入/挂买价</th>
                  <th className="px-2 py-1.5">止损</th>
                  <th className="px-2 py-1.5">止盈目标</th>
                </tr>
              </thead>
              <tbody>
                {data.positions.map((p) => (
                  <tr key={p.code} className="border-t border-line">
                    <td className="px-2 py-1.5 font-medium">{p.name}（{p.code.replace(/^(sh|sz)/, "")}）</td>
                    <td className="px-2 py-1.5">{p.status === "open" ? "持有中" : "待成交挂单"}</td>
                    <td className="px-2 py-1.5">{p.status === "open" ? p.openPrice : p.entryLimit}</td>
                    <td className="px-2 py-1.5 text-warn">{p.stop}</td>
                    <td className="px-2 py-1.5 text-brand">{p.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* 提问区（统一走 /api/ask） */}
        <div className="mt-4 border-t border-dashed border-line pt-3">
          <div className="mb-2 text-xs font-semibold text-muted">直接问赤轨（想买什么、手里的票怎么办、为什么不买——实时查数据回复你）</div>
          {chat.length > 0 && (
            <div className="mb-2 flex max-h-64 flex-col gap-2 overflow-y-auto border border-line bg-surface-2 p-2 text-xs leading-5">
              {chat.map((m, i) => (
                <div key={i} className={m.role === "me" ? "text-brand font-medium" : "text-fg whitespace-pre-wrap"}>
                  {m.role === "me" ? "你：" : "赤轨："}
                  {m.text}
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") ask(); }}
              placeholder="例：今天买什么？/ 我手里的酒ETF要不要卖？"
              className="flex-1 border border-line bg-bg px-3 py-2 text-sm text-fg"
            />
            <button
              onClick={ask}
              disabled={loading}
              className="bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {loading ? "查询中…" : "提问"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
