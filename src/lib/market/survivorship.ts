/**
 * 幸存者偏差校正的诚实口径。
 *
 * 为什么单独抽出来：
 * 回测原先只要读到 delist-list.json 就把 survivorshipAware 设成 true，
 * 但退市票没有 K 线缓存时会直接被 loadKlines 跳过——名义上「校正过」，
 * 实际样本里一只退市票都没有。证据报告再照这个 flag 放行 actionable，
 * 就是把「名单读到了」冒充「偏差真的修了」。
 *
 * 纪律：名单读到 ≠ 校正生效；至少要有退市票真正进入回测样本。
 */

export type SurvivorshipInput = {
  /** 本次是否请求校正（BT_SURVIVORSHIP=1）。 */
  enabled: boolean;
  /** 是否真的读到了退市名单。 */
  listRead: boolean;
  /** 名单里筛出的 A 股个股数。 */
  listed: number;
  /** 名单里追加进样本的只数（已在原样本里的不重复追加）。 */
  added: number;
  /** 追加的退市票里，真正拿到可用 K 线并进入回测的只数。 */
  covered: number;
};

export type SurvivorshipState = {
  /** 能不能对证据报告说「幸存者偏差已校正」。 */
  aware: boolean;
  /** 为什么 aware 是 true/false，写进日志和报告，不许只给布尔值。 */
  reason: string;
  /** 证据报告 limitations 的第一条口径。 */
  limitation: string;
  /** 未校正时进 blockers；校正生效时为空串。 */
  blocker: string;
};

const UNCORRECTED_LIMITATION =
  "股票池是「今天还在交易的股票」，已退市的不在里面：幸存者偏差未校正，所有数字偏乐观。";
const UNCORRECTED_BLOCKER = "幸存者偏差未校正（股票池只含今日仍在交易的股票）";

function uncorrected(
  reason: string,
  limitation = UNCORRECTED_LIMITATION,
  blocker = UNCORRECTED_BLOCKER,
): SurvivorshipState {
  return { aware: false, reason, limitation, blocker };
}

export function survivorshipStateOf(input: SurvivorshipInput): SurvivorshipState {
  const nums = [input.listed, input.added, input.covered];
  if (nums.some((n) => !Number.isFinite(n) || n < 0) || input.covered > input.added) {
    return uncorrected("覆盖数据不自洽（负数 / 非数字 / 覆盖数大于追加数）");
  }
  if (!input.enabled) return uncorrected("未开启 BT_SURVIVORSHIP");
  if (!input.listRead) {
    return uncorrected(
      "BT_SURVIVORSHIP=1 但退市名单没读到",
      "已开启幸存者偏差校正，但读不到退市名单；本次仍只统计今日在市股票，幸存者偏差未校正。",
    );
  }
  if (input.added > 0 && input.covered === 0) {
    return uncorrected(
      "读到退市名单但退市票 K 线覆盖为 0",
      `已读到退市名单（${input.listed} 只）并追加 ${input.added} 只，但这些退市票没有可用 K 线缓存，全部被回测跳过；本次实际上仍只统计今日在市股票，幸存者偏差未校正。`,
      `幸存者偏差校正未生效（追加 ${input.added} 只退市票，0 只进入回测样本）`,
    );
  }

  const coverage =
    input.added > 0
      ? `名单 ${input.listed} 只、追加 ${input.added} 只，其中 ${input.covered}/${input.added} 只进入回测样本`
      : `名单 ${input.listed} 只，窗口内没有需要追加的退市票`;
  return {
    aware: true,
    reason: `幸存者偏差校正生效（${coverage}）`,
    limitation:
      `股票池已并入窗口内退市/消失的个股（scripts/fetch-delist-list.py 月末快照差集）：幸存者偏差已校正；${coverage}。` +
      "仍只覆盖 K 线缓存里有的退市票，名单窗口外的退市票不在内。",
    blocker: "",
  };
}
