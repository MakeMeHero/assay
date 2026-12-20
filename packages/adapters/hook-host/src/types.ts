import type { AdapterDescriptor, AssayEventKind, HostCapabilities, RunMode } from '@assay/core';
import type {
  AnswerGateInput,
  AnswerVerifyResult,
  GateDecision,
  GateRunInput,
  GateRunResult,
  GateServiceConfig,
} from '@assay/gate';
import type { Store } from '@assay/storage';

export interface HookAdapterConfig {
  spec_version: '0.1.0';
  task_id: string;
  pack: string;
  workspace: string;
  mode: RunMode;
  repo_id?: string;
  host_version?: string;
  max_rounds?: number;
  max_elapsed_ms?: number;
  max_tokens?: number;
}

export interface NormalizedHookEvent {
  eventName: string;
  sessionId: string | null;
  transcriptPath?: string;
  cwd?: string;
  prompt?: string;
  toolName?: string;
  toolUseId?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  error?: unknown;
  stopHookActive?: boolean;
  source?: string;
  reason?: string;
  loopCount?: number;
  status?: string;
  raw: Record<string, unknown>;
}

export interface TranscriptTurn {
  question: string;
  answer: string;
  readOnly: boolean;
}

export interface HookAdapterRuntime {
  projectRoot: string;
  config: HookAdapterConfig;
  projectConfig: GateServiceConfig;
  store: Store;
  now?: () => string;
  gateRunner?: (input: GateRunInput) => Promise<GateRunResult>;
  hostVersion?: string;
  /**
   * Test/contract hook: when a host loses hook capability the adapter must
   * degrade instead of claiming enforcement. Production uses the descriptor.
   */
  hostCapabilities?: HostCapabilities;
  adapterDescriptor?: AdapterDescriptor;
  answerGateRunner?: (input: AnswerGateInput) => Promise<AnswerVerifyResult>;
}

export interface HookAdapterResult {
  output: Record<string, unknown>;
  action: 'allow' | 'block';
  decision?: GateDecision;
  run_id?: string;
  error: string | null;
  refused?: boolean;
  conflict?: boolean;
  duplicate?: boolean;
  degraded?: boolean;
  reused?: boolean;
  event_id?: string;
  answer_decision?: GateDecision;
  answer_run_id?: string;
}

export interface HookHostProfile {
  host: string;
  hostLabel: string;
  descriptor: AdapterDescriptor;
  eventMap: Record<string, AssayEventKind>;
  auditActor: string;
  /**
   * Normalize a raw host hook payload into the canonical shape. `eventOverride`
   * is passed when the CLI invocation names the hook event explicitly (hosts
   * whose payload does not carry `hook_event_name`).
   */
  normalize(raw: Record<string, unknown>, eventOverride?: string): NormalizedHookEvent;
  /** Encode a verified FAILED decision that must stop the host from ending. */
  encodeStopBlock(reason: string): Record<string, unknown>;
  /** Encode a human-visible message when the host supports one; may return {}. */
  encodeSystemMessage(message: string): Record<string, unknown>;
  /** Encode a degraded/fault message; defaults to encodeSystemMessage. */
  encodeDegradedMessage?(message: string): Record<string, unknown>;
  /** Host-specific extra fields for agent.completion_requested payloads. */
  completionPayload?(event: NormalizedHookEvent): Record<string, unknown>;
  /** Transcript parser for the answer-verification lane; null disables it. */
  extractTranscriptTurn(transcriptPath: string | undefined): TranscriptTurn | null;
  /** Whether the answer-verification lane runs at all for this host. */
  answerLane?: boolean;
  /** Optional predicate deciding whether a stop event should enter the gate. */
  shouldGate?(event: NormalizedHookEvent): boolean;
  /** Prefix used for a lazily-created task goal when no prompt was observed. */
  defaultTaskGoalPrefix?: string;
}
