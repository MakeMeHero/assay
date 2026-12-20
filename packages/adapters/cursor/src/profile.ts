import {
  defineHookProfile,
  normalizeClaudeStyleEvent,
} from '@assay/adapter-hook-host';
import { CURSOR_DESCRIPTOR, CURSOR_EVENT_MAP } from './types.js';

export const CURSOR_HOOK_PROFILE = defineHookProfile({
  host: 'cursor',
  hostLabel: 'Cursor',
  descriptor: CURSOR_DESCRIPTOR,
  eventMap: CURSOR_EVENT_MAP,
  auditActor: 'assay-cursor-adapter',
  defaultTaskGoalPrefix: 'Cursor',
  normalize: normalizeClaudeStyleEvent,
  encodeStopBlock: (reason) => ({ followup_message: reason }),
  // Cursor documents followup_message for stop; systemMessage carries the
  // human-visible audit/degradation note and is ignored if unsupported.
  encodeSystemMessage: (message) => ({ systemMessage: message }),
  completionPayload: (event) => ({
    ...(event.status === undefined ? {} : { status: event.status }),
    ...(event.loopCount === undefined ? {} : { loop_count: event.loopCount }),
  }),
  // Aborted/errored turns must be allowed to stop without entering the gate.
  shouldGate: (event) => event.status === undefined || event.status === 'completed',
  // Cursor transcripts are not consumed until their format is verified on a real host.
  extractTranscriptTurn: () => null,
  answerLane: false,
});
