/**
 * 这个文件是干什么的：
 * 多空辩论——**同一份证据，正反双方各给一份明确买卖意见**，并排给读者看
 * （2026-12-23 用户拍板，取代原来的「双方不许给买卖建议、只给裁决点」）。
 *
 * 和 Vibe-Research 的 `/debate` 的区别要说清：它那边是两个角色自由辩论，
 * 赤轨这边**双方共用同一份证据、各自落到可执行的意见**（多方买入/加仓、
 * 空方减仓/卖出/回避），并各自写明失效条件——让读者看到同一批证据能支撑
 * 两种完全相反的操作，以及各自在什么事实出现时作废。
 *
 * 你需要知道的（纪律）：
 * 1. **双方共用同一份证据**。不许给某一方额外的材料——那样辩的不是同一件事。
 * 2. **两道闸双方都要过**：数字闸门 → 证据层记账（原来的红线闸已于
 *    2026-12-23 删除，买卖意见本身不再是越线）。
 * 3. **两方都失败也要显示**。空着一侧比显示「AI 没接通」更糟——读者会以为
 *    这一侧没有反面意见。
 */

import type { StageResult } from "./research.ts";
import { screenNumbers } from "./number-gate.ts";
import { makeCalculation, formatChain } from "./evidence.ts";
import { collectEvidence } from "./research-ai.ts";
import type { AiCaller } from "./research-ai.ts";

export type DebateRole = "bull" | "bear";

export type DebateSide = {
  role: DebateRole;
  label: string;
  /** refused 为历史状态（红线拦截 2026-12-23 已删除），保留兼容页面 */
  status: "ok" | "refused" | "failed" | "skipped";
  text: string | null;
  why: string | null;
  refs: string[];
  chain: string | null;
  blocked: number;
  numbersReplaced: number;
  ms: number;
};

export type DebateResult = {
  sides: DebateSide[];
  /** 双方共用的证据条数 */
  evidenceCount: number;
};

const ROLE_LABEL: Record<DebateRole, string> = { bull: "多方意见", bear: "空方意见" };

/** 组某一方的 prompt。证据部分两边完全一致，只有任务描述不同。 */
export function buildDebatePrompt(role: DebateRole, stages: readonly StageResult[], symbol: string, name: string): string {
  const evidence = collectEvidence(stages);
  const lines = evidence.map((e) => `- ${e.id}: ${e.line}`).join("\n");
  const task =
    role === "bull"
      ? "只找**支持**买入/加仓的证据，给出明确的多方买卖意见（倾向 + 建议仓位 + 价格锚），再写 2-3 个失效条件（看到什么这条意见作废）"
      : "只找**反对**买入的证据，给出明确的空方买卖意见（减仓/卖出/回避 + 建议仓位），再写 2-3 个失效条件（看到什么这条意见作废）";
  return [
    `你是赤轨的多空辩论选手，这一轮你扮演「${ROLE_LABEL[role]}」一方。标的：${name}（${symbol || "未知"}）。`,
    ``,
    `双方共用的证据（逐条带 id，你不许多拿也不许少拿）：`,
    lines || `（这一轮没有任何证据）`,
    ``,
    `任务：${task}。`,
    ``,
    `要求：`,
    `1. 只根据上面的证据写，结论先行；每条依据后面用括号写明证据 id`,
    `2. 数字只能来自证据，不许自己编；价格锚只能用证据里出现过的价位，不许自创目标价数字`,
    `3. 必须给出明确买卖意见和建议仓位（成数表述），并写失效条件——不许只指出「该盯什么」就收尾`,
    `4. 只输出 JSON：{"refs": ["ev-xxx"], "text": "..."}`,
  ].join("\n");
}

/** 跑一轮辩论。两方并行（各是一次 AI 调用，串行要等两倍时间）。 */
export async function runDebate(
  stages: readonly StageResult[],
  symbol: string,
  name: string,
  caller: AiCaller | null,
  knownEvidenceIds?: readonly string[],
): Promise<DebateResult> {
  const evidence = collectEvidence(stages);
  const known = new Set(knownEvidenceIds ?? []);

  const one = async (role: DebateRole): Promise<DebateSide> => {
    const base = { role, label: ROLE_LABEL[role], refs: [] as string[], blocked: 0, numbersReplaced: 0, chain: null as string | null };
    if (!caller) return { ...base, status: "skipped", text: null, why: "没有可用的 AI 调用", ms: 0 };

    const started = Date.now();
    let raw: string;
    try {
      raw = await caller(buildDebatePrompt(role, stages, symbol, name));
    } catch (error) {
      return { ...base, status: "failed", text: null, why: `AI 没接通：${error instanceof Error ? error.message : String(error)}`, ms: Date.now() - started };
    }
    const ms = Date.now() - started;

    let refs: string[] = [];
    let text = raw.trim();
    // 模型有时不守「单个对象」约定、返回 [{refs,text},...] 数组——逐条收编拼接；
    // 不收编的话 first{..last} 切片拼不出合法 JSON，整段原始 JSON 会糊在页面上（2026-10-21 实测）。
    if (text.startsWith("[")) {
      try {
        const arr = JSON.parse(text) as unknown;
        if (Array.isArray(arr)) {
          const texts: string[] = [];
          for (const item of arr) {
            if (typeof item !== "object" || item === null) continue;
            const o = item as { refs?: unknown; text?: unknown };
            if (Array.isArray(o.refs)) refs.push(...o.refs.filter((r): r is string => typeof r === "string"));
            if (typeof o.text === "string" && o.text.trim()) texts.push(o.text.trim());
          }
          if (texts.length > 0) text = texts.join("\n");
        }
      } catch {
        /* 解析不了就整段当正文 */
      }
    } else {
      const s = raw.indexOf("{");
      const e = raw.lastIndexOf("}");
      if (s >= 0 && e > s) {
        try {
          const obj = JSON.parse(raw.slice(s, e + 1)) as { refs?: unknown; text?: unknown };
          if (Array.isArray(obj.refs)) refs = obj.refs.filter((r): r is string => typeof r === "string");
          if (typeof obj.text === "string") text = obj.text;
        } catch {
          /* 解析不了就整段当正文 */
        }
      }
    }
    if (!text) return { ...base, status: "failed", text: null, why: "AI 返回了空内容", ms };

    // 声明了但证据层里没有的 id 剔掉，避免 inputsRefs 悬空
    refs = refs.filter((r) => known.size === 0 || known.has(r));

    // 买卖意见不再拦截（2026-12-23 删除红线闸）；数字真实性仍由数字闸门负责。
    const screened = screenNumbers(text, evidence.map((x) => x.line));
    const calc = makeCalculation({
      fn: `debate_${role}`,
      inputs: { refs: refs.length },
      inputsRefs: refs,
      output: { value: null, unit: "文本", status: "ok" },
    });
    return {
      ...base,
      status: "ok",
      text: screened.text,
      why: null,
      refs,
      chain: formatChain(calc),
      numbersReplaced: screened.replaced.length,
      ms,
    };
  };

  const sides = await Promise.all([one("bull"), one("bear")]);
  return { sides, evidenceCount: evidence.length };
}
