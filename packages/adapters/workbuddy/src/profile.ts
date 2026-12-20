import {
  defaultTranscriptExtractor,
  defineHookProfile,
  normalizeClaudeStyleEvent,
} from '@assay/adapter-hook-host';
import { WORKBUDDY_DESCRIPTOR, WORKBUDDY_EVENT_MAP } from './types.js';

export const WORKBUDDY_HOOK_PROFILE = defineHookProfile({
  host: 'workbuddy',
  hostLabel: 'WorkBuddy',
  descriptor: WORKBUDDY_DESCRIPTOR,
  eventMap: WORKBUDDY_EVENT_MAP,
  auditActor: 'assay-workbuddy-adapter',
  defaultTaskGoalPrefix: 'WorkBuddy',
  normalize: normalizeClaudeStyleEvent,
  encodeStopBlock: (reason) => ({ decision: 'block', reason }),
  encodeSystemMessage: (message) => ({ systemMessage: message }),
  extractTranscriptTurn: defaultTranscriptExtractor,
  answerLane: true,
});
