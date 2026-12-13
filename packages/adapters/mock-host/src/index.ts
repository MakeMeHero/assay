import {
  createAssayEvent,
  eventIdFor,
  sha256,
  type AdapterDescriptor,
  type AssayEvent,
  type AssayEventKind,
  type HostCapabilities,
  type RunMode,
  type VerdictState,
} from '@assay/core';

export const MOCK_HOST_VERSION = '1.0.0';
export const MOCK_ADAPTER_VERSION = '0.1.0';
export const MOCK_HOST_DESCRIPTOR: AdapterDescriptor = {
  adapter: '@assay/adapter-mock-host',
  adapter_version: MOCK_ADAPTER_VERSION,
  host: 'mock-host',
  level: 'L2',
  host_version_range: { min: '1.0.0', max_exclusive: '2.0.0' },
  verified_host_versions: [MOCK_HOST_VERSION],
  verified_at: '2026-12-13',
  capabilities: {
    hook_enabled: true,
    can_block_stop: true,
    can_resume_same_context: true,
    auto_event_collection: true,
  },
  degradation: 'l1-mcp',
};

export interface MockEventIngestResult {
  status: 'accepted' | 'duplicate' | 'conflict';
}

export type MockEventSink = (event: AssayEvent) => MockEventIngestResult;

export interface MockFeedbackCondition {
  check_id: string;
  criterion_id?: string;
  expected: string;
  actual: string;
  execution_status?: string;
  reason?: string;
}

export interface MockValidatorInput {
  event: AssayEvent;
  completion_request_id: string;
  duplicate: boolean;
  mode: RunMode;
}

export interface MockValidatorResult {
  run_id: string;
  verdict: VerdictState;
  action: 'allow' | 'deny_continue' | 'request_review';
  enforced: boolean;
  completion_status: string;
  summary: string;
  missing_conditions?: MockFeedbackCondition[];
  /** True when the gate reused an idempotent decision instead of verifying. */
  reused?: boolean;
}

export type MockValidator = (input: MockValidatorInput) => MockValidatorResult | Promise<MockValidatorResult>;

export interface MockHostOptions {
  sink: MockEventSink;
  validator?: MockValidator;
  readonly descriptor?: Partial<AdapterDescriptor>;
  capabilities?: Partial<HostCapabilities>;
  task_id?: string;
  goal_revision?: number;
  pack_id?: string;
  pack_revision?: number;
  pack_digest?: string;
  session_id?: string;
  mode?: RunMode;
  host_version?: string;
  now?: () => string;
  /**
   * When false the host simulates an Agent that never calls the verifier.
   * The completion must then be displayed as 未验证, never PASS.
   */
  call_validator?: boolean;
}

export interface MockCompletionOutcome {
  event: AssayEvent;
  ingest_status: 'accepted' | 'duplicate' | 'conflict';
  verification_calls: number;
  run_id: string | null;
  verdict: VerdictState | null;
  action: 'allow' | 'block' | 'request_review' | 'unverified' | 'error';
  enforced: boolean;
  completion_status: string | null;
  same_context_continued: boolean;
  message: string;
  missing_conditions: MockFeedbackCondition[];
}

export interface MockScenarioResult {
  events: AssayEvent[];
  outcomes: MockCompletionOutcome[];
}

function defaultNow(): string {
  return new Date().toISOString();
}

export class MockHost {
  private readonly sink: MockEventSink;
  private readonly validator: MockValidator | null;
  private readonly descriptorValue: AdapterDescriptor;
  private readonly now: () => string;
  private readonly taskId: string;
  private readonly goalRevision: number;
  private readonly packId: string | null;
  private readonly packRevision: number | null;
  private readonly packDigest: string | null;
  private readonly sessionId: string;
  private readonly mode: RunMode;
  private readonly callValidator: boolean;
  private readonly events: AssayEvent[] = [];
  private completionCounter = 0;
  private readonly completionSequences = new Map<string, number>();
  private verificationCalls = 0;
  private readonly runIds = new Set<string>();

  constructor(options: MockHostOptions) {
    this.sink = options.sink;
    this.validator = options.validator ?? null;
    this.descriptorValue = {
      ...MOCK_HOST_DESCRIPTOR,
      ...(options.descriptor ?? {}),
      capabilities: { ...MOCK_HOST_DESCRIPTOR.capabilities, ...(options.capabilities ?? {}) },
    };
    this.now = options.now ?? defaultNow;
    this.taskId = options.task_id ?? 'mock-task';
    this.goalRevision = options.goal_revision ?? 1;
    this.packId = options.pack_id ?? null;
    this.packRevision = options.pack_revision ?? null;
    this.packDigest = options.pack_digest ?? null;
    this.sessionId = options.session_id ?? 'mock-session';
    this.mode = options.mode ?? 'audit';
    this.callValidator = options.call_validator ?? true;
  }

  get descriptor(): AdapterDescriptor {
    return this.descriptorValue;
  }

  get hostVersion(): string {
    return this.descriptorValue.verified_host_versions[0] ?? MOCK_HOST_VERSION;
  }

  get eventsRecorded(): AssayEvent[] {
    return [...this.events];
  }

  private build(kind: AssayEventKind, payload: Record<string, unknown>, idParts: Record<string, unknown>): AssayEvent {
    const event = createAssayEvent({
      event_id: eventIdFor({ host: this.descriptorValue.host, session_id: this.sessionId, kind, ...idParts }),
      idempotency_key:
        kind === 'agent.completion_requested'
          ? sha256({
              version: 1,
              task_id: this.taskId,
              goal_revision: this.goalRevision,
              pack_id: this.packId,
              pack_revision: this.packRevision,
              pack_digest: this.packDigest,
              completion_request_id: payload.completion_request_id,
            })
          : eventIdFor({ kind, session_id: this.sessionId, ...idParts }),
      host: this.descriptorValue.host,
      host_version: this.hostVersion,
      adapter_version: this.descriptorValue.adapter_version,
      kind,
      occurred_at: this.now(),
      session_id: this.sessionId,
      task_id: this.taskId,
      goal_revision: this.goalRevision,
      ...(this.packId === null ? {} : { pack_id: this.packId }),
      ...(this.packRevision === null ? {} : { pack_revision: this.packRevision }),
      ...(this.packDigest === null ? {} : { pack_digest: this.packDigest }),
      payload,
    });
    this.events.push(event);
    return event;
  }

  private ingest(event: AssayEvent): MockEventIngestResult {
    return this.sink(event);
  }

  startTask(goal: string): AssayEvent {
    const event = this.build(
      'task.started',
      { goal_digest: sha256(goal), goal_length: goal.length },
      { goal_digest: sha256(goal) },
    );
    this.ingest(event);
    return event;
  }

  toolCompleted(toolName: string, toolUseId: string, input: unknown, output: unknown): AssayEvent {
    const payload = {
      tool_name: toolName,
      tool_use_id: toolUseId,
      input_digest: sha256(input),
      output_digest: sha256(output),
    };
    const event = this.build('tool.completed', payload, { tool_use_id: toolUseId });
    this.ingest(event);
    return event;
  }

  toolFailed(toolName: string, toolUseId: string, input: unknown, error: unknown): AssayEvent {
    const payload = {
      tool_name: toolName,
      tool_use_id: toolUseId,
      input_digest: sha256(input),
      error_digest: sha256(error),
    };
    const event = this.build('tool.failed', payload, { tool_use_id: toolUseId });
    this.ingest(event);
    return event;
  }

  sessionEnded(reason = 'completed'): AssayEvent {
    const event = this.build('session.ended', { reason }, { reason });
    this.ingest(event);
    return event;
  }

  humanOverride(human: string, reason: string): AssayEvent {
    const event = this.build(
      'human.override',
      { human, reason },
      { human, reason, at: this.now() },
    );
    this.ingest(event);
    return event;
  }

  /**
   * Emit an agent.completion_requested event. Reusing completion_request_id is
   * the host-level idempotency signal; the event layer converts it into a
   * duplicate (same payload) or a protocol conflict (different payload).
   */
  async requestCompletion(options: { completion_request_id?: string; note?: string } = {}): Promise<MockCompletionOutcome> {
    const completionRequestId =
      options.completion_request_id ?? `mock-crq-${this.completionCounter + 1}`;
    let sequence = this.completionSequences.get(completionRequestId);
    if (sequence === undefined) {
      this.completionCounter += 1;
      sequence = this.completionCounter;
      this.completionSequences.set(completionRequestId, sequence);
    }
    const event = this.build(
      'agent.completion_requested',
      {
        completion_request_id: completionRequestId,
        sequence,
        ...(options.note === undefined ? {} : { note: options.note }),
      },
      { completion_request_id: completionRequestId },
    );
    const ingest = this.ingest(event);
    if (ingest.status === 'conflict') {
      return this.outcome(event, ingest, {
        action: 'unverified',
        message: '协议冲突：同一 event_id + idempotency_key 的负载摘要不一致，拒绝处理（未验证）',
      });
    }
    if (!this.callValidator || !this.validator) {
      return this.outcome(event, ingest, {
        action: 'unverified',
        message: '未验证：宿主未调用 Assay 验证器',
      });
    }
    try {
      const result = await this.validator({
        event,
        completion_request_id: completionRequestId,
        duplicate: ingest.status === 'duplicate',
        mode: this.mode,
      });
      if (!result.reused) {
        this.verificationCalls += 1;
        this.runIds.add(result.run_id);
      }
      const capabilities = this.descriptorValue.capabilities;
      const canBlock = capabilities.hook_enabled && capabilities.can_block_stop && capabilities.can_resume_same_context;
      let action: MockCompletionOutcome['action'];
      if (result.action === 'deny_continue') action = canBlock ? 'block' : 'allow';
      else if (result.action === 'request_review') action = 'request_review';
      else action = 'allow';
      const enforced = result.enforced && canBlock;
      let message = result.summary;
      if (result.action === 'deny_continue' && !canBlock) {
        message = `未强制/未验证：宿主不具备阻止结束并恢复同一上下文的能力。${message}`;
      }
      return this.outcome(event, ingest, {
        action,
        verdict: result.verdict,
        enforced,
        run_id: result.run_id,
        completion_status: result.completion_status,
        same_context_continued: action === 'block',
        message,
        missing_conditions: result.missing_conditions ?? [],
        verification_calls: result.reused ? 0 : 1,
      });
    } catch (error) {
      return this.outcome(event, ingest, {
        action: 'error',
        verdict: 'UNKNOWN',
        message: `门禁故障，未强制/未验证：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private outcome(
    event: AssayEvent,
    ingest: MockEventIngestResult,
    overrides: Partial<MockCompletionOutcome>,
  ): MockCompletionOutcome {
    return {
      event,
      ingest_status: ingest.status,
      verification_calls: overrides.verification_calls ?? 0,
      run_id: overrides.run_id ?? null,
      verdict: overrides.verdict ?? null,
      action: overrides.action ?? 'unverified',
      enforced: overrides.enforced ?? false,
      completion_status: overrides.completion_status ?? null,
      same_context_continued: overrides.same_context_continued ?? false,
      message: overrides.message ?? '未验证',
      missing_conditions: overrides.missing_conditions ?? [],
    };
  }

  /**
   * Full lifecycle replay matching the Claude Code hook sequence. Failure
   * injection is explicit; a failed tool does not itself produce a verdict.
   */
  async replayLifecycle(options: { tool_failure?: boolean } = {}): Promise<MockScenarioResult> {
    this.startTask('Mock Host lifecycle replay');
    this.toolCompleted('Read', 'tool-1', { file: 'src/module.js' }, { ok: true });
    if (options.tool_failure) {
      this.toolFailed('Edit', 'tool-2', { file: 'src/module.js' }, { message: 'permission denied' });
    } else {
      this.toolCompleted('Edit', 'tool-2', { file: 'src/module.js' }, { ok: true });
    }
    const completion = await this.requestCompletion();
    this.sessionEnded(options.tool_failure ? 'tool_failure' : 'completed');
    return { events: [...this.events], outcomes: [completion] };
  }

  sampleEvents(): AssayEvent[] {
    const samples: AssayEvent[] = [];
    samples.push(
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'task.started' }),
        idempotency_key: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'task.started' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'task.started',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { goal_digest: sha256('sample goal'), goal_length: 11 },
      }),
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'tool.completed' }),
        idempotency_key: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'tool.completed' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'tool.completed',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { tool_name: 'Read', tool_use_id: 'tool-1', output_digest: sha256({ ok: true }) },
      }),
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'tool.failed' }),
        idempotency_key: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'tool.failed' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'tool.failed',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { tool_name: 'Edit', tool_use_id: 'tool-2', error_digest: sha256('failed') },
      }),
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'agent.completion_requested' }),
        idempotency_key: sha256({ host: 'mock-host', session: 'sample', completion_request_id: 'sample-crq' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'agent.completion_requested',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { completion_request_id: 'sample-crq', sequence: 1 },
      }),
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'session.ended' }),
        idempotency_key: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'session.ended' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'session.ended',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { reason: 'completed' },
      }),
      createAssayEvent({
        event_id: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'human.override' }),
        idempotency_key: eventIdFor({ host: 'mock-host', session: 'sample', kind: 'human.override' }),
        host: 'mock-host',
        host_version: MOCK_HOST_VERSION,
        adapter_version: MOCK_ADAPTER_VERSION,
        kind: 'human.override',
        occurred_at: this.now(),
        session_id: 'sample',
        task_id: this.taskId,
        goal_revision: this.goalRevision,
        payload: { human: 'reviewer', reason: 'manual review' },
      }),
    );
    return samples;
  }

  verificationRunCount(): number {
    return this.verificationCalls;
  }

  distinctRunIds(): string[] {
    return [...this.runIds];
  }
}