/** 3D 小组办公室（2026-12-28）：three.js 低多边形工位场景，五位成员坐在电脑前打字，拖动旋转视角。 */
import { useEffect, useRef } from "react";

const MEMBERS = [
  { name: "min", role: "老板", color: 0xdc2626 },
  { name: "lead", role: "组长", color: 0x2563eb },
  { name: "Muse", role: "研究", color: 0xd97706 },
  { name: "WB", role: "复算", color: 0x059669 },
  { name: "AG", role: "路由", color: 0x7c3aed },
];

function nameSprite(THREE: any, text: string, color: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 256; canvas.height = 80;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "rgba(10,10,10,0.72)";
  ctx.beginPath(); ctx.roundRect(28, 8, 200, 56, 16); ctx.fill();
  ctx.fillStyle = color; ctx.beginPath(); ctx.arc(58, 36, 10, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#f5f5f4"; ctx.font = "bold 34px sans-serif"; ctx.textAlign = "center";
  ctx.fillText(text, 140, 48);
  const tex = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
  sprite.scale.set(1.7, 0.53, 1);
  return sprite;
}

export function GroupOffice3D({ activeName }: { activeName: string }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(activeName);
  activeRef.current = activeName;

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const THREE = await import("three");
      if (disposed || !mountRef.current) return;
      const mount = mountRef.current;
      const width = mount.clientWidth || 820;
      const height = 340;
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
      sun.position.set(6, 10, 6); sun.castShadow = true;
      scene.add(sun);
      const fill = new THREE.PointLight(0x88aaff, 18, 30);
      fill.position.set(-7, 5, 4); scene.add(fill);

      const mat = (color: number, rough = 0.8) => new THREE.MeshStandardMaterial({ color, roughness: rough });
      const box = (w: number, h: number, d: number, color: number, x = 0, y = 0, z = 0) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
        m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true;
        return m;
      };

      // 地板 + 地毯 + 后墙 + 窗
      const floor = box(17, 0.2, 10, 0x232329, 0, -0.1, 0); scene.add(floor);
      scene.add(box(15.6, 0.06, 6.4, 0x2e2a3a, 0, 0.03, 0.4));
      scene.add(box(17, 6, 0.2, 0x1a1a21, 0, 3, -4.6));
      for (let i = 0; i < 4; i++) {
        const win = box(3.1, 2.6, 0.08, 0x27435f, -6 + i * 4, 3.6, -4.45);
        (win.material as any).emissive = new THREE.Color(0x1c3550);
        scene.add(win);
      }
      // 白板
      const board = box(4.6, 2.0, 0.08, 0xe8e6df, 0, 3.1, -4.42); scene.add(board);
      // 植物
      for (const px of [-7.6, 7.6]) {
        scene.add(box(0.55, 0.7, 0.55, 0x8a4b2a, px, 0.35, -3.4));
        const leaves = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.7, 8), mat(0x2f7d4f));
        leaves.position.set(px, 1.55, -3.4); leaves.castShadow = true; scene.add(leaves);
      }

      type Person = { group: any; head: any; armL: any; armR: any; name: string; phase: number; screen: any };
      const people: Person[] = [];
      MEMBERS.forEach((member, i) => {
        const x = (i - 2) * 3.15;
        const g = new THREE.Group();
        g.position.set(x, 0, i % 2 === 0 ? 0.9 : -0.7);
        // 桌子 + 显示器 + 键盘
        g.add(box(2.3, 0.12, 1.05, 0x6b4a2f, 0, 1.02, 0));
        for (const [lx, lz] of [[-1.02, -0.42], [1.02, -0.42], [-1.02, 0.42], [1.02, 0.42]] as const)
          g.add(box(0.09, 1.0, 0.09, 0x3a3a42, lx, 0.5, lz));
        const screen = box(1.25, 0.78, 0.06, 0x111318, 0, 1.62, -0.32);
        (screen.material as any).emissive = new THREE.Color(member.color);
        (screen.material as any).emissiveIntensity = 0.55;
        g.add(screen);
        g.add(box(0.1, 0.32, 0.08, 0x2a2a32, 0, 1.2, -0.32));
        g.add(box(1.05, 0.05, 0.36, 0x2a2a32, 0, 1.11, 0.18));
        // 椅子
        g.add(box(0.78, 0.1, 0.72, 0x33333d, 0, 0.62, 0.95));
        g.add(box(0.78, 0.95, 0.1, 0x33333d, 0, 1.15, 1.3));
        g.add(box(0.09, 0.6, 0.09, 0x222228, 0, 0.3, 0.95));
        // 小人：身体/头/胳膊/腿
        const person = new THREE.Group();
        person.position.set(0, 0.67, 0.95);
        const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 0.5, 6, 14), mat(member.color, 0.65));
        body.position.y = 0.48; body.castShadow = true; person.add(body);
        const head = new THREE.Mesh(new THREE.SphereGeometry(0.31, 24, 18), mat(0xf2c49b, 0.6));
        head.position.y = 1.18; head.castShadow = true; person.add(head);
        const hair = new THREE.Mesh(new THREE.SphereGeometry(0.325, 24, 12, 0, Math.PI * 2, 0, Math.PI * 0.52), mat(0x2b2118, 0.9));
        hair.position.y = 1.22; person.add(hair);
        for (const ex of [-0.11, 0.11]) {
          const eye = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), mat(0x111111));
          eye.position.set(ex, 1.2, -0.29); person.add(eye);
        }
        const mkArm = (side: number) => {
          const arm = new THREE.Group();
          arm.position.set(side * 0.36, 0.78, -0.05);
          const limb = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.42, 5, 10), mat(member.color, 0.65));
          limb.position.y = -0.28; limb.castShadow = true; arm.add(limb);
          const hand = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 10), mat(0xf2c49b, 0.6));
          hand.position.y = -0.56; arm.add(hand);
          arm.rotation.x = -0.95;
          person.add(arm);
          return arm;
        };
        const armL = mkArm(-1); const armR = mkArm(1);
        for (const side of [-1, 1]) {
          const leg = box(0.2, 0.18, 0.62, 0x2c2c38, side * 0.18, 0.02, -0.3);
          person.add(leg);
        }
        g.add(person);
        const label = nameSprite(THREE, `${member.name}`, "#" + member.color.toString(16).padStart(6, "0"));
        label.position.set(0, 2.75, 0.6);
        g.add(label);
        scene.add(g);
        people.push({ group: person, head, armL, armR, name: member.name, phase: i * 1.7, screen });
      });

      // 相机轨道（拖动旋转）
      let theta = 0.32, phi = 1.08, dragging = false, lastX = 0, lastY = 0;
      const el = renderer.domElement;
      el.style.cursor = "grab"; el.style.touchAction = "none";
      const down = (e: PointerEvent) => { dragging = true; lastX = e.clientX; lastY = e.clientY; el.setPointerCapture(e.pointerId); };
      const move = (e: PointerEvent) => {
        if (!dragging) return;
        theta -= (e.clientX - lastX) * 0.006;
        phi = Math.min(1.35, Math.max(0.55, phi - (e.clientY - lastY) * 0.005));
        lastX = e.clientX; lastY = e.clientY;
      };
      const up = () => { dragging = false; };
      el.addEventListener("pointerdown", down);
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);

      const clock = new THREE.Clock();
      let raf = 0;
      const tick = () => {
        raf = requestAnimationFrame(tick);
        const t = clock.getElapsedTime();
        if (!dragging) theta += 0.0006;
        const r = 13.5;
        camera.position.set(r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi) + 1.2, r * Math.sin(phi) * Math.cos(theta));
        camera.lookAt(0, 1.15, 0);
        for (const p of people) {
          const active = activeRef.current === p.name || (p.name === "lead" && activeRef.current.startsWith("lead"));
          const speed = active ? 11 : 5.5;
          p.armL.rotation.x = -0.95 + Math.sin(t * speed + p.phase) * 0.16;
          p.armR.rotation.x = -0.95 + Math.cos(t * speed + p.phase) * 0.16;
          p.head.rotation.y = Math.sin(t * 0.9 + p.phase) * 0.22;
          p.head.position.y = 1.18 + Math.sin(t * 2.2 + p.phase) * 0.02;
          p.group.position.y = 0.67 + (active ? Math.abs(Math.sin(t * 5 + p.phase)) * 0.06 : 0);
          (p.screen.material as any).emissiveIntensity = active ? 1.15 : 0.5;
        }
        renderer.render(scene, camera);
      };
      tick();
      cleanup = () => {
        cancelAnimationFrame(raf);
        el.removeEventListener("pointerdown", down);
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        renderer.dispose();
        mount.removeChild(el);
      };
    })();
    return () => { disposed = true; cleanup(); };
  }, []);

  return (
    <div style={{ margin: "10px 0", border: "1px solid #333", borderRadius: 14, overflow: "hidden", background: "#101014" }}>
      <div ref={mountRef} style={{ width: "100%", height: 340 }} />
      <div style={{ padding: "7px 12px", fontSize: 12, color: "#a3a3a3", display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
        <span>赤轨小组办公室 · 拖动旋转视角</span>
        <span>{MEMBERS.map((m) => `${m.name}(${m.role})`).join(" · ")}</span>
      </div>
    </div>
  );
}
