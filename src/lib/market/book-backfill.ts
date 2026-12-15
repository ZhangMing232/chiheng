/**
 * 账本字段回填的纯逻辑（任务书 005）：同一事实只有一个口径，补数据必须可审计。
 *
 * 铁律：
 * - 只补元数据，绝不改交易数字（entry/exit/日期一律不动）。
 * - 能证的按规则补，推断不出的留空——「variant 缺」通常是冠军原版，不是数据丢失。
 * - 每一笔补过的都打 backfilled + 规则来源；幂等（重跑不重复、不覆盖已有值）。
 */

export type BackfillTrade = {
  id: string;
  entry: number;
  exit: number | null;
  exitDate?: string | null;
  exitKind?: string;
  exitReason?: string;
  exitReasonSource?: string;
  variant?: string | null;
  deepScan?: boolean | null;
  hold?: number;
  note?: string;
  stop?: number;
  target?: number;
  /** 回填标记（幂等）。 */
  backfilled?: boolean;
  _backfillRules?: string[];
  provenance?: string;
};

export type BackfillDay = { date: string; trades: BackfillTrade[] };

export type ChallengerTimeline = {
  id: string;
  since: string;
  status?: string;
};

export type BackfillPlan = {
  /** 要改的笔（含改什么、为什么）。 */
  changes: {
    day: string;
    id: string;
    patch: Partial<BackfillTrade>;
    rules: string[];
  }[];
  /** 疑点标注（早于 since），不硬改归属。 */
  suspicious: { day: string; id: string; variant: string; since: string }[];
  stats: {
    total: number;
    exitKindBackfill: number;
    provenanceFlag: number;
    variantLeftBlank: number;
    deepScanLeftBlank: number;
  };
};

/**
 * 生成回填计划（纯函数，不落盘）。先看预览再决定执不执行。
 *
 * 规则：
 * 1. exitKind 缺失 + 有 exitReason → 补 "legacy"（旧账没记成交方式，标 legacy 不冒充 daily/intraday）。
 * 2. variant 存在但早于 challengers.json 的 since → 只标 provenance="before-since"，不删不改。
 * 3. variant/deepScan 缺失 → 留空（=冠军原版），不算缺失、不编。
 * 4. 已标记 backfilled 的笔不再重复处理（幂等）。
 */
export function planBackfill(
  days: BackfillDay[],
  challengers: ChallengerTimeline[],
): BackfillPlan {
  const sinceById = new Map(challengers.map((c) => [c.id, c.since]));
  const changes: BackfillPlan["changes"] = [];
  const suspicious: BackfillPlan["suspicious"] = [];
  let exitKindBackfill = 0;
  let variantLeftBlank = 0;
  let deepScanLeftBlank = 0;
  let total = 0;

  for (const d of days) {
    for (const t of d.trades) {
      total++;
      if (t.backfilled) continue; // 幂等：已处理过跳过

      const patch: Partial<BackfillTrade> = {};
      const rules: string[] = [];

      // ① exitKind：旧账 exitReasonSource=legacy_planned 或缺 exitKind 的已平仓笔，
      //    标 legacy 而不是猜 intraday/daily（那会污染按成交方式分桶的统计）。
      if (t.exit != null && t.exitKind == null && t.exitReason) {
        patch.exitKind = "legacy";
        rules.push("exitKind缺失→legacy(旧账未记成交方式，不冒充日内/日线)");
        exitKindBackfill++;
      }

      // ② variant 疑点：早于 challengers.json 的 since——只标 provenance，不改归属。
      if (t.variant) {
        const since = sinceById.get(t.variant);
        if (since && d.date < since) {
          patch.provenance = "before-since";
          rules.push(`variant=${t.variant} 早于 since=${since}，标疑点不改归属`);
          suspicious.push({ day: d.date, id: t.id, variant: t.variant, since });
        }
      }

      if (rules.length > 0) {
        patch.backfilled = true;
        patch._backfillRules = rules;
        changes.push({ day: d.date, id: t.id, patch, rules });
      } else {
        if (t.variant == null) variantLeftBlank++;
        if (t.deepScan == null) deepScanLeftBlank++;
      }
    }
  }

  return {
    changes,
    suspicious,
    stats: {
      total,
      exitKindBackfill,
      provenanceFlag: suspicious.length,
      variantLeftBlank,
      deepScanLeftBlank,
    },
  };
}

/** 把计划应用到账本（纯函数，返回新数组）。只打补丁，不碰交易数字。 */
export function applyBackfill(days: BackfillDay[], plan: BackfillPlan): BackfillDay[] {
  const byKey = new Map(plan.changes.map((c) => [`${c.day}|${c.id}`, c.patch]));
  return days.map((d) => ({
    ...d,
    trades: d.trades.map((t) => {
      const patch = byKey.get(`${d.date}|${t.id}`);
      if (!patch) return t;
      // 只展开 patch 里的键，entry/exit/日期绝不在 patch 里（planBackfill 只产元数据）。
      return { ...t, ...patch };
    }),
  }));
}
