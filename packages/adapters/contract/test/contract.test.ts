import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAssayEvent,
  eventIdFor,
  type AdapterDescriptor,
  type AssayEvent,
} from '@assay/core';
import {
  contractObservation,
  runAdapterContract,
  type ContractAdapter,
  type ContractObservation,
  type ContractScenarioId,
} from '../src/index.js';

function descriptor(level: 'L1' | 'L2'): AdapterDescriptor {
  const enforce = level === 'L2';
  return {
    adapter: `synthetic-${level.toLowerCase()}`,
    adapter_version: '1.0.0',
    host: `synthetic-${level.toLowerCase()}`,
    level,
    host_version_range: { min: '1.0.0', max_exclusive: '2.0.0' },
    verified_host_versions: ['1.0.0'],
    verified_at: '2026-12-13',
    capabilities: {
      hook_enabled: enforce,
      can_block_stop: enforce,
      can_resume_same_context: enforce,
      auto_event_collection: true,
    },
    degradation: 'l1-mcp',
  };
}

function sampleEvents(): AssayEvent[] {
  const base = {
    host: 'synthetic',
    host_version: '1.0.0',
    adapter_version: '1.0.0',
    occurred_at: '2026-12-13T00:00:00.000Z',
    session_id: 's1',
    task_id: 'task-1',
    goal_revision: 1,
  };
  const startedPayload = { prompt_digest: 'sha256:x', prompt_length: 3 };
  const completionPayload = { completion_request_id: 'crq-1', sequence: 1 };
  return [
    createAssayEvent({
      ...base,
      event_id: eventIdFor({ host: 'synthetic', session_id: 's1', kind: 'task.started' }),
      idempotency_key: 'idem-started',
      kind: 'task.started',
      payload: startedPayload,
    }),
    createAssayEvent({
      ...base,
      event_id: eventIdFor({ host: 'synthetic', session_id: 's1', kind: 'agent.completion_requested' }),
      idempotency_key: 'idem-completion',
      kind: 'agent.completion_requested',
      payload: completionPayload,
    }),
  ];
}

const failedFeedback = {
  summary: '验证未通过：1 个缺失条件。',
  missing_conditions: [
    { check_id: 'check-1', criterion_id: 'c1', expected: 'PASS', actual: 'FAIL', execution_status: 'COMPLETED' },
  ],
};

function goodObservation(scenario: ContractScenarioId, level: 'L1' | 'L2'): ContractObservation {
  const enforce = level === 'L2';
  switch (scenario) {
    case 'normal-pass':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'PASS',
        action: 'allow',
        enforced: enforce,
        active_verification: true,
        validator_calls: 1,
        run_ids: ['run-1'],
        completion_request_ids: ['crq-pass'],
        completion_status: 'verified',
        message: enforce ? '已验证（PASS）' : 'audit-only 验证通过，未强制（非阻断）',
      });
    case 'failed-return':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'FAILED',
        action: enforce ? 'block' : 'allow',
        enforced: enforce,
        active_verification: true,
        validator_calls: 1,
        run_ids: ['run-2'],
        completion_request_ids: ['crq-failed'],
        feedback: failedFeedback,
        same_context_continued: enforce,
        completion_status: enforce ? 'needs_review' : 'failed_unverified',
        message: enforce ? '验证失败，回到原任务上下文修复' : '未通过强制验证（audit 模式，未阻断）',
      });
    case 'unknown-review':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'UNKNOWN',
        action: enforce ? 'request_review' : 'allow',
        enforced: enforce,
        active_verification: true,
        validator_calls: 1,
        run_ids: ['run-3'],
        completion_request_ids: ['crq-unknown'],
        completion_status: enforce ? 'needs_review' : 'unknown_unverified',
        message: enforce ? '未验证，需人工确认' : '未验证（audit 模式，未阻断）',
      });
    case 'hook-missing':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'FAILED',
        action: 'allow',
        enforced: false,
        degraded: true,
        active_verification: true,
        validator_calls: 1,
        run_ids: ['run-hook'],
        completion_request_ids: ['crq-hook'],
        feedback: failedFeedback,
        message: '宿主无 Hook 能力，降级为 L1：未强制/未验证',
      });
    case 'duplicate-completion':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'FAILED',
        action: enforce ? 'block' : 'allow',
        enforced: enforce,
        active_verification: true,
        validator_calls: 1,
        run_ids: ['run-dup'],
        completion_request_ids: ['crq-dup'],
        duplicate_detected: true,
        same_context_continued: enforce,
        message: 'duplicate replayed without a second run',
      });
    case 'fresh-completion':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'FAILED',
        action: enforce ? 'block' : 'allow',
        enforced: enforce,
        active_verification: true,
        validator_calls: 2,
        run_ids: ['run-fresh-1', 'run-fresh-2'],
        completion_request_ids: ['crq-fresh-1', 'crq-fresh-2'],
        same_context_continued: enforce,
        message: 'new completion request ran again',
      });
    case 'payload-conflict':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'UNKNOWN',
        action: 'allow',
        conflict: true,
        validator_calls: 0,
        message: '协议冲突：同一事件键的负载摘要不一致，拒绝处理（未验证）',
      });
    case 'gate-fault':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        verdict: 'UNKNOWN',
        action: 'allow',
        enforced: false,
        message: '门禁故障，未强制/未验证：database is locked',
      });
    case 'unsupported-version':
      return contractObservation(scenario, {
        host: `synthetic-${level.toLowerCase()}`,
        action: 'refused',
        refused: true,
        message: '版本 3.0.0 超出声明范围，请升级适配器',
      });
  }
}

function goodAdapter(level: 'L1' | 'L2'): ContractAdapter {
  return {
    descriptor: descriptor(level),
    sampleEvents,
    async run(scenario) {
      return goodObservation(scenario, level);
    },
  };
}

test('the contract suite passes for conforming L1 and L2 adapters', async () => {
  const l2 = await runAdapterContract(goodAdapter('L2'));
  assert.equal(l2.ok, true, JSON.stringify(l2.cases.filter((item) => !item.ok)));
  assert.equal(l2.passed, l2.total);

  const l1 = await runAdapterContract(goodAdapter('L1'));
  assert.equal(l1.ok, true, JSON.stringify(l1.cases.filter((item) => !item.ok)));
});

test('the contract suite rejects an L1 adapter that claims enforcement', async () => {
  const adapter = goodAdapter('L1');
  const result = await runAdapterContract({
    ...adapter,
    async run(scenario) {
      const observation = await adapter.run(scenario);
      return scenario === 'normal-pass' ? { ...observation, enforced: true } : observation;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.cases.find((item) => item.id === 'normal-pass')?.ok, false);
});

test('the contract suite rejects a duplicate completion that produces a second run', async () => {
  const adapter = goodAdapter('L2');
  const result = await runAdapterContract({
    ...adapter,
    async run(scenario) {
      const observation = await adapter.run(scenario);
      return scenario === 'duplicate-completion'
        ? { ...observation, run_ids: ['run-dup', 'run-dup-2'], validator_calls: 2 }
        : observation;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.cases.find((item) => item.id === 'duplicate-completion')?.ok, false);
});

test('the contract suite rejects an adapter that skips verification or promotes self-reports', async () => {
  const adapter = goodAdapter('L2');
  const skipped = await runAdapterContract({
    ...adapter,
    async run(scenario) {
      const observation = await adapter.run(scenario);
      return scenario === 'normal-pass'
        ? { ...observation, active_verification: false, validator_calls: 0, run_ids: [] }
        : observation;
    },
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.cases.find((item) => item.id === 'normal-pass')?.ok, false);

  const promoted = await runAdapterContract({
    ...adapter,
    sampleEvents() {
      const [first] = sampleEvents();
      if (!first) throw new Error('missing sample');
      return [{ ...first, trust: 'LOCAL_OBSERVED' as never }];
    },
  });
  assert.equal(promoted.ok, false);
  assert.equal(promoted.cases.find((item) => item.id === 'event-schema')?.ok, false);
});

test('the contract suite rejects silent version acceptance and gate faults shown as PASS', async () => {
  const adapter = goodAdapter('L2');
  const version = await runAdapterContract({
    ...adapter,
    async run(scenario) {
      const observation = await adapter.run(scenario);
      return scenario === 'unsupported-version'
        ? { ...observation, refused: false, message: 'loaded anyway' }
        : observation;
    },
  });
  assert.equal(version.ok, false);
  assert.equal(version.cases.find((item) => item.id === 'unsupported-version')?.ok, false);

  const fault = await runAdapterContract({
    ...adapter,
    async run(scenario) {
      const observation = await adapter.run(scenario);
      return scenario === 'gate-fault'
        ? { ...observation, verdict: 'PASS', enforced: true }
        : observation;
    },
  });
  assert.equal(fault.ok, false);
  assert.equal(fault.cases.find((item) => item.id === 'gate-fault')?.ok, false);
});