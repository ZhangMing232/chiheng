/** 小组群聊页（2026-12-28）：min / lead / Muse / WB / AG 共享群聊，数据走 /api/group（data/group-chat.jsonl）。 */
import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { useEffect, useRef, useState } from "react";

type Msg = { from: string; text: string; ts: string };
const MEMBERS = ["min", "lead", "Muse", "WB", "AG"];
const COLOR: Record<string, string> = { min: "#b91c1c", lead: "#1d4ed8", Muse: "#b45309", WB: "#047857", AG: "#6d28d9" };

export const Route = createFileRoute("/group")({ component: GroupPage });

function GroupPage() {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);
  const load = async () => {
    try {
      const r = await fetch("/api/group");
      const d = await r.json();
      if (Array.isArray(d)) { setMsgs(d); setErr(""); }
    } catch { setErr("连不上群聊接口，稍等自动重试"); }
  };
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  useEffect(() => { const b = boxRef.current; if (b) b.scrollTop = b.scrollHeight; }, [msgs.length]);
  const send = async () => {
    const t = text.trim(); if (!t) return;
    setText("");
    try {
      await fetch("/api/group", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "min", text: t }) });
      load();
    } catch { setErr("发送失败，再试一次"); setText(t); }
  };
  return (
    <Frame wide>
      <div style={{ maxWidth: 860, margin: "0 auto", padding: "16px 12px" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>小组群聊</h1>
        <p style={{ color: "#666", fontSize: 13, margin: "6px 0 12px" }}>成员：{MEMBERS.join(" · ")}。想派活直接 @名字 说话，例如「@Muse 明天买什么」。页面每 3 秒自动刷新。</p>
        {err && <p style={{ color: "#b91c1c", fontSize: 13 }}>{err}</p>}
        <div ref={boxRef} style={{ height: "58vh", overflowY: "auto", border: "1px solid #e5e5e5", borderRadius: 12, padding: 14, background: "#fff" }}>
          {msgs.length === 0 && <p style={{ color: "#999" }}>还没有消息，在下面发第一条。</p>}
          {msgs.map((m, i) => (
            <div key={i} style={{ marginBottom: 12, textAlign: m.from === "min" ? "right" : "left" }}>
              <div style={{ fontSize: 12, color: COLOR[m.from] ?? "#555", fontWeight: 700 }}>{m.from} <span style={{ color: "#aaa", fontWeight: 400 }}>{new Date(m.ts).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</span></div>
              <div style={{ display: "inline-block", maxWidth: "82%", textAlign: "left", whiteSpace: "pre-wrap", wordBreak: "break-word", background: m.from === "min" ? "#fef2f2" : "#f5f5f4", borderRadius: 10, padding: "8px 12px", fontSize: 14, lineHeight: 1.55 }}>{m.text}</div>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
          {MEMBERS.filter((m) => m !== "min").map((m) => (
            <button key={m} onClick={() => setText((v) => `@${m} ${v}`)} style={{ border: "1px solid #ddd", borderRadius: 999, padding: "4px 12px", fontSize: 13, background: "#fff", cursor: "pointer" }}>@{m}</button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") send(); }} placeholder="以 min 的身份发言，回车发送" style={{ flex: 1, border: "1px solid #ddd", borderRadius: 10, padding: "10px 12px", fontSize: 14 }} />
          <button onClick={send} style={{ background: "#b91c1c", color: "#fff", border: 0, borderRadius: 10, padding: "10px 20px", fontSize: 14, cursor: "pointer" }}>发送</button>
        </div>
      </div>
    </Frame>
  );
}
