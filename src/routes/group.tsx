/** 小组群聊页（2026-12-28）：min / lead / Muse / WB / AG 共享群聊，数据走 /api/group（data/group-chat.jsonl）。深色主题，顶部动画小人成员席。 */
import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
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

function Person({ name, role, color, active, delay }: { name: string; role: string; color: string; active: boolean; delay: number }) {
  return (
    <div style={{ textAlign: "center", width: 76 }}>
      <div style={{ position: "relative", height: 86, animation: `grp-bob 2.4s ease-in-out ${delay}s infinite`, transformStyle: "preserve-3d" }}>
        <div style={{ width: 34, height: 34, borderRadius: "50%", background: "#fcd9b8", margin: "0 auto", position: "relative", boxShadow: "inset -6px -4px 0 rgba(0,0,0,.15)" }}>
          <div style={{ position: "absolute", top: 13, left: 8, width: 5, height: 5, borderRadius: "50%", background: "#111" }} />
          <div style={{ position: "absolute", top: 13, right: 8, width: 5, height: 5, borderRadius: "50%", background: "#111" }} />
          <div style={{ position: "absolute", top: 21, left: 12, width: 10, height: 5, borderBottom: "2px solid #111", borderRadius: "50%" }} />
        </div>
        <div style={{ width: 44, height: 38, borderRadius: "14px 14px 8px 8px", background: color, margin: "3px auto 0", boxShadow: "inset -8px -6px 0 rgba(0,0,0,.25)", position: "relative" }}>
          <div style={{ position: "absolute", top: 6, left: -13, width: 11, height: 26, borderRadius: 6, background: color, transform: "rotate(18deg)", transformOrigin: "top center", animation: active ? `grp-wave 1s ease-in-out ${delay}s infinite` : undefined }} />
          <div style={{ position: "absolute", top: 6, right: -13, width: 11, height: 26, borderRadius: 6, background: color, transform: "rotate(-18deg)", transformOrigin: "top center" }} />
        </div>
        <div style={{ width: 52, height: 8, borderRadius: "50%", background: "rgba(0,0,0,.45)", margin: "4px auto 0" }} />
      </div>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#f5f5f4", marginTop: 2 }}>
        <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: active ? "#22c55e" : "#525252", marginRight: 5 }} />
        {name}
      </div>
      <div style={{ fontSize: 11, color: "#a3a3a3" }}>{role}{active ? " · 刚发言" : ""}</div>
    </div>
  );
}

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
      <style>{`@keyframes grp-bob{0%,100%{transform:translateY(0) rotateY(-6deg)}50%{transform:translateY(-7px) rotateY(6deg)}}@keyframes grp-wave{0%,100%{transform:rotate(18deg)}50%{transform:rotate(55deg)}}`}</style>
      <div style={{ maxWidth: 860, margin: "0 auto", padding: "16px 12px", color: "#f5f5f4" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>小组群聊</h1>
        <p style={{ color: "#a3a3a3", fontSize: 13, margin: "6px 0 4px" }}>想派活直接 @名字 说话，例如「@Muse 明天买什么」。页面每 3 秒自动刷新，刚发言的小人会挥手。</p>
        <div style={{ display: "flex", justifyContent: "space-around", flexWrap: "wrap", gap: 8, padding: "14px 6px 10px", margin: "10px 0", border: "1px solid #333", borderRadius: 14, background: "linear-gradient(180deg,#1c1c1e,#141414)", perspective: 600 }}>
          {MEMBERS.map((m, i) => (
            <Person key={m.name} {...m} active={lastFrom === m.name || (m.name === "lead" && lastFrom.startsWith("lead"))} delay={i * 0.35} />
          ))}
        </div>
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
