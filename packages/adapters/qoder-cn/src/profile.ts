import {
  defaultTranscriptExtractor,
  defineHookProfile,
  normalizeClaudeStyleEvent,
} from '@assay/adapter-hook-host';
import { QODER_CN_DESCRIPTOR, QODER_CN_EVENT_MAP } from './types.js';

export const QODER_CN_HOOK_PROFILE = defineHookProfile({
  host: 'qoder-cn',
  hostLabel: 'Qoder CN',
  descriptor: QODER_CN_DESCRIPTOR,
  eventMap: QODER_CN_EVENT_MAP,
  auditActor: 'assay-qoder-cn-adapter',
  defaultTaskGoalPrefix: 'Qoder CN',
  normalize: normalizeClaudeStyleEvent,
  encodeStopBlock: (reason) => ({ decision: 'block', reason }),
  encodeSystemMessage: (message) => ({ systemMessage: message }),
  extractTranscriptTurn: defaultTranscriptExtractor,
  answerLane: true,
});
