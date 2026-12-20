/** 深谷 MA5 v1 的独立纸面状态、容量和判决。 */
import { dirname, join } from "node:path";
import { DEEP_VALLEY_RULE_VERSION } from "./deep-valley.ts";
import { MAX_ACTIVE_GENOME_FAMILIES } from "./genome-paper.ts";
import { judgeGenomePaperVerdict, judgeGenomeVerdict, verdictFromTrades, type VerdictTrade } from "./genome-verdict.ts";

export const DEEP_VALLEY_STRATEGY_ID = DEEP_VALLEY_RULE_VERSION;
export const DEEP_VALLEY_STRATEGY_NAME = "深谷 MA5 盘中触及 v1";
export const DEEP_VALLEY_PAPER_MAX_OPEN = 30;
export const DEEP_VALLEY_PAPER_MAX_DAILY_OPENS = 3;

export type DeepValleyBacktestEvidence = {
  ruleVersion: typeof DEEP_VALLEY_RULE_VERSION;
  runAt: string;
  trades: number;
  exitDays: number;
  excessPp: number;
  clusteredT: number;
  halvesSameSign: boolean;
  activePaperFamilies: number;
};

export type DeepValleyPaperStatus = "running" | "qualified" | "rejected";

export type DeepValleyPaperVerdict = {
  at: string;
  trades: number;
  exitDays: number;
  excessPp: number | null;
  clusteredT: number | null;
  halvesSameSign: boolean | null;
  avgRetPct: number | null;
  winRate: number | null;
  beatRate: number | null;
  reason: string;
};

export type DeepValleyPaperState = {
  strategyId: typeof DEEP_VALLEY_STRATEGY_ID;
  version: 1;
  status: DeepValleyPaperStatus;
  startedAt?: string;
  updatedAt: string;
  backtestEvidence: DeepValleyBacktestEvidence;
  paperVerdict?: DeepValleyPaperVerdict;
};

export function deepValleyPaperCapacity(openCount: number, openedToday: number): number {
  return Math.max(0, Math.min(
    DEEP_VALLEY_PAPER_MAX_OPEN - Math.max(0, openCount),
    DEEP_VALLEY_PAPER_MAX_DAILY_OPENS - Math.max(0, openedToday),
  ));
}

export function canOpenDeepValleyPaper(state: DeepValleyPaperState | null): boolean {
  // Missing state means this version has not been admitted to paper validation.
  // Admission is explicit after a fresh full-pool backtest passes; a signal file
  // alone must never start a new strategy version.
  return state?.status === "running" && passesDeepValleyBacktest(state.backtestEvidence);
}

export function passesDeepValleyBacktest(evidence: DeepValleyBacktestEvidence | null | undefined): boolean {
  if (!evidence) return false;
  if (
    evidence.ruleVersion !== DEEP_VALLEY_RULE_VERSION ||
    !evidence.runAt ||
    !Number.isInteger(evidence.activePaperFamilies) ||
    evidence.activePaperFamilies < 0 ||
    evidence.activePaperFamilies >= MAX_ACTIVE_GENOME_FAMILIES
  ) return false;
  const verdict = judgeGenomeVerdict({
    ran: true,
    trades: evidence.trades,
    exitDays: evidence.exitDays,
    excessPp: evidence.excessPp,
    clusteredT: evidence.clusteredT,
    halvesSameSign: evidence.halvesSameSign,
  });
  return verdict.status === "promoted";
}

export function startDeepValleyPaper(
  state: DeepValleyPaperState | null,
  at: string,
  evidence?: DeepValleyBacktestEvidence,
): DeepValleyPaperState | null {
  if (state) return state;
  if (!evidence || !passesDeepValleyBacktest(evidence)) return null;
  return {
    strategyId: DEEP_VALLEY_STRATEGY_ID,
    version: 1,
    status: "running",
    startedAt: at,
    updatedAt: at,
    backtestEvidence: evidence,
  };
}

/** 纸面判决复用基因组的 30 笔 / 10 个平仓日 / 聚类 |t| / 前后同向 / 正超额门槛。 */
export function judgeDeepValleyPaper(
  current: DeepValleyPaperState,
  trades: VerdictTrade[],
  at: string,
): DeepValleyPaperState {
  if (!canOpenDeepValleyPaper(current)) return current;
  const input = verdictFromTrades(trades);
  const outcome = judgeGenomePaperVerdict(input);
  const status: DeepValleyPaperStatus = outcome.status === "promoted"
    ? "qualified"
    : outcome.status === "rejected"
      ? "rejected"
      : "running";
  return {
    ...current,
    status,
    updatedAt: at,
    paperVerdict: {
      at,
      trades: input.trades,
      exitDays: input.exitDays ?? 0,
      excessPp: input.excessPp,
      clusteredT: input.clusteredT,
      halvesSameSign: input.halvesSameSign,
      avgRetPct: input.avgRetPct ?? null,
      winRate: input.winRate ?? null,
      beatRate: input.beatRate ?? null,
      reason: outcome.reason,
    },
  };
}

export function deepValleyPaperPath(): string {
  return join(process.env.CHIHENG_DATA_DIR ?? process.cwd(), process.env.CHIHENG_DATA_DIR ? "deep-valley-paper.json" : "data/deep-valley-paper.json");
}

export async function readDeepValleyPaperState(): Promise<DeepValleyPaperState | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    const parsed = JSON.parse(await readFile(deepValleyPaperPath(), "utf8")) as DeepValleyPaperState;
    if (
      parsed?.strategyId === DEEP_VALLEY_STRATEGY_ID &&
      parsed.version === 1 &&
      (parsed.status !== "running" || passesDeepValleyBacktest(parsed.backtestEvidence))
    ) return parsed;
  } catch {
    // 无状态文件表示纸面版本尚未开始。
  }
  return null;
}

export async function writeDeepValleyPaperState(state: DeepValleyPaperState): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const path = deepValleyPaperPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2));
}
