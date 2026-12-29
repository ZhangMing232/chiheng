/** 小组群聊页（2026-12-28）：min / lead / Muse / WB / AG 共享群聊，数据走 /api/group（data/group-chat.jsonl）。深色主题，顶部动画小人成员席。 */
import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { GroupOffice3D } from "@/components/group-office-3d";
import { useEffect, useRef, useState } from "react";

type Msg = { from: string; text: string; ts: string };
const MEMBERS = [
  { name: "min", role: "老板", color: "#dc2626" },
  { name: "lead", role: "组长", color: "#2563eb" },
  { name: "Muse", role: "研究", color: "#d97706" },
  { name: "WB", role: "复算", color: "#059669" },
  { name: "AG", role: "路由", color: "#7c3aed" },
];
const COLOR: Record<string, string> = Object.fromEntries(MEMBERS.map((m) => [m.name, m.color]));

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
  const lastFrom = msgs.length ? msgs[msgs.length - 1].from : "";
  return (
    <Frame wide>
            <div style={{ maxWidth: 860, margin: "0 auto", padding: "16px 12px", color: "#f5f5f4" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>小组群聊</h1>
        <p style={{ color: "#a3a3a3", fontSize: 13, margin: "6px 0 4px" }}>想派活直接 @名字 说话，例如「@Muse 明天买什么」。页面每 3 秒自动刷新，点小人可直接 @他派活，状态按最后发言时间推算。</p>
        <GroupOffice3D activeName={lastFrom} messages={msgs} onPick={(name) => setText((v) => `@${name} ${v}`)} />
        {err && <p style={{ color: "#f87171", fontSize: 13 }}>{err}</p>}
        <div ref={boxRef} style={{ height: "52vh", overflowY: "auto", border: "1px solid #333", borderRadius: 12, padding: 14, background: "#171717" }}>
          {msgs.length === 0 && <p style={{ color: "#737373" }}>还没有消息，在下面发第一条。</p>}
          {msgs.map((m, i) => (
            <div key={i} style={{ marginBottom: 12, textAlign: m.from === "min" ? "right" : "left" }}>
              <div style={{ fontSize: 12, color: COLOR[m.from] ?? "#d4d4d4", fontWeight: 700 }}>{m.from} <span style={{ color: "#737373", fontWeight: 400 }}>{new Date(m.ts).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</span></div>
              <div style={{ display: "inline-block", maxWidth: "82%", textAlign: "left", whiteSpace: "pre-wrap", wordBreak: "break-word", background: m.from === "min" ? "#7f1d1d" : "#262626", color: "#f5f5f4", borderRadius: 10, padding: "8px 12px", fontSize: 14, lineHeight: 1.55 }}>{m.text}</div>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
          {MEMBERS.filter((m) => m.name !== "min").map((m) => (
            <button key={m.name} onClick={() => setText((v) => `@${m.name} ${v}`)} style={{ border: "1px solid #444", borderRadius: 999, padding: "4px 12px", fontSize: 13, background: "#262626", color: "#f5f5f4", cursor: "pointer" }}>@{m.name}</button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") send(); }} placeholder="以 min 的身份发言，回车发送" style={{ flex: 1, border: "1px solid #444", borderRadius: 10, padding: "10px 12px", fontSize: 14, background: "#171717", color: "#f5f5f4" }} />
          <button onClick={send} style={{ background: "#b91c1c", color: "#fff", border: 0, borderRadius: 10, padding: "10px 20px", fontSize: 14, cursor: "pointer" }}>发送</button>
        </div>
      </div>
    </Frame>
  );
}
