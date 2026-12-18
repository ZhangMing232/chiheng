/** Whether auction prices may be treated as the live morning review. */
export function auctionReviewPolicy(minutes) {
  const inWindow = Number.isInteger(minutes) && minutes >= 9 * 60 + 26 && minutes < 12 * 60;
  return {
    inWindow,
    sendPushes: inWindow,
    persistReviewed: inWindow,
  };
}

/** Parse and validate the small candidate fields used by the auction review. */
export function validateAuctionCandidates(value) {
  if (!isRecord(value) || typeof value.date !== "string" || !Array.isArray(value.signals)) {
    throw new Error("候选文件缺少有效的 date 或 signals 字段");
  }
  for (let index = 0; index < value.signals.length; index += 1) {
    const signal = value.signals[index];
    const label = `signals[${index}]`;
    if (
      !isRecord(signal) ||
      !nonEmptyString(signal.id) ||
      !nonEmptyString(signal.code) ||
      !nonEmptyString(signal.name) ||
      !nonEmptyString(signal.strategy) ||
      !nonEmptyString(signal.reason) ||
      !isPositiveNumber(signal.buyPrice) ||
      !Number.isFinite(signal.score)
    ) {
      throw new Error(`${label} 缺少审核必需字段或数值非法`);
    }
    if (signal.leg != null && signal.leg !== "long" && signal.leg !== "short") {
      throw new Error(`${label}.leg 无效`);
    }
    for (const field of ["stop", "target"]) {
      if (signal[field] != null && !isPositiveNumber(signal[field])) {
        throw new Error(`${label}.${field} 必须是正数`);
      }
    }
    if (signal.holdDays != null && (!Number.isInteger(signal.holdDays) || signal.holdDays <= 0)) {
      throw new Error(`${label}.holdDays 必须是正整数`);
    }
  }
  return { date: value.date, signals: value.signals };
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
