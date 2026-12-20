import {
  defineHookProfile,
  normalizeClaudeStyleEvent,
} from '@assay/adapter-hook-host';
import { CODEX_DESCRIPTOR, CODEX_EVENT_MAP } from './types.js';

export const CODEX_HOOK_PROFILE = defineHookProfile({
  host: 'codex',
  hostLabel: 'Codex',
  descriptor: CODEX_DESCRIPTOR,
  eventMap: CODEX_EVENT_MAP,
  auditActor: 'assay-codex-adapter',
  defaultTaskGoalPrefix: 'Codex',
  normalize: normalizeClaudeStyleEvent,
  encodeStopBlock: (reason) => ({ decision: 'block', reason }),
  // Codex documents decision/reason for Stop; systemMessage carries the
  // human-visible audit/degradation note and is ignored if unsupported.
  encodeSystemMessage: (message) => ({ systemMessage: message }),
  // Codex transcripts are not consumed until their format is verified on a real host.
  extractTranscriptTurn: () => null,
  answerLane: false,
});
