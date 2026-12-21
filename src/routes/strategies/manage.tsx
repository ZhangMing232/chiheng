/**
 * 策略管理：AI 帮写 + 手工表达式 + 策略列表。
 * 从 /arena 拆出来的子页面。
 */

import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Frame } from "@/components/screener/nav";
import { Panel } from "@/components/terminal";
import { SectionTabs } from "@/components/section-tabs";
import { SCREENER_SUB_TABS } from "@/lib/ui/strategy-tabs";
import { Swords, Plus, Trash2, Sparkles, WandIcon } from "lucide-react";
import { expressNaturalLanguage, getUserStrategies, saveUserStrategies, type UserStrategy } from "@/lib/market/quotes.functions";
import { validateFactorExpr } from "@/lib/market/factor-expr";
import { PixelHeader } from "@/components/pixel-header";

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }


function ArenaStrategies() {
  const { data: strategies, isError: loadFailed } = useQuery({
    queryKey: ["arenaStrategies"],
    queryFn: async () => await getUserStrategies(),
    refetchInterval: 120000,
  });
  const [list, setList] = useState<UserStrategy[]>(strategies ?? []);
  // 查询是异步的：挂载时 strategies 还是 []，等 server function 返回后要把列表同步进来，
  // 否则文件里的策略永远不会显示（只靠 add/remove 改内存里的 list）。
  useEffect(() => { if (strategies) setList(strategies); }, [strategies]);

  const [mode, setMode] = useState<"ai" | "manual">("ai");
  const [showForm, setShowForm] = useState(false);
  const [nl, setNl] = useState(""); const [aiExpr, setAiExpr] = useState(""); const [aiBusy, setAiBusy] = useState(false); const [aiError, setAiError] = useState("");
  const [manualExpr, setManualExpr] = useState(""); const [exprError, setExprError] = useState("");
  const [name, setName] = useState(""); const [dir, setDir] = useState<1 | -1>(1);
  const [holdDays, setHoldDays] = useState(5); const [stopPct, setStopPct] = useState(""); const [targetPct, setTargetPct] = useState("");
  const [note, setNote] = useState(""); const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saveSuccess, setSaveSuccess] = useState("");
  const expr = mode === "ai" ? aiExpr : manualExpr;

  async function generateExpr() {
    if (!nl.trim()) return; setAiBusy(true); setAiError(""); setAiExpr(""); setExprError("");
    try { const res = await expressNaturalLanguage({ data: { q: nl.trim() } }); if (res.ok) setAiExpr(res.expr); else setAiError(res.error ?? "生成失败"); } catch (e) { setAiError(e instanceof Error ? e.message : String(e)); } finally { setAiBusy(false); }
  }
  function validateManual() { const r = validateFactorExpr(manualExpr.trim()); setExprError(r.ok ? "" : (r as { ok: false; error: string }).error); }
  async function add(e: FormEvent) {
    e.preventDefault(); if (!name.trim() || !expr.trim()) return;
    const r = validateFactorExpr(expr.trim()); if (!r.ok) { setExprError((r as { ok: false; error: string }).error); return; }
    const entry: UserStrategy = { id: uid(), name: name.trim(), expr: expr.trim(), direction: dir, holdDays, stopPct: stopPct ? Number(stopPct) : null, targetPct: targetPct ? Number(targetPct) : null, note: note.trim(), source: mode, createdAt: new Date().toISOString().slice(0, 10) };
    const next = [entry, ...list]; setSaving(true); setSaveError(""); setSaveSuccess("");
    try {
      await saveUserStrategies({ data: next });
      setList(next);
      setName(""); setNl(""); setAiExpr(""); setManualExpr(""); setNote(""); setStopPct(""); setTargetPct(""); setExprError(""); setShowForm(false);
      setSaveSuccess("规则草稿已保存到研究清单；目前不会加入选股、回测或跟单。");
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "策略保存失败");
    } finally {
      setSaving(false);
    }
  }
  async function remove(strategy: UserStrategy) {
    if (!window.confirm(`确定删除「${strategy.name}」吗？`)) return;
    const next = list.filter((item) => item.id !== strategy.id);
    setSaving(true); setSaveError(""); setSaveSuccess("");
    try {
      await saveUserStrategies({ data: next });
      setList(next);
      setSaveSuccess(`已从研究清单删除「${strategy.name}」。`);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "策略删除失败");
    } finally {
      setSaving(false);
    }
  }
  function tabClass(active: boolean) { return "rounded border px-2 py-1 text-xs transition " + (active ? "border-brand text-fg" : "border-line text-muted hover:text-fg"); }

  return (
    <Frame aside="策略" wide decorHeader={false}>
      <Panel title="自定义策略草稿" note="AI 帮写或手工编写规则表达式；保存后只进入研究清单。">
        <div className="flex flex-col gap-4 px-4 py-3">
          <PixelHeader label="STRATEGY // MANAGE" meta="规则草稿 · 自然语言或表达式，保存前校验" />
          <SectionTabs tabs={SCREENER_SUB_TABS} ariaLabel="策略子页面" />
          <p className="rounded border border-warn/40 bg-warn-soft px-3 py-2 text-xs leading-relaxed text-muted">
            这里保存的是研究规则草稿，目前尚未接入策略选股、正式回测或跟单建仓。名字和参数不会自动创建一套正在运行的策略。
          </p>

          <div>
            <button type="button" aria-expanded={showForm} aria-controls="user-strategy-form" onClick={() => setShowForm(!showForm)} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-sm"><Plus size={14} />{showForm ? "收起草稿表单" : "新增规则草稿"}</button>
          </div>

          {showForm && (
            <form id="user-strategy-form" onSubmit={add} className="flex flex-col gap-3 rounded border border-line bg-surface2 p-3">
              <div className="flex items-center gap-1">
                <button type="button" aria-pressed={mode === "ai"} onClick={() => { setMode("ai"); setExprError(""); }} className={tabClass(mode === "ai")}><WandIcon size={12} className="mr-1 inline" />AI 帮写</button>
                <button type="button" aria-pressed={mode === "manual"} onClick={() => { setMode("manual"); setExprError(""); }} className={tabClass(mode === "manual")}>手工表达式</button>
              </div>
              {mode === "ai" ? (
                <div className="flex flex-col gap-2">
                  <label htmlFor="strategy-natural-language" className="text-xs text-muted">描述想筛出的股票特征</label>
                  <input id="strategy-natural-language" type="text" value={nl} onChange={(e) => setNl(e.target.value)} placeholder='例如：「近两个月下跌后缩量止跌」' className="rounded border border-line bg-transparent px-2 py-1.5 text-sm" />
                  <button type="button" onClick={generateExpr} disabled={aiBusy || !nl.trim()} className="self-start inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-1 text-xs disabled:opacity-40"><Sparkles size={12} className="text-brand" />{aiBusy ? "AI 思考中…" : "生成表达式"}</button>
                  {aiExpr && <div className="rounded border border-line bg-surface px-2 py-1.5 text-xs"><span className="text-muted">生成的规则表达式</span><code className="mt-1 block select-all font-mono text-fg">{aiExpr}</code></div>}
                  {aiError && <div role="alert" className="rounded border border-warn/50 bg-warn-soft px-2 py-1.5 text-xs text-warn">{aiError}</div>}
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <label htmlFor="strategy-manual-expression" className="text-xs text-muted">规则表达式</label>
                  <textarea id="strategy-manual-expression" value={manualExpr} onChange={(e) => { setManualExpr(e.target.value); setExprError(""); }} onBlur={validateManual} placeholder="例如：d60 * -1 - volShrink" rows={2} className="rounded border border-line bg-transparent px-2 py-1.5 font-mono text-xs" />
                </div>
              )}
              {exprError && <p role="alert" className="text-xs text-warn">表达式未通过校验：{exprError}</p>}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
                <label className="flex flex-col gap-1 text-xs text-muted">草稿名称
                  <input type="text" value={name} onChange={(e) => setName(e.target.value)} className="min-w-0 rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg" required />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted">因子方向
                  <select value={dir} onChange={(e) => setDir(Number(e.target.value) as 1 | -1)} className="rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg"><option value={1}>正向 · 越大越优</option><option value={-1}>反向 · 越小越优</option></select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted">持有天数
                  <input type="number" value={holdDays} onChange={(e) => setHoldDays(Number(e.target.value) || 5)} className="rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg" min={1} max={60} />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted">止损比例（可选）
                  <input type="number" value={stopPct} onChange={(e) => setStopPct(e.target.value)} className="rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg" min={0.5} max={20} step={0.5} placeholder="不设" />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted">止盈比例（可选）
                  <input type="number" value={targetPct} onChange={(e) => setTargetPct(e.target.value)} className="rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg" min={1} max={50} step={1} placeholder="不设" />
                </label>
              </div>
              <label className="flex flex-col gap-1 text-xs text-muted">研究备注（可选）
                <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className="rounded border border-line bg-transparent px-2 py-1.5 text-sm text-fg" />
              </label>
              <button type="submit" disabled={saving || !expr.trim() || !name.trim()} className="self-start rounded-full border border-line bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-40">{saving ? "保存中…" : "保存到研究清单"}</button>
            </form>
          )}

          {saveError ? <p role="alert" className="rounded border border-warn/50 px-3 py-2 text-xs text-warn">保存失败：{saveError}</p> : null}
          {saveSuccess ? <p role="status" className="rounded border border-line px-3 py-2 text-xs text-muted">{saveSuccess}</p> : null}
          <div className="flex flex-col gap-2">
            {loadFailed ? <p role="alert" className="text-sm text-warn">策略清单读取失败。{strategies ? "当前保留上次成功读取的内容。" : "请检查本机数据文件后重试。"}</p> : null}
            {!loadFailed && list.length === 0 && strategies ? <p className="text-sm text-muted">还没有策略。点「添加策略」。</p> : null}
            {list.map((s) => (
              <div key={s.id} className="flex flex-col gap-1 rounded border border-line bg-surface p-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Swords size={16} className="text-brand" />
                    <span className="font-medium text-sm">{s.name}</span>
                    <span className="rounded bg-surface2 px-1.5 py-0.5 text-[12px] text-muted">仅保存</span>
                    <span className="rounded bg-surface2 px-1.5 py-0.5 text-[12px] text-muted">{s.source === "ai" ? "AI 起草" : "手工起草"}</span>
                  </div>
                  <button type="button" aria-label={`删除${s.name}策略`} disabled={saving} onClick={() => void remove(s)} className="text-muted hover:text-up disabled:opacity-40"><Trash2 size={14} /></button>
                </div>
                <code className="rounded bg-surface2 px-2 py-0.5 font-mono text-xs text-fg select-all">{s.expr}</code>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                  <span>持有 {s.holdDays} 天</span>
                  {s.stopPct != null && <span>止损 -{s.stopPct}%</span>}
                  {s.targetPct != null && <span>止盈 +{s.targetPct}%</span>}
                  <span>{s.createdAt}</span>
                  {s.note && <span className="w-full text-[12px] opacity-70">📝 {s.note}</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Panel>
    </Frame>
  );
}

export const Route = createFileRoute("/strategies/manage")({ component: ArenaStrategies });
