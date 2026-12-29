import { useEffect, useRef, useState } from "react";

type Msg = { id: string; from: string; text: string; ts: string };
type MemberState = { status: string; note: string };
type TeamMember = { key: string; name: string; status: string; task: string; done: string; blocked: string };

const NAMES: Record<string, string> = { lead: "小深", WB: "巴迪", AG: "安迪", Muse: "Muse", min: "min" };
const COLORS: Record<string, string> = {
  min: "text-brand font-bold",
  lead: "text-emerald-600 font-semibold",
  Muse: "text-fuchsia-600 font-semibold",
  WB: "text-amber-600 font-semibold",
  AG: "text-sky-600 font-semibold",
  系统: "text-muted",
};

/**
 * 四人真群聊面板（嵌在今日页）：min 说话四人可见，@谁谁回答，不@大家讨论。
 */
export function GroupRoomPanel() {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [members, setMembers] = useState<Record<string, MemberState>>({});
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const load = async () => {
    try {
      const r = await fetch("/api/room", { cache: "no-store" });
      const d = await r.json();
      setMsgs(d.messages || []);
      setMembers(d.members || {});
      const tr = await fetch("/api/team", { cache: "no-store" });
      const td = await tr.json();
      setTeam(td.members || []);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [msgs.length]);

  const insertAt = (tag: string) => {
    setText((t) => (t.includes(tag) ? t : `${tag} ${t}`.trim()));
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setText("");
    setSending(true);
    try {
      await fetch("/api/room", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "min", text: t }) });
      await load();
    } finally {
      setSending(false);
    }
  };

  const onlineBadges = [
    { key: "lead", label: "小深" },
    { key: "Muse", label: "Muse" },
    { key: "WB", label: "巴迪" },
    { key: "AG", label: "安迪" },
  ];

  return (
    <section className="border border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-2 text-sm font-bold">
          <span>四人小组群聊</span>
          <span className="text-xs font-normal text-muted">（你是 boss · @谁 谁答 · 不 @ 大家一起接话讨论）</span>
        </div>
        <div className="flex flex-wrap gap-2 text-[11px]">
          {onlineBadges.map((b) => {
            const st = members[b.key]?.status;
            const busy = st === "busy";
            return (
              <span key={b.key} className="inline-flex items-center gap-1 border border-line px-1.5 py-0.5 text-muted">
                <span className={`inline-block h-2 w-2 rounded-full ${busy ? "bg-amber-500 animate-pulse" : "bg-emerald-500"}`} />
                {b.label}{busy ? "发言中" : "在线"}
              </span>
            );
          })}
        </div>
      </div>

      {team.length > 0 && (
        <div className="grid grid-cols-2 gap-2 border-b border-line px-4 py-3 lg:grid-cols-4">
          {team.map((m) => (
            <div key={m.key} className="border border-line bg-bg/40 px-3 py-2 text-xs leading-5">
              <div className="flex items-center gap-1.5 font-bold text-fg">
                <span className={`inline-block h-2 w-2 rounded-full ${m.blocked ? "bg-red-500" : m.status === "working" ? "bg-amber-500 animate-pulse" : "bg-emerald-500"}`} />
                {m.name}<span className="font-normal text-muted">{m.blocked ? "卡住" : m.status === "working" ? "工作中" : "空闲"}</span>
              </div>
              <div className="text-fg">在做：{m.task}</div>
              <div className="text-muted">已做：{m.done}</div>
              {m.blocked && <div className="text-red-500">卡在：{m.blocked}</div>}
            </div>
          ))}
        </div>
      )}
      <div ref={listRef} className="h-72 overflow-y-auto bg-bg/40 px-4 py-3 text-sm leading-6">
        {msgs.length === 0 && <div className="text-xs text-muted">群聊已就绪。直接说话我们大家都能看到；点下面按钮指定谁回答。</div>}
        {msgs.map((m) => {
          const cls = COLORS[m.from] ?? "text-fg font-semibold";
          const isSys = m.from === "系统";
          if (isSys) {
            return (
              <div key={m.id} className="my-2 text-center text-xs text-muted">— {m.text} —</div>
            );
          }
          return (
            <div key={m.id} className="my-2 border-b border-line/40 pb-2 last:border-b-0">
              <span className={cls}>{NAMES[m.from] ?? m.from}</span>
              <span className="ml-2 text-[11px] text-muted">{(m.ts || "").slice(11, 16)}</span>
              <div className="whitespace-pre-wrap break-words text-fg">{m.text}</div>
            </div>
          );
        })}
      </div>

      <div className="border-t border-line p-3">
        <div className="mb-2 flex flex-wrap gap-1.5 text-xs">
          {[["@Muse", "@Muse"], ["@AG", "@安迪"], ["@WB", "@巴迪"], ["@lead", "@小深"], ["大家一起", "大家一起"]].map(([tag, label]) => (
            <button
              key={tag}
              type="button"
              onClick={() => {
                if (tag === "大家一起") {
                  setText((t) => (t.includes("大家") ? t : `大家各抒己见：${t}`));
                } else insertAt(tag);
              }}
              className="border border-line bg-surface-2 px-2 py-1 text-fg hover:border-brand"
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") send(); }}
            placeholder="在群里说话（不 @ 我们四个都能看到并接话；@Muse 则只让她先答）…"
            className="flex-1 border border-line bg-bg px-3 py-2 text-sm text-fg"
          />
          <button type="button" onClick={send} disabled={sending} className="bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            发群里
          </button>
        </div>
      </div>
    </section>
  );
}
