/**
 * 基因组策略的独立模拟盘分配规则。
 * 回测通过只入队；模拟盘每个版本各算自己的成交与盈亏，不占真仓预算。
 */
import { genomeFamilyIdOf, type GenomeCandidate } from "./strategy-genome.ts";

/** 一次最多观察三个策略家族；同家族不并行，降低相似策略争同一批行情样本的偏差。 */
export const MAX_ACTIVE_GENOME_FAMILIES = 3;
/** 每个版本独立模拟最多 30 个同时持仓、每天最多新开 3 笔。 */
export const MAX_OPEN_PER_GENOME = 30;
export const MAX_DAILY_OPENS_PER_GENOME = 3;
/**
 * 纸面观察期上限（自然日）。同家族一次只跑一版，若当前版本长期攒不够判决样本
 * （如每日最多 3 笔 × 需要 ≥30 笔已平仓），同源排队版本会永远轮不到。
 * 到期把 running 版本判为 rejected（写 paperVerdict 说清「到期未达门槛」），
 * 释放家族名额，让同源下一版接上。2026-12-18 加。
 */
export const MAX_PAPER_OBSERVATION_DAYS = 60;

export function genomePaperCapacity(
  openCount: number,
  openedToday: number,
  additionalOpens = 0,
): number {
  return Math.max(
    0,
    Math.min(
      MAX_OPEN_PER_GENOME - openCount - additionalOpens,
      MAX_DAILY_OPENS_PER_GENOME - openedToday - additionalOpens,
    ),
  );
}

export function selectGenomePaperRows<T extends { hit: boolean; quote: { id: string } }>(
  rows: readonly T[],
  openIds: ReadonlySet<string>,
  capacity: number,
): T[] {
  if (capacity <= 0) return [];
  const selected = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const id = row.quote.id;
    if (!row.hit || openIds.has(id) || selected.has(id)) continue;
    selected.add(id);
    out.push(row);
    if (out.length >= capacity) break;
  }
  return out;
}

export function genomeFamilyId(candidate: GenomeCandidate): string {
  return genomeFamilyIdOf(candidate);
}

/** 单因子、pair、triple 的因子集合存在子集/超集关系时视为同源试验，不能同时占用纸面名额。 */
function factorIdsOfFamily(familyId: string): string[] | null {
  if (!familyId.startsWith("factor:")) return null;
  return familyId.slice("factor:".length).split("+").filter(Boolean);
}

export function genomeFamiliesConflict(a: string, b: string): boolean {
  if (a === b) return true;
  const aIds = factorIdsOfFamily(a);
  const bIds = factorIdsOfFamily(b);
  if (!aIds || !bIds) return false;
  const aSet = new Set(aIds);
  const bSet = new Set(bIds);
  return [...aSet].every((id) => bSet.has(id)) || [...bSet].every((id) => aSet.has(id));
}

/** 回测过关版本排入模拟盘；已运行或已判决的状态不被重置。 */
export function queueBacktestPassed(candidates: GenomeCandidate[]): GenomeCandidate[] {
  return candidates.map((candidate) =>
    candidate.status === "promoted" && candidate.paperStatus == null
      ? { ...candidate, paperStatus: "queued" }
      : candidate,
  );
}

/** 按进入队列的先后启动试验；每个家族最多一个运行版本，总共最多三个家族。
 * additionalActiveFamilies 用于给基因组队列之外的独立纸面版本保留家族名额。 */
export function startQueuedGenomeTrials(
  candidates: GenomeCandidate[],
  at: string,
  additionalActiveFamilies = 0,
): GenomeCandidate[] {
  // 2026-12-18 加：纸面观察期上限。到期仍 running 的版本判 rejected（记清原因），
  // 释放家族名额，让同源排队版本能轮上。只在 at 可解析时生效。
  const nowMs = Date.parse(at);
  const stamped = candidates.map((candidate) => {
    if (candidate.status !== "promoted" || candidate.paperStatus !== "running") return candidate;
    const started = Date.parse(candidate.paperResumedAt ?? candidate.paperStartedAt ?? "");
    if (!Number.isFinite(nowMs) || !Number.isFinite(started)) return candidate;
    const ageDays = (nowMs - started) / 86_400_000;
    if (ageDays <= MAX_PAPER_OBSERVATION_DAYS) return candidate;
    return {
      ...candidate,
      paperStatus: "rejected" as const,
      paperVerdict: {
        at,
        trades: candidate.paperVerdict?.trades ?? 0,
        exitDays: candidate.paperVerdict?.exitDays,
        excessPp: candidate.paperVerdict?.excessPp ?? null,
        clusteredT: candidate.paperVerdict?.clusteredT ?? null,
        halvesSameSign: candidate.paperVerdict?.halvesSameSign ?? null,
        avgRetPct: candidate.paperVerdict?.avgRetPct ?? null,
        winRate: candidate.paperVerdict?.winRate ?? null,
        beatRate: candidate.paperVerdict?.beatRate ?? null,
        reason: `纸面观察期超过 ${MAX_PAPER_OBSERVATION_DAYS} 天仍未达到判决门槛（${candidate.paperVerdict?.trades ?? 0} 笔已平仓）——到期释放家族名额，不是策略被判负`,
      },
    };
  });
  candidates = stamped;
  // 兼容补上 familyId 前就启动的旧试验：同源版本只保留列表中最早的一版 running，
  // 其余退回队列，已有交易和首次启动时间都保留；避免旧档案突破家族并行上限。
  const runningFamilies = new Set<string>();
  const conflictsWithRunning = (family: string) => [...runningFamilies].some((running) => genomeFamiliesConflict(running, family));
  const normalized = candidates.map((candidate) => {
    if (candidate.status !== "promoted" || candidate.paperStatus !== "running") return candidate;
    const family = genomeFamilyId(candidate);
    if (conflictsWithRunning(family) || runningFamilies.size >= MAX_ACTIVE_GENOME_FAMILIES) {
      return { ...candidate, paperStatus: "queued" as const };
    }
    runningFamilies.add(family);
    return candidate;
  });
  // 其他独立纸面策略（如深谷）也占总家族并行名额。
  let activeFamilies = runningFamilies.size + Math.max(0, Math.floor(additionalActiveFamilies));
  return normalized.map((candidate) => {
    if (candidate.status !== "promoted" || candidate.paperStatus !== "queued") return candidate;
    const family = genomeFamilyId(candidate);
    if (conflictsWithRunning(family) || activeFamilies >= MAX_ACTIVE_GENOME_FAMILIES)
      return candidate;
    runningFamilies.add(family);
    activeFamilies += 1;
    return {
      ...candidate,
      paperStatus: "running",
      paperStartedAt: candidate.paperStartedAt ?? at,
      ...(candidate.paperStartedAt ? { paperResumedAt: at } : {}),
    };
  });
}
