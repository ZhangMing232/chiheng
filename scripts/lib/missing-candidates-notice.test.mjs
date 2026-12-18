import assert from "node:assert/strict";
import { test } from "node:test";
import {
  missingCandidateNoticeDue,
  nextMissingCandidateNoticeState,
  MISSING_CANDIDATE_NOTICE_MAX_ATTEMPTS,
  MISSING_CANDIDATE_NOTICE_RETRY_MS,
} from "./missing-candidates-notice.mjs";

test("missing candidate notice is retried at a bounded interval and stops after success", () => {
  const now = Date.parse("2026-12-17T01:00:00.000Z");
  assert.equal(missingCandidateNoticeDue(null, now), true);
  const failed = nextMissingCandidateNoticeState(null, false, now);
  assert.equal(missingCandidateNoticeDue(failed, now + MISSING_CANDIDATE_NOTICE_RETRY_MS - 1), false);
  assert.equal(missingCandidateNoticeDue(failed, now + MISSING_CANDIDATE_NOTICE_RETRY_MS), true);
  const sent = nextMissingCandidateNoticeState(failed, true, now + MISSING_CANDIDATE_NOTICE_RETRY_MS);
  assert.equal(missingCandidateNoticeDue(sent, now + 86_400_000), false);
});

test("missing candidate notice stops after the retry budget", () => {
  const state = { attempts: MISSING_CANDIDATE_NOTICE_MAX_ATTEMPTS, sent: false };
  assert.equal(missingCandidateNoticeDue(state), false);
});
