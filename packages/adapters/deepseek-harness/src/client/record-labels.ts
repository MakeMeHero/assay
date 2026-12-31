import { describeFailureReason } from './failure-reasons';
import type { Translate } from './locales';

export function executionStatusLabelOf(status: string, t: Translate): string {
  switch (status.trim().toUpperCase()) {
    case 'COMPLETED':
      return t('execStatus.completed');
    case 'NOT_RUN':
      return t('execStatus.notRun');
    case 'PENDING':
      return t('execStatus.pending');
    case 'RUNNING':
      return t('execStatus.running');
    case 'FAILED':
      return t('execStatus.failed');
    case 'TIMEOUT':
    case 'TIMED_OUT':
      return t('execStatus.timeout');
    case 'SKIPPED':
      return t('execStatus.skipped');
    default:
      return status;
  }
}

export function expectationLabelOf(value: string, t: Translate): string {
  switch (value.trim().toUpperCase()) {
    case 'PASS':
    case 'PASSED':
      return t('status.pass');
    case 'FAIL':
    case 'FAILED':
      return t('status.failed');
    case 'UNKNOWN':
      return t('status.unknown');
    case 'COMPLETED':
      return t('execStatus.completed');
    case 'NOT_RUN':
      return t('execStatus.notRun');
    default:
      return value;
  }
}

export function answerStatusLabelOf(status: string, t: Translate): string {
  switch (status.trim().toUpperCase()) {
    case 'JUDGE_REQUIRED':
      return t('answerStatus.judgeRequired');
    case 'FINAL':
      return t('answerStatus.final');
    case 'PENDING':
      return t('answerStatus.pending');
    case 'RUNNING':
      return t('answerStatus.running');
    case 'SKIPPED':
      return t('answerStatus.skipped');
    case 'FAILED':
    case 'ERROR':
      return t('answerStatus.failed');
    case 'UNKNOWN':
      return t('answerStatus.unknown');
    default:
      return status;
  }
}

export function actionLabelOf(action: string, t: Translate): string {
  switch (action.trim().toLowerCase()) {
    case 'allow':
      return t('action.allow');
    case 'block':
    case 'blocked':
    case 'deny':
      return t('action.block');
    case 'warn':
      return t('action.warn');
    default:
      return action;
  }
}

export function completionStatusLabelOf(status: string, t: Translate): string {
  switch (status.trim().toLowerCase()) {
    case 'verified':
      return t('completion.verified');
    case 'failed_unverified':
      return t('completion.failedUnverified');
    case 'unknown_unverified':
      return t('completion.unknownUnverified');
    default:
      return status;
  }
}

export function hostLabelOf(host: string, t: Translate): string {
  if (host.trim().toLowerCase() === 'mcp-only') return t('record.hostMcpOnly');
  return host;
}

export function conditionReasonLabelOf(reason: string, t: Translate): string {
  const copy = describeFailureReason(reason, t);
  if (copy.title === t('reason.otherTitle') && copy.detail === t('reason.otherDetail')) {
    return reason;
  }
  return `${copy.title}：${copy.detail}`;
}
