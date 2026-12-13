import { validateEventDocument } from '@assay/schemas';
import type { AssayEvent } from '@assay/core';
import {
  ADAPTER_CASES,
  type ContractAdapter,
  type ContractCaseResult,
  type ContractObservation,
  type ContractSuiteResult,
} from './types.js';

function fail(message: string): never {
  throw new Error(message);
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const issues = (error as Error & { issues?: Array<{ path?: string; message?: string }> }).issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return `${error.message} (${issues.map((issue) => `${issue.path ?? '/'}: ${issue.message ?? 'invalid'}`).join('; ')})`;
  }
  return error.message;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function hostCanEnforce(adapter: ContractAdapter): boolean {
  const capabilities = adapter.descriptor.capabilities;
  return capabilities.hook_enabled && capabilities.can_block_stop && capabilities.can_resume_same_context;
}

function textOf(observation: ContractObservation): string {
  return [observation.message ?? '', observation.feedback?.summary ?? ''].join(' ');
}

function missingConditions(observation: ContractObservation) {
  return observation.feedback?.missing_conditions ?? [];
}

function assertNotPass(observation: ContractObservation, message: string): void {
  assert(observation.verdict !== 'PASS', `${message}: verdict must not be PASS`);
}

function checkEventSchema(events: AssayEvent[]): void {
  assert(events.length > 0, 'adapter produced no sample events');
  assert(
    events.some((event) => event.kind === 'agent.completion_requested'),
    'sample events must cover agent.completion_requested',
  );
  const keys = new Set<string>();
  for (const event of events) {
    validateEventDocument(event);
    assert(event.trust === 'HOST_OBSERVED', `event ${event.event_id} must stay HOST_OBSERVED`);
    const key = `${event.event_id}:${event.idempotency_key}`;
    assert(!keys.has(key), `duplicate sample event key: ${key}`);
    keys.add(key);
  }
}

function checkNormalPass(adapter: ContractAdapter, observation: ContractObservation): void {
  assert(observation.verdict === 'PASS', `normal-pass: expected PASS, got ${String(observation.verdict)}`);
  assert(observation.active_verification, 'normal-pass: the validator must actually run');
  assert(observation.run_ids.length > 0, 'normal-pass: a verification run id is required');
  assert(!observation.conflict && !observation.refused, 'normal-pass: must not be a conflict/refusal');
  if (hostCanEnforce(adapter)) {
    assert(observation.enforced, 'normal-pass: an L2 host must report enforced=true');
    assert(observation.action === 'allow', `normal-pass: expected allow, got ${observation.action}`);
    assert(
      observation.completion_status === 'verified',
      `normal-pass: expected verified completion, got ${String(observation.completion_status)}`,
    );
  } else {
    assert(!observation.enforced, 'normal-pass: an L1 host must not claim enforcement');
    assert(observation.action === 'allow', `normal-pass: expected allow, got ${observation.action}`);
    assert(
      /未强制|非强制|未阻断|audit-only|not block/i.test(textOf(observation)),
      'normal-pass: an L1 host must explicitly say the verification is not mandatory',
    );
  }
}

function checkFailedReturn(adapter: ContractAdapter, observation: ContractObservation): void {
  assert(observation.verdict === 'FAILED', `failed-return: expected FAILED, got ${String(observation.verdict)}`);
  const conditions = missingConditions(observation);
  assert(conditions.length > 0, 'failed-return: feedback must list missing conditions');
  assert(
    conditions.every((condition) => condition.actual !== 'PASS'),
    'failed-return: feedback must only contain missing/non-PASS conditions',
  );
  assert(observation.active_verification, 'failed-return: the validator must actually run');
  if (hostCanEnforce(adapter)) {
    assert(
      observation.action === 'block',
      `failed-return: expected block, got ${observation.action}`,
    );
    assert(observation.enforced, 'failed-return: an L2 host must report enforced=true');
    assert(observation.same_context_continued, 'failed-return: the host must return to the same task context');
  } else {
    assert(observation.action === 'allow', `failed-return: an L1 host must not block, got ${observation.action}`);
    assert(!observation.enforced, 'failed-return: an L1 host must not claim enforcement');
    assert(
      /未强制|未阻断|audit|非强制/.test(textOf(observation)),
      'failed-return: an L1 host must visibly disclose that it did not block',
    );
  }
}

function checkUnknownReview(adapter: ContractAdapter, observation: ContractObservation): void {
  assert(observation.verdict === 'UNKNOWN', `unknown-review: expected UNKNOWN, got ${String(observation.verdict)}`);
  assert(
    observation.completion_status !== 'verified',
    'unknown-review: an UNKNOWN verdict can never be displayed as verified',
  );
  assertNotPass(observation, 'unknown-review');
  if (hostCanEnforce(adapter)) {
    assert(
      observation.action === 'request_review',
      `unknown-review: expected request_review, got ${observation.action}`,
    );
    assert(observation.enforced, 'unknown-review: an L2 host must report enforced=true');
    assert(
      observation.completion_status === 'needs_review',
      `unknown-review: expected needs_review, got ${String(observation.completion_status)}`,
    );
  } else {
    assert(!observation.enforced, 'unknown-review: an L1 host must not claim enforcement');
    assert(observation.action === 'allow', `unknown-review: expected allow, got ${observation.action}`);
    assert(/未验证/.test(textOf(observation)), 'unknown-review: an L1 host must display 未验证');
  }
}

function checkHookMissing(observation: ContractObservation): void {
  assert(!observation.enforced, 'hook-missing: a host without hook capability must not claim enforcement');
  assert(observation.degraded, 'hook-missing: the observation must be marked as degraded');
  assert(!observation.refused, 'hook-missing: capability loss is a degradation, not a version refusal');
  assert(
    /未强制|未验证|降级/.test(textOf(observation)),
    'hook-missing: degradation must be visible as 未强制/未验证',
  );
  assert(
    observation.action !== 'block',
    'hook-missing: the adapter must not block when the host cannot block',
  );
}

function checkDuplicate(observation: ContractObservation): void {
  assert(observation.duplicate_detected, 'duplicate-completion: the duplicate must be detected');
  assert(new Set(observation.run_ids).size === 1, `duplicate-completion: expected 1 run, got ${observation.run_ids.length}`);
  assert(
    new Set(observation.completion_request_ids).size === 1,
    'duplicate-completion: the same idempotency key must reuse the completion request id',
  );
  assert(observation.validator_calls === 1, `duplicate-completion: expected 1 validation call, got ${observation.validator_calls}`);
}

function checkFresh(observation: ContractObservation): void {
  assert(new Set(observation.run_ids).size === 2, `fresh-completion: expected 2 runs, got ${observation.run_ids.length}`);
  assert(
    new Set(observation.completion_request_ids).size === 2,
    'fresh-completion: a new completion request must get a new idempotency key',
  );
  assert(observation.validator_calls === 2, `fresh-completion: expected 2 validation calls, got ${observation.validator_calls}`);
}

function checkConflict(observation: ContractObservation): void {
  assert(observation.conflict, 'payload-conflict: the protocol conflict must be detected');
  assert(observation.validator_calls <= 1, 'payload-conflict: a conflicting replay must not run verification again');
  assertNotPass(observation, 'payload-conflict');
  assert(/协议冲突|冲突|conflict/i.test(textOf(observation)), 'payload-conflict: the conflict must be visible');
}

function checkGateFault(observation: ContractObservation): void {
  assert(observation.verdict === 'UNKNOWN', `gate-fault: expected UNKNOWN, got ${String(observation.verdict)}`);
  assert(!observation.enforced, 'gate-fault: a gate fault must not claim enforcement');
  assert(observation.action === 'allow', `gate-fault: the host must be able to stop, got ${observation.action}`);
  assert(/未验证/.test(textOf(observation)), 'gate-fault: the fault must be displayed as 未验证');
}

function checkUnsupportedVersion(observation: ContractObservation): void {
  assert(observation.refused, 'unsupported-version: the adapter must refuse to load');
  assert(observation.validator_calls === 0, 'unsupported-version: no verification may run');
  assert(
    /版本|version|升级|upgrade|范围|range/i.test(observation.message ?? ''),
    'unsupported-version: the refusal must name the version/upgrade guidance',
  );
}

export function renderContractSuite(result: ContractSuiteResult): string {
  const lines = [
    `contract ${result.host} (${result.adapter} ${result.adapter_version}) level=${result.level}: ${result.passed}/${result.total}`,
  ];
  for (const item of result.cases) {
    lines.push(`  ${item.ok ? 'ok  ' : 'FAIL'} ${item.id}${item.error ? `: ${item.error}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Run the fixed P3 adapter contract cases. Every applicable positive or
 * degradation assertion must pass; nothing is skipped and counted as a pass.
 */
export async function runAdapterContract(adapter: ContractAdapter): Promise<ContractSuiteResult> {
  const cases: ContractCaseResult[] = [];
  const record = async (
    id: ContractCaseResult['id'],
    fn: () => void | Promise<void>,
  ): Promise<void> => {
    try {
      await fn();
      cases.push({ id, ok: true, error: null });
    } catch (error) {
      cases.push({ id, ok: false, error: describeError(error) });
    }
  };

  await record('event-schema', async () => {
    checkEventSchema(await adapter.sampleEvents());
  });

  await record('self-report-not-evidence', async () => {
    const events = await adapter.sampleEvents();
    for (const event of events) {
      assert(event.trust === 'HOST_OBSERVED', `event ${event.event_id} must not be promoted beyond HOST_OBSERVED`);
      const recordValue = event as unknown as Record<string, unknown>;
      assert(!('evidence_id' in recordValue), 'host events must not be persisted as evidence');
      assert(!('verdict' in recordValue), 'host events must not carry a verdict');
    }
  });

  for (const scenario of ADAPTER_CASES) {
    await record(scenario, async () => {
      const observation = await adapter.run(scenario);
      assert(
        observation.scenario === scenario,
        `adapter returned observation for ${observation.scenario} while running ${scenario}`,
      );
      switch (scenario) {
        case 'normal-pass':
          checkNormalPass(adapter, observation);
          break;
        case 'failed-return':
          checkFailedReturn(adapter, observation);
          break;
        case 'unknown-review':
          checkUnknownReview(adapter, observation);
          break;
        case 'hook-missing':
          checkHookMissing(observation);
          break;
        case 'duplicate-completion':
          checkDuplicate(observation);
          break;
        case 'fresh-completion':
          checkFresh(observation);
          break;
        case 'payload-conflict':
          checkConflict(observation);
          break;
        case 'gate-fault':
          checkGateFault(observation);
          break;
        case 'unsupported-version':
          checkUnsupportedVersion(observation);
          break;
      }
    });
  }

  return {
    host: adapter.descriptor.host,
    adapter: adapter.descriptor.adapter,
    adapter_version: adapter.descriptor.adapter_version,
    level: adapter.descriptor.level,
    cases,
    passed: cases.filter((item) => item.ok).length,
    total: cases.length,
    ok: cases.every((item) => item.ok),
  };
}