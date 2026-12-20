import {
  defaultTranscriptExtractor,
  defineHookProfile,
  normalizeClaudeStyleEvent,
} from '@assay/adapter-hook-host';
import { CLAUDE_CODE_DESCRIPTOR, CLAUDE_EVENT_MAP } from './types.js';

export const CLAUDE_HOOK_PROFILE = defineHookProfile({
  host: 'claude-code',
  hostLabel: 'Claude Code',
  descriptor: CLAUDE_CODE_DESCRIPTOR,
  eventMap: CLAUDE_EVENT_MAP,
  auditActor: 'assay-claude-adapter',
  defaultTaskGoalPrefix: 'Claude Code',
  normalize: normalizeClaudeStyleEvent,
  encodeStopBlock: (reason) => ({ decision: 'block', reason }),
  encodeSystemMessage: (message) => ({ systemMessage: message }),
  extractTranscriptTurn: defaultTranscriptExtractor,
  answerLane: true,
});
