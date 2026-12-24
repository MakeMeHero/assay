import type { Translate } from './locales';

export interface FailureReasonCopy {
  title: string;
  detail: string;
}

const EXACT_COPY_IDS: Record<string, string> = {
  'check-answer-satisfaction': 'answerSatisfaction',
  'c-answer-satisfies': 'answerSatisfaction',
  'check-answer-references': 'answerReferences',
  'c-answer-references': 'answerReferences',
  'check-maintainer-test': 'maintainerTests',
  'check-acceptance': 'acceptance',
  'check-protected-maintainer-tests': 'protectedTests',
  'check-protected-lockfiles': 'protectedLockfiles',
  '<verdict>': 'verdictOnly',
  FAILED: 'legacyFailed',
  UNKNOWN: 'unknownVerdict',

  ANSWER_REFERENCE_NOT_FOUND: 'answerReferences',
  ANSWER_PAYLOAD_MISSING: 'answerPayload',
  JUDGE_NOT_CONFIGURED: 'judgeConfig',
  JUDGE_API_KEY_MISSING: 'judgeConfig',
  JUDGE_TIMEOUT: 'judgeTimeout',
  JUDGE_NETWORK_ERROR: 'judgeService',
  JUDGE_HTTP_ERROR: 'judgeService',
  JUDGE_OUTPUT_UNUSABLE: 'judgeOutput',
  JUDGE_INVALID_RESPONSE: 'judgeOutput',
  JUDGE_MISSING_REASON: 'judgeOutput',
  JUDGE_EVIDENCE_CHANGED: 'staleEvidence',
  JUDGE_INVALID_EVIDENCE_REFS: 'judgeOutput',
  JUDGE_PASS_WITHOUT_EVIDENCE: 'judgeOutput',
  JUDGE_INVALID_RESULT: 'judgeOutput',
  JUDGE_UNKNOWN: 'judgeUnknown',
  JUDGE_FAIL: 'judgeFail',
  SELF_REPORT_ONLY: 'selfReport',
  STALE_EVIDENCE: 'staleEvidence',
  NO_GIT_BASELINE: 'gitBaseline',
  TIMED_OUT: 'timedOut',
  MISSING_EVIDENCE: 'evidenceMissing',
  INSUFFICIENT_EVIDENCE: 'evidenceMissing',
  NON_COMPLETED_STATUS_CANNOT_PASS: 'incompleteSummary',
  PROVIDER_UNKNOWN: 'providerMissing',
  DB_CONNECT_FAILED: 'dbConnect',
  DB_CREDENTIAL_MISSING: 'dbCredential',
};

export function describeFailureReason(key: string, t: Translate): FailureReasonCopy {
  const trimmed = key.trim();
  const code = trimmed.split(':', 1)[0]?.trim() ?? '';
  let copyId = EXACT_COPY_IDS[trimmed] ?? EXACT_COPY_IDS[code];

  if (copyId === undefined) {
    if (trimmed.startsWith('只读轮次') || trimmed.includes('未运行项目 Pack')) {
      copyId = 'readOnly';
    } else if (trimmed.startsWith('无法完成验证')) {
      copyId = 'incompleteSummary';
    } else if (trimmed.startsWith('验证未通过')) {
      copyId = 'failedSummary';
    } else if (/^check-/i.test(trimmed)) {
      copyId = 'customCheck';
    } else if (/^[ci]-/.test(trimmed)) {
      copyId = 'criterion';
    } else if (/[㐀-鿿]/.test(trimmed)) {
      copyId = 'genericSummary';
    } else {
      copyId = 'other';
    }
  }

  return {
    title: t(`reason.${copyId}Title`),
    detail: t(`reason.${copyId}Detail`),
  };
}
