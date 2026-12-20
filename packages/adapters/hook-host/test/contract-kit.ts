import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssayEvent,
  type AdapterDescriptor,
  type HostCapabilities,
  type RunMode,
} from '@assay/core';
import {
  contractObservation,
  type ContractAdapter,
  type ContractObservation,
  type ContractScenarioId,
} from '@assay/adapter-contract';
import type { GateDecision, GateRunInput, GateRunResult } from '@assay/gate';
import { Store } from '@assay/storage';
import {
  handleHostHook,
  previewHostCompletionEvent,
  type HookAdapterResult,
  type HookAdapterRuntime,
  type HookHostProfile,
} from '../src/index.js';

type Verdict = 'PASS' | 'FAILED' | 'UNKNOWN';

function capableHost(profile: HookHostProfile): HostCapabilities {
  return { ...profile.descriptor.capabilities };
}

function tempRoot(): string {
  return mkdtempSync(path.join(os.tmpdir(), `assay-${'hook'}-contract-`));
}

export function syntheticDecision(verdict: Verdict, caps: HostCapabilities, mode: RunMode): GateDecision {
  const canEnforce = caps.hook_enabled && caps.can_block_stop && caps.can_resume_same_context;
  const missing = {
    check_id: 'check-contract',
    criterion_id: 'c-contract',
    expected: 'PASS' as const,
    actual: verdict === 'FAILED' ? ('FAIL' as const) : ('UNKNOWN' as const),
    execution_status: 'COMPLETED' as const,
    reason: verdict === 'FAILED' ? 'contract test failure' : 'evidence insufficient',
    evidence_refs: ['ev-contract-1'],
  };
  const coverage = {
    total_checks: 1,
    required_checks: 1,
    optional_checks: 0,
    passed: verdict === 'PASS' ? 1 : 0,
    failed: verdict === 'FAILED' ? 1 : 0,
    unknown: verdict === 'UNKNOWN' ? 1 : 0,
    uncovered_criteria: [],
    optional_unknown_checks: [],
  };
  if (verdict === 'PASS') {
    return {
      action: 'allow',
      mode,
      enforced: canEnforce,
      verdict: 'PASS',
      feedback: {
        summary: '验证通过：全部必需条件通过。',
        missing_conditions: [],
        next_action: '可以结束任务。',
        display_label: '验证通过',
      },
      coverage,
      remediation_round: 0,
      idempotency_key: 'sha256:idem',
      failure_signature: null,
      completion_status: 'verified',
      reasons: [{ code: 'PASS', message: 'all required conditions passed' }],
    };
  }
  if (verdict === 'UNKNOWN') {
    return {
      action: 'request_review',
      mode,
      enforced: canEnforce,
      verdict: 'UNKNOWN',
      feedback: {
        summary: '验证未通过：1 个缺失条件。',
        missing_conditions: [missing],
        next_action: '需要人工确认后处理。',
        display_label: '未验证，需人工确认',
      },
      coverage,
      remediation_round: 0,
      idempotency_key: 'sha256:idem',
      failure_signature: null,
      completion_status: 'needs_review',
      reasons: [{ code: 'UNKNOWN_REQUIRES_REVIEW', message: 'insufficient evidence cannot trigger automatic repair' }],
    };
  }
  if (!canEnforce || mode !== 'enforce') {
    return {
      action: 'allow',
      mode,
      enforced: false,
      verdict: 'FAILED',
      feedback: {
        summary: '验证未通过：1 个缺失条件（未强制/未验证）。',
        missing_conditions: [missing],
        next_action: '请人工处理缺失条件。',
        display_label: '未强制/未验证（宿主不具备强制力）',
      },
      coverage,
      remediation_round: 0,
      idempotency_key: 'sha256:idem',
      failure_signature: 'sha256:failure',
      completion_status: 'failed_unverified',
      reasons: [{ code: 'HOST_CANNOT_ENFORCE', message: 'the host cannot block the stop event' }],
    };
  }
  return {
    action: 'deny_continue',
    mode,
    enforced: true,
    verdict: 'FAILED',
    feedback: {
      summary: '验证未通过：1 个缺失条件。',
      missing_conditions: [missing],
      next_action: '门禁只会重新验证，不会重放历史写操作。',
      display_label: '验证失败，回到原任务上下文修复（第 1/2 轮）',
    },
    coverage,
    remediation_round: 1,
    idempotency_key: 'sha256:idem',
    failure_signature: 'sha256:failure',
    completion_status: 'needs_review',
    reasons: [{ code: 'REMEDIATE_IN_CONTEXT', message: 'repair round 1/2' }],
  };
}

export function gateResult(runId: string, decision: GateDecision, completionRequestId: string, reused: boolean): GateRunResult {
  return {
    run_id: runId,
    decision,
    verdict: { verdict: decision.verdict },
    reused,
    completion_request: { completion_request_id: completionRequestId },
    report: null,
  } as unknown as GateRunResult;
}

export function idempotentRunner(verdict: Verdict, caps: HostCapabilities, mode: RunMode) {
  const runs = new Map<string, { runId: string; decision: GateDecision }>();
  const state = { validationCalls: 0, runIds: [] as string[], requestIds: [] as string[] };
  async function runner(input: GateRunInput): Promise<GateRunResult> {
    state.requestIds.push(input.completionRequestId);
    const existing = runs.get(input.completionRequestId);
    if (existing) return gateResult(existing.runId, existing.decision, input.completionRequestId, true);
    const runId = `run_contract_${runs.size + 1}`;
    const decision = syntheticDecision(verdict, caps, mode);
    runs.set(input.completionRequestId, { runId, decision });
    state.validationCalls += 1;
    state.runIds.push(runId);
    return gateResult(runId, decision, input.completionRequestId, false);
  }
  return { runner, state };
}

export function stopEvent(
  profile: HookHostProfile,
  sessionId: string,
  root: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  if (profile.host === 'cursor') {
    return { conversation_id: sessionId, status: 'completed', loop_count: 0, cwd: root, ...extra };
  }
  return { hook_event_name: 'Stop', session_id: sessionId, stop_hook_active: false, cwd: root, ...extra };
}

function stopVariants(profile: HookHostProfile): [Record<string, unknown>, Record<string, unknown>] {
  if (profile.host === 'cursor') return [{ loop_count: 0 }, { loop_count: 1 }];
  return [{ stop_hook_active: false }, { stop_hook_active: true }];
}

function stopOverride(profile: HookHostProfile): { eventOverride?: string } | undefined {
  return profile.host === 'cursor' ? { eventOverride: 'stop' } : undefined;
}

export function makeRuntime(
  profile: HookHostProfile,
  root: string,
  store: Store,
  overrides: Partial<HookAdapterRuntime> = {},
): HookAdapterRuntime {
  const descriptor: AdapterDescriptor = profile.descriptor;
  return {
    projectRoot: root,
    config: {
      spec_version: '0.1.0',
      task_id: `${profile.host}-task`,
      pack: 'pack.yaml',
      workspace: '.',
      mode: 'enforce',
      host_version: descriptor.verified_host_versions[0] ?? descriptor.host_version_range.min,
    },
    projectConfig: {
      database: ':memory:',
      evidenceDir: path.join(root, 'evidence'),
      workspaceRoots: [root],
    },
    store,
    now: () => new Date().toISOString(),
    ...overrides,
  };
}

function outputText(result: HookAdapterResult): string {
  const output = result.output && typeof result.output === 'object' ? result.output : {};
  const record = output as Record<string, unknown>;
  const text =
    record.systemMessage ??
    record.reason ??
    record.followup_message ??
    (typeof record.decision === 'string' && record.decision === 'block' ? 'block' : undefined) ??
    result.error ??
    '';
  return String(text);
}

function actionOf(result: HookAdapterResult): ContractObservation['action'] {
  if (result.action === 'block') return 'block';
  if (result.decision?.action === 'request_review') return 'request_review';
  return 'allow';
}

function feedbackOf(decision: GateDecision | undefined): ContractObservation['feedback'] {
  if (!decision) return null;
  return {
    summary: decision.feedback.summary,
    missing_conditions: decision.feedback.missing_conditions.map((condition) => ({
      check_id: condition.check_id,
      criterion_id: condition.criterion_id,
      expected: condition.expected,
      actual: condition.actual,
      execution_status: condition.execution_status,
      reason: condition.reason,
    })),
  };
}

function observationFrom(
  scenario: ContractScenarioId,
  profile: HookHostProfile,
  result: HookAdapterResult,
  state: { validationCalls: number; runIds: string[]; requestIds: string[] } | null,
  overrides: Partial<ContractObservation> = {},
): ContractObservation {
  return contractObservation(scenario, {
    host: profile.host,
    verdict: result.decision?.verdict ?? null,
    action: actionOf(result),
    enforced: result.decision?.enforced ?? false,
    active_verification: result.decision !== undefined,
    validator_calls: state?.validationCalls ?? 0,
    run_ids: state ? [...new Set(state.runIds)] : [],
    completion_request_ids: state ? [...new Set(state.requestIds)] : [],
    feedback: feedbackOf(result.decision),
    completion_status: result.decision?.completion_status ?? null,
    same_context_continued: result.action === 'block',
    duplicate_detected: result.duplicate === true,
    conflict: result.conflict === true,
    refused: result.refused === true,
    degraded: result.degraded === true,
    message: outputText(result),
    ...overrides,
  });
}

function sampleRawEvents(profile: HookHostProfile, root: string): Array<{ rawName: string; raw: Record<string, unknown> }> {
  const events: Array<{ rawName: string; raw: Record<string, unknown> }> = [];
  for (const rawName of Object.keys(profile.eventMap)) {
    events.push({
      rawName,
      raw: {
        session_id: 'contract-sample',
        cwd: root,
        prompt: 'Implement the contract sample',
        tool_name: 'Edit',
        tool_use_id: 'tool-1',
        tool_input: {},
        tool_response: { ok: true },
        error: 'denied',
        stop_hook_active: false,
        status: 'completed',
        loop_count: 0,
        source: 'exit',
        reason: 'exit',
      },
    });
  }
  return events;
}

export function createHookContractAdapter(profile: HookHostProfile): ContractAdapter {
  const descriptor = profile.descriptor;
  const override = stopOverride(profile);

  async function withRuntime<T>(
    options: Partial<HookAdapterRuntime>,
    fn: (ctx: { runtime: HookAdapterRuntime; store: Store; root: string }) => Promise<T>,
  ): Promise<T> {
    const root = tempRoot();
    const store = new Store(':memory:');
    try {
      const runtime = makeRuntime(profile, root, store, options);
      return await fn({ runtime, store, root });
    } finally {
      store.close();
    }
  }

  async function simpleScenario(
    scenario: ContractScenarioId,
    options: { verdict: Verdict; caps?: HostCapabilities; mode?: RunMode },
  ): Promise<ContractObservation> {
    const caps = options.caps ?? capableHost(profile);
    const mode = options.mode ?? 'enforce';
    const built = idempotentRunner(options.verdict, caps, mode);
    return withRuntime(
      { gateRunner: built.runner, hostCapabilities: caps },
      async ({ runtime, root }) => {
        const raw = stopEvent(profile, `contract-${scenario}`, root);
        const result = await handleHostHook(raw, profile, runtime, override);
        return observationFrom(scenario, profile, result, built.state);
      },
    );
  }

  return {
    descriptor,
    async sampleEvents() {
      const built = idempotentRunner('PASS', capableHost(profile), 'enforce');
      return withRuntime({ gateRunner: built.runner }, async ({ runtime, store, root }) => {
        for (const { rawName, raw } of sampleRawEvents(profile, root)) {
          await handleHostHook(raw, profile, runtime, { eventOverride: rawName });
        }
        return store.listProtocolEvents('contract-sample').map((record) => createAssayEvent(record as never));
      });
    },
    async run(scenario) {
      switch (scenario) {
        case 'normal-pass':
          return simpleScenario(scenario, { verdict: 'PASS' });
        case 'failed-return':
          return simpleScenario(scenario, { verdict: 'FAILED' });
        case 'unknown-review':
          return simpleScenario(scenario, { verdict: 'UNKNOWN' });
        case 'hook-missing': {
          const degraded: HostCapabilities = {
            hook_enabled: false,
            can_block_stop: false,
            can_resume_same_context: false,
            auto_event_collection: false,
          };
          return simpleScenario(scenario, { verdict: 'FAILED', caps: degraded });
        }
        case 'duplicate-completion': {
          const caps = capableHost(profile);
          const built = idempotentRunner('FAILED', caps, 'enforce');
          return withRuntime({ gateRunner: built.runner, hostCapabilities: caps }, async ({ runtime, root }) => {
            const raw = stopEvent(profile, 'contract-duplicate', root);
            await handleHostHook(raw, profile, runtime, override);
            const second = await handleHostHook(raw, profile, runtime, override);
            return observationFrom(scenario, profile, second, built.state);
          });
        }
        case 'fresh-completion': {
          const caps = capableHost(profile);
          const built = idempotentRunner('FAILED', caps, 'enforce');
          return withRuntime({ gateRunner: built.runner, hostCapabilities: caps }, async ({ runtime, root }) => {
            const [firstExtra, secondExtra] = stopVariants(profile);
            await handleHostHook(stopEvent(profile, 'contract-fresh', root, firstExtra), profile, runtime, override);
            const second = await handleHostHook(
              stopEvent(profile, 'contract-fresh', root, secondExtra),
              profile,
              runtime,
              override,
            );
            return observationFrom(scenario, profile, second, built.state);
          });
        }
        case 'payload-conflict': {
          const built = idempotentRunner('PASS', capableHost(profile), 'enforce');
          return withRuntime({ gateRunner: built.runner }, async ({ runtime, store, root }) => {
            const raw = stopEvent(profile, 'contract-conflict', root);
            const preview = previewHostCompletionEvent(raw, profile, runtime, override);
            if (!preview) throw new Error('adapter did not produce a completion event preview');
            const tampered = createAssayEvent({
              event_id: preview.event_id,
              idempotency_key: preview.idempotency_key,
              host: preview.host,
              host_version: preview.host_version,
              adapter_version: preview.adapter_version,
              kind: preview.kind,
              occurred_at: preview.occurred_at,
              session_id: preview.session_id,
              task_id: preview.task_id,
              goal_revision: preview.goal_revision,
              payload: { ...(preview.payload as Record<string, unknown>), note: 'tampered' },
            });
            store.recordProtocolEvent(tampered);
            const result = await handleHostHook(raw, profile, runtime, override);
            return observationFrom(scenario, profile, result, built.state, { verdict: 'UNKNOWN' });
          });
        }
        case 'gate-fault':
          return withRuntime(
            {
              gateRunner: async () => {
                throw new Error('database is locked');
              },
            },
            async ({ runtime, root }) => {
              const raw = stopEvent(profile, 'contract-fault', root);
              const result = await handleHostHook(raw, profile, runtime, override);
              return observationFrom(scenario, profile, result, null, { verdict: 'UNKNOWN' });
            },
          );
        case 'unsupported-version':
          return withRuntime(
            {
              hostVersion: '99.0.0',
              gateRunner: async () => {
                throw new Error('gate must not run for a refused adapter');
              },
            },
            async ({ runtime, root }) => {
              const raw = stopEvent(profile, 'contract-version', root);
              const result = await handleHostHook(raw, profile, runtime, override);
              return observationFrom(scenario, profile, result, null, { action: 'refused' });
            },
          );
        default:
          throw new Error(`unknown contract scenario: ${String(scenario)}`);
      }
    },
  };
}
