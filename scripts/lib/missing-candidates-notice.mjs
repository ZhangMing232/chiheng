/** 缺少候选文件时给诊断推送限频，同时让审核任务保持失败、继续检查候选是否恢复。 */
export const MISSING_CANDIDATE_NOTICE_RETRY_MS = 15 * 60_000;
export const MISSING_CANDIDATE_NOTICE_MAX_ATTEMPTS = 4;

export function missingCandidateNoticeDue(state, now = Date.now()) {
  if (state?.sent === true) return false;
  if ((Number.isInteger(state?.attempts) ? state.attempts : 0) >= MISSING_CANDIDATE_NOTICE_MAX_ATTEMPTS) return false;
  const lastAttempt = Date.parse(state?.lastAttemptAt ?? "");
  return !Number.isFinite(lastAttempt) || now - lastAttempt >= MISSING_CANDIDATE_NOTICE_RETRY_MS;
}

export function nextMissingCandidateNoticeState(state, sent, now = Date.now()) {
  return {
    attempts: (Number.isInteger(state?.attempts) ? state.attempts : 0) + 1,
    lastAttemptAt: new Date(now).toISOString(),
    sent: sent === true,
  };
}
