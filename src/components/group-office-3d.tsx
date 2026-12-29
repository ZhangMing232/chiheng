/** 3D 小组办公室（2026-12-29）：成员状态机——工作/沟通/摸鱼/下线，各有动作与头顶气泡；群里刚发言者切沟通。 */
import { useEffect, useRef } from "react";

const MEMBERS = [
  { name: "min", role: "老板", color: 0xdc2626 },
  { name: "lead", role: "组长", color: 0x2563eb },
  { name: "Muse", role: "研究", color: 0xd97706 },
  { name: "WB", role: "复算", color: 0x059669 },
  { name: "AG", role: "路由", color: 0x7c3aed },
];
type Status = "working" | "talking" | "slacking" | "offline";
const BUBBLE: Record<Status, string> = { working: "···", talking: "💬", slacking: "Zzz", offline: "✕" };

function textSprite(THREE: any, draw: (ctx: CanvasRenderingContext2D) => void, w = 256, h = 80, sx = 1.7, sy = 0.53) {
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  draw(canvas.getContext("2d")!);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true }));
  sprite.scale.set(sx, sy, 1);
  return { sprite, canvas };
}

export type OfficeMsg = { from: string; text: string; ts: string };
export function GroupOffice3D({ activeName, messages = [], onPick }: { activeName: string; messages?: OfficeMsg[]; onPick?: (name: string) => void }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(activeName);
  activeRef.current = activeName;
  const msgsRef = useRef(messages);
  msgsRef.current = messages;
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const THREE = await import("three");
      if (disposed || !mountRef.current) return;
      const mount = mountRef.current;
      const width = mount.clientWidth || 820;
      const height = 360;
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x101014);
      scene.fog = new THREE.Fog(0x101014, 18, 34);
      const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100);
      const renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setSize(width, height);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.shadowMap.enabled = true;
      mount.appendChild(renderer.domElement);
      scene.add(new THREE.AmbientLight(0xffffff, 0.75));
      const sun = new THREE.DirectionalLight(0xfff2dd, 1.6);
      sun.position.set(6, 10, 6); sun.castShadow = true; scene.add(sun);
      const fill = new THREE.PointLight(0x88aaff, 18, 30);
      fill.position.set(-7, 5, 4); scene.add(fill);
      const mat = (color: number, rough = 0.8) => new THREE.MeshStandardMaterial({ color, roughness: rough });
      const box = (w: number, h: number, d: number, color: number, x = 0, y = 0, z = 0) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
        m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true; return m;
      };
      scene.add(box(17, 0.2, 10, 0x232329, 0, -0.1, 0));
      scene.add(box(15.6, 0.06, 6.4, 0x2e2a3a, 0, 0.03, 0.4));
      scene.add(box(17, 6, 0.2, 0x1a1a21, 0, 3, -4.6));
      for (let i = 0; i < 4; i++) {
        const win = box(3.1, 2.6, 0.08, 0x27435f, -6 + i * 4, 3.6, -4.45);
        (win.material as any).emissive = new THREE.Color(0x1c3550); scene.add(win);
      }
      scene.add(box(4.6, 2.0, 0.08, 0xe8e6df, 0, 3.1, -4.42));
      for (const px of [-7.6, 7.6]) {
        scene.add(box(0.55, 0.7, 0.55, 0x8a4b2a, px, 0.35, -3.4));
        const leaves = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.7, 8), mat(0x2f7d4f));
        leaves.position.set(px, 1.55, -3.4); leaves.castShadow = true; scene.add(leaves);
      }

      type Person = {
        name: string; color: number; person: any; head: any; armL: any; armR: any;
        screen: any; bodyMats: any[]; bubble: any; bubbleCanvas: HTMLCanvasElement; phone: any;
        status: Status; partner: number; until: number; phase: number; x: number; z: number;
      };
      const people: Person[] = [];
      const drawBubble = (p: Person) => {
        const ctx = p.bubbleCanvas.getContext("2d")!;
        ctx.clearRect(0, 0, 160, 110);
        ctx.fillStyle = "rgba(245,245,244,0.95)";
        ctx.beginPath(); ctx.roundRect(18, 8, 124, 66, 20); ctx.fill();
        ctx.beginPath(); ctx.moveTo(66, 72); ctx.lineTo(80, 96); ctx.lineTo(94, 72); ctx.closePath(); ctx.fill();
        ctx.fillStyle = "#171717"; ctx.textAlign = "center";
        const last = [...msgsRef.current].reverse().find((m) => m.from === p.name || (p.name === "lead" && m.from.startsWith("lead")));
        if (p.status === "talking" && last) {
          ctx.font = "bold 25px sans-serif";
          const snippet = last.text.replace(/\s+/g, " ").slice(0, 7);
          ctx.fillText(snippet + (last.text.length > 7 ? "…" : ""), 80, 54);
        } else {
          ctx.font = "bold 40px sans-serif";
          ctx.fillText(BUBBLE[p.status], 80, 56);
        }
        p.bubble.material.map.needsUpdate = true;
      };
      MEMBERS.forEach((member, i) => {
        const x = (i - 2) * 3.15;
        const z = i % 2 === 0 ? 0.9 : -0.7;
        const g = new THREE.Group(); g.position.set(x, 0, z);
        g.add(box(2.3, 0.12, 1.05, 0x6b4a2f, 0, 1.02, 0));
        for (const [lx, lz] of [[-1.02, -0.42], [1.02, -0.42], [-1.02, 0.42], [1.02, 0.42]] as const)
          g.add(box(0.09, 1.0, 0.09, 0x3a3a42, lx, 0.5, lz));
        const screen = box(1.25, 0.78, 0.06, 0x111318, 0, 1.62, -0.32);
        (screen.material as any).emissive = new THREE.Color(member.color);
        (screen.material as any).emissiveIntensity = 0.55; g.add(screen);
        g.add(box(0.1, 0.32, 0.08, 0x2a2a32, 0, 1.2, -0.32));
        g.add(box(1.05, 0.05, 0.36, 0x2a2a32, 0, 1.11, 0.18));
        const mug = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.08, 0.16, 14), mat(0xe8e6df));
        mug.position.set(0.85, 1.16, 0.1); mug.castShadow = true; g.add(mug);
        g.add(box(0.78, 0.1, 0.72, 0x33333d, 0, 0.62, 0.95));
        g.add(box(0.78, 0.95, 0.1, 0x33333d, 0, 1.15, 1.3));
        g.add(box(0.09, 0.6, 0.09, 0x222228, 0, 0.3, 0.95));
        const person = new THREE.Group(); person.position.set(0, 0.67, 0.95);
        const bodyMat = mat(member.color, 0.65);
        const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 0.5, 6, 14), bodyMat);
        body.position.y = 0.48; body.castShadow = true; person.add(body);
        const head = new THREE.Mesh(new THREE.SphereGeometry(0.31, 24, 18), mat(0xf2c49b, 0.6));
        head.position.y = 1.18; head.castShadow = true; person.add(head);
        const hair = new THREE.Mesh(new THREE.SphereGeometry(0.325, 24, 12, 0, Math.PI * 2, 0, Math.PI * 0.52), mat(0x2b2118, 0.9));
        hair.position.y = 1.22; person.add(hair);
        for (const ex of [-0.11, 0.11]) {
          const eye = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), mat(0x111111));
          eye.position.set(ex, 1.2, -0.29); person.add(eye);
        }
        const armMats: any[] = [];
        const mkArm = (side: number) => {
          const arm = new THREE.Group(); arm.position.set(side * 0.36, 0.78, -0.05);
          const am = mat(member.color, 0.65); armMats.push(am);
          const limb = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.42, 5, 10), am);
          limb.position.y = -0.28; limb.castShadow = true; arm.add(limb);
          const hand = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 10), mat(0xf2c49b, 0.6));
          hand.position.y = -0.56; arm.add(hand);
          arm.rotation.x = -0.95; person.add(arm); return arm;
        };
        const armL = mkArm(-1); const armR = mkArm(1);
        const phone = box(0.2, 0.34, 0.04, 0x111318, 0, -0.62, -0.08);
        (phone.material as any).emissive = new THREE.Color(0x7dd3fc);
        (phone.material as any).emissiveIntensity = 0.8;
        phone.visible = false; armR.add(phone);
        for (const side of [-1, 1]) person.add(box(0.2, 0.18, 0.62, 0x2c2c38, side * 0.18, 0.02, -0.3));
        g.add(person);
        const label = textSprite(THREE, (ctx) => {
          ctx.fillStyle = "rgba(10,10,10,0.72)";
          ctx.beginPath(); ctx.roundRect(28, 8, 200, 56, 16); ctx.fill();
          ctx.fillStyle = "#" + member.color.toString(16).padStart(6, "0");
          ctx.beginPath(); ctx.arc(58, 36, 10, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#f5f5f4"; ctx.font = "bold 34px sans-serif"; ctx.textAlign = "center";
          ctx.fillText(member.name, 140, 48);
        });
        label.sprite.position.set(0, 2.62, 0.6); g.add(label.sprite);
        const bubble = textSprite(THREE, () => {}, 160, 110, 0.95, 0.65);
        bubble.sprite.position.set(0.55, 3.25, 0.6); g.add(bubble.sprite);
        scene.add(g);
        const p: Person = {
          name: member.name, color: member.color, person, head, armL, armR, screen,
          bodyMats: [bodyMat, ...armMats], bubble: bubble.sprite, bubbleCanvas: bubble.canvas, phone,
          status: "working", partner: -1, until: 0, phase: i * 1.7, x, z,
        };
        people.push(p); drawBubble(p);
      });

      const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      const line = new THREE.Line(lineGeo, new THREE.LineDashedMaterial({ color: 0xfacc15, dashSize: 0.18, gapSize: 0.12 }));
      line.visible = false; scene.add(line);

      const setStatus = (p: Person, status: Status, partner = -1, dur = 8) => {
        p.status = status; p.partner = partner;
        p.until = performance.now() / 1000 + dur;
        p.phone.visible = status === "slacking";
        for (const m of p.bodyMats) m.color.setHex(status === "offline" ? 0x55555e : p.color);
        drawBubble(p);
      };
      // 真实状态推导（2026-12-29）：按群聊最后发言时间，不再随机演示。
      // 5分钟内发言=沟通，30分钟内=工作，12小时内=摸鱼，更久/从未发言=下线。
      const deriveStatus = () => {
        const now = Date.now();
        const msgs = msgsRef.current;
        people.forEach((p, i) => {
          const mine = [...msgs].reverse().find((m) => m.from === p.name || (p.name === "lead" && m.from.startsWith("lead")));
          const ageMin = mine ? (now - new Date(mine.ts).getTime()) / 60000 : Infinity;
          let status: Status = "offline";
          if (ageMin <= 5) status = "talking";
          else if (ageMin <= 30) status = "working";
          else if (ageMin <= 720) status = "slacking";
          let partner = -1;
          if (status === "talking") {
            const other = [...msgs].reverse().find((m) => m.from !== p.name && people.some((q) => q.name === m.from || (q.name === "lead" && m.from.startsWith("lead"))));
            if (other) partner = people.findIndex((q) => q.name === other.from || (q.name === "lead" && other.from.startsWith("lead")));
          }
          if (p.status !== status || p.partner !== partner) setStatus(p, status, partner, 999999);
        });
      };
      deriveStatus();
      const shuffle = deriveStatus;
      const shuffleTimer = window.setInterval(shuffle, 1500);

      let theta = 0.32, phi = 1.08, dragging = false, lastX = 0, lastY = 0;
      const el = renderer.domElement;
      el.style.cursor = "grab"; el.style.touchAction = "none";
      const down = (e: PointerEvent) => { dragging = true; lastX = e.clientX; lastY = e.clientY; downX = e.clientX; downY = e.clientY; el.setPointerCapture(e.pointerId); };
      const move = (e: PointerEvent) => {
        if (!dragging) return;
        theta -= (e.clientX - lastX) * 0.006;
        phi = Math.min(1.35, Math.max(0.55, phi - (e.clientY - lastY) * 0.005));
        lastX = e.clientX; lastY = e.clientY;
      };
      let downX = 0, downY = 0;
      const up = (e: PointerEvent) => {
        dragging = false;
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
        const rect = el.getBoundingClientRect();
        const mouse = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
        const ray = new THREE.Raycaster();
        ray.setFromCamera(mouse, camera);
        const hits = ray.intersectObjects(people.map((p) => p.person), true);
        if (hits.length) {
          const hit = people.find((p) => { let o: any = hits[0].object; while (o) { if (o === p.person) return true; o = o.parent; } return false; });
          if (hit && hit.name !== "min") pickRef.current?.(hit.name);
        }
      };
      el.addEventListener("pointerdown", down);
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);

      let lastMsgCount = -1;
      const clock = new THREE.Clock();
      let raf = 0;
      const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
      const tick = () => {
        raf = requestAnimationFrame(tick);
        if (document.hidden) return;
        const t = clock.getElapsedTime();
        if (msgsRef.current.length !== lastMsgCount) { lastMsgCount = msgsRef.current.length; people.forEach(drawBubble); }
        const r = 13.5;
        camera.position.set(r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi) + 1.2, r * Math.sin(phi) * Math.cos(theta));
        camera.lookAt(0, 1.15, 0);
        let linePair: [Person, Person] | null = null;
        people.forEach((p, i) => {
          const isActive = activeRef.current === p.name || (p.name === "lead" && activeRef.current.startsWith("lead"));
          const status: Status = isActive ? "talking" : p.status;
          const k = 0.08;
          let headPitch = 0, lean = 0, yaw = 0, bounce = 0, screenGlow = 0.55;
          if (status === "working") {
            p.armL.rotation.x = -0.95 + Math.sin(t * 9 + p.phase) * 0.18;
            p.armR.rotation.x = -0.95 + Math.cos(t * 9 + p.phase) * 0.18;
            yaw = Math.sin(t * 0.9 + p.phase) * 0.18; screenGlow = 0.9;
          } else if (status === "talking") {
            p.armR.rotation.x = -1.5 + Math.sin(t * 6 + p.phase) * 0.45;
            p.armL.rotation.x = lerp(p.armL.rotation.x, -0.5, k);
            bounce = Math.abs(Math.sin(t * 5 + p.phase)) * 0.07; screenGlow = 1.1;
            if (p.partner >= 0) {
              const q = people[p.partner];
              yaw = Math.atan2(-(q.x - p.x), -(q.z - p.z)) * 0.55;
              if (i < p.partner) linePair = [p, q];
            }
          } else if (status === "slacking") {
            lean = 0.32; headPitch = -0.28;
            p.armL.rotation.x = lerp(p.armL.rotation.x, -0.35, k);
            p.armR.rotation.x = -1.15 + Math.sin(t * 1.6 + p.phase) * 0.08;
            yaw = Math.sin(t * 0.5 + p.phase) * 0.3; screenGlow = 0.25;
          } else {
            p.armL.rotation.x = lerp(p.armL.rotation.x, -0.15, k);
            p.armR.rotation.x = lerp(p.armR.rotation.x, -0.15, k);
            headPitch = 0.55; lean = 0.18; screenGlow = 0.02;
          }
          p.person.rotation.x = lerp(p.person.rotation.x, lean, k);
          p.person.rotation.y = lerp(p.person.rotation.y, yaw, k);
          p.head.rotation.x = lerp(p.head.rotation.x, headPitch, k);
          p.head.rotation.y = status === "working" || status === "slacking" ? yaw : 0;
          p.person.position.y = 0.67 + bounce + Math.sin(t * 2 + p.phase) * 0.012;
          (p.screen.material as any).emissiveIntensity = screenGlow;
          p.bubble.position.y = 3.25 + Math.sin(t * 2.4 + p.phase) * 0.07;
          p.bubble.material.opacity = status === "offline" ? 0.55 : 1;
        });
        if (linePair) {
          const [a, b] = linePair as [Person, Person];
          const pos = line.geometry.attributes.position;
          pos.setXYZ(0, a.x, 3.1, a.z + 0.6); pos.setXYZ(1, b.x, 3.1, b.z + 0.6);
          pos.needsUpdate = true; line.computeLineDistances(); line.visible = true;
        } else line.visible = false;
        renderer.render(scene, camera);
      };
      tick();
      cleanup = () => {
        cancelAnimationFrame(raf); window.clearInterval(shuffleTimer);
        el.removeEventListener("pointerdown", down);
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        renderer.dispose(); mount.removeChild(el);
      };
    })();
    return () => { disposed = true; cleanup(); };
  }, []);

  return (
    <div style={{ margin: "10px 0", border: "1px solid #333", borderRadius: 14, overflow: "hidden", background: "#101014" }}>
      <div ref={mountRef} style={{ width: "100%", height: 360 }} />
      <div style={{ padding: "7px 12px", fontSize: 12, color: "#a3a3a3", display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
        <span>拖动旋转 · 点小人直接 @他派活</span>
        <span>状态按最后发言推算：5分钟内沟通 · 30分钟内工作 · 12小时内摸鱼 · 更久下线</span>
      </div>
      <div style={{ padding: "0 12px 9px", fontSize: 12, color: "#737373", display: "flex", gap: 12, flexWrap: "wrap" }}>
        {MEMBERS.map((m) => {
          const last = [...messages].reverse().find((x) => x.from === m.name || (m.name === "lead" && x.from.startsWith("lead")));
          const when = last ? new Date(last.ts).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "暂无发言";
          return <span key={m.name}><b style={{ color: "#" + m.color.toString(16).padStart(6, "0") }}>{m.name}</b> 最后发言 {when}</span>;
        })}
      </div>
    </div>
  );
}
