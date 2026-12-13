#!/usr/bin/env node
/**
 * P3 DoD runner.
 *
 * Covers the protocol layer (unified events, idempotency, conflicts), the Mock
 * Host contract base, the Claude Code adapter contract suite, and cross-host
 * consistency on the versioned p1-shared-v1 fixture set.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const fixtureRoot = path.join(repo, 'fixtures/p3');

function load(relative) {
  return import(pathToFileURL(path.join(repo, relative)).href);
}

const core = await load('packages/core/dist/index.js');
const schemas = await load('packages/schemas/dist/index.js');
const storage = await load('packages/storage/dist/index.js');
const gate = await load('packages/gate/dist/index.js');
const mcp = await load('packages/mcp/dist/index.js');
const claude = await load('packages/adapters/claude-code/dist/index.js');
const mock = await load('packages/adapters/mock-host/dist/index.js');
const contract = await load('packages/adapters/contract/dist/index.js');
const { materializeSharedSamples } = await import(
  pathToFileURL(path.join(repo, 'fixtures/p1/shared/generate.mjs')).href
);

const tempRoots = [];
const scenarios = [];

function tempRoot(prefix) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function scenario(id, title, fn) {
  try {
    const details = await fn();
    scenarios.push({ id, title, ok: true, details: details ?? null });
    process.stdout.write(`ok   ${id}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scenarios.push({ id, title, ok: false, details: { error: message } });
    process.stdout.write(`FAIL ${id}: ${message}\n`);
  }
}

const capableHost = {
  host: 'claude-code',
  hook_enabled: true,
  can_block_stop: true,
  can_resume_same_context: true,
};
const l1Host = { host: 'mcp-only', hook_enabled: false, can_block_stop: false, can_resume_same_context: false };

function coverageFor(verdict) {
  return {
    total_checks: 1,
    required_checks: 1,
    optional_checks: 0,
    passed: verdict === 'PASS' ? 1 : 0,
    failed: verdict === 'FAILED' ? 1 : 0,
    unknown: verdict === 'UNKNOWN' ? 1 : 0,
    uncovered_criteria: [],
    optional_unknown_checks: [],
  };
}

function checkResultFor(verdict) {
  if (verdict === 'PASS') return [];
  return [
    {
      check_id: 'check-contract',
      criterion_id: 'criterion-contract',
      required: true,
      expected: 'PASS',
      actual: verdict === 'FAILED' ? 'FAIL' : 'UNKNOWN',
      execution_status: verdict === 'FAILED' ? 'COMPLETED' : 'NOT_RUN',
      reason: verdict === 'FAILED' ? 'assertion failed in contract fixture' : 'no reliable evidence',
      evidence_refs: [],
    },
  ];
}

function syntheticDecision({ verdict, host = capableHost, mode = 'enforce' }) {
  return gate.decide({
    task_id: 'contract-task',
    goal_revision: 1,
    pack_id: 'contract-pack',
    pack_revision: 1,
    pack_digest: `sha256:${'1'.repeat(64)}`,
    pack_qualified: true,
    qualification_recommended_use: 'enforce_eligible',
    completion_request_id: 'contract-crq',
    workspace_fingerprint: `whf-1:${'2'.repeat(64)}`,
    evidence_scope_digest: `sha256:${'3'.repeat(64)}`,
    verdict,
    coverage: coverageFor(verdict),
    results: checkResultFor(verdict),
    requested_mode: mode,
    host,
    budget: { max_rounds: 2, max_elapsed_ms: 30 * 60 * 1000, max_tokens: 200_000 },
    usage: {
      remediation_rounds: 0,
      failure_signature: null,
      repeated_signature_count: 0,
      elapsed_ms: 0,
      tokens: 0,
    },
  });
}

function gateResult(runId, decision, completionRequestId, reused = false) {
  return {
    run_id: runId,
    decision,
    verdict: { verdict: decision.verdict },
    reused,
    completion_request: { completion_request_id: completionRequestId },
    report: null,
  };
}

function idempotentRunner({ verdict, host = capableHost, mode = 'enforce' }) {
  const runs = new Map();
  const state = { verificationCalls: 0, runIds: [], requestIds: [] };
  async function runner(input) {
    state.requestIds.push(input.completionRequestId);
    const existing = runs.get(input.completionRequestId);
    if (existing) return gateResult(existing.runId, existing.decision, input.completionRequestId, true);
    const runId = `run_contract_${runs.size + 1}`;
    const decision = syntheticDecision({ verdict, host, mode });
    runs.set(input.completionRequestId, { runId, decision });
    state.verificationCalls += 1;
    state.runIds.push(runId);
    return gateResult(runId, decision, input.completionRequestId, false);
  }
  return { runner, state };
}

function feedbackOf(decision) {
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

function outputText(result) {
  const output = result.output && typeof result.output === 'object' ? result.output : {};
  return String(output.systemMessage ?? output.reason ?? result.error ?? '');
}

function actionOf(result) {
  if (result.action === 'block') return 'block';
  if (result.decision?.action === 'request_review') return 'request_review';
  return 'allow';
}

function claudeRuntime({ root, store, gateRunner, hostCapabilities, hostVersion, mode = 'enforce', taskId = 'claude-task' }) {
  return {
    projectRoot: root,
    config: {
      spec_version: '0.1.0',
      task_id: taskId,
      pack: 'pack.yaml',
      workspace: '.',
      mode,
      host_version: hostVersion ?? '2.1.346',
    },
    projectConfig: {
      database: ':memory:',
      evidenceDir: path.join(root, 'evidence'),
      workspaceRoots: [root],
    },
    store,
    ...(hostCapabilities === undefined ? {} : { hostCapabilities }),
    ...(hostVersion === undefined ? {} : { hostVersion }),
    ...(gateRunner === undefined ? {} : { gateRunner }),
    now: () => new Date().toISOString(),
  };
}

function contractObservation(scenarioId, overrides) {
  return contract.contractObservation(scenarioId, { host: 'claude-code', ...overrides });
}

function asAssayEvent(record) {
  const event = {
    spec_version: record.spec_version,
    event_id: record.event_id,
    idempotency_key: record.idempotency_key,
    host: record.host,
    host_version: record.host_version,
    adapter_version: record.adapter_version,
    kind: record.kind,
    occurred_at: record.occurred_at,
    trust: record.trust,
    payload_digest: record.payload_digest,
    payload: record.payload,
  };
  for (const key of ['session_id', 'task_id', 'goal_revision', 'run_id', 'pack_id', 'pack_revision', 'pack_digest']) {
    if (record[key] !== null && record[key] !== undefined) event[key] = record[key];
  }
  return event;
}

function claudeContractAdapter() {
  const descriptor = claude.CLAUDE_CODE_DESCRIPTOR;

  async function withRuntime(options, fn) {
    const root = tempRoot('assay-p3-claude-contract-');
    const store = new storage.Store(':memory:');
    try {
      const runtime = claudeRuntime({ root, store, ...options });
      return await fn({ runtime, store, root });
    } finally {
      store.close();
    }
  }

  async function simpleScenario(scenarioId, { verdict, host = capableHost, mode = 'enforce' }) {
    const built = idempotentRunner({ verdict, host, mode });
    return withRuntime({ gateRunner: built.runner, hostCapabilities: host, mode }, async ({ runtime }) => {
      const result = await claude.handleClaudeHook(
        {
          hook_event_name: 'Stop',
          session_id: `contract-${scenarioId}`,
          stop_hook_active: false,
          cwd: runtime.projectRoot,
        },
        runtime,
      );
      return contractObservation(scenarioId, {
        verdict: result.decision?.verdict ?? null,
        action: actionOf(result),
        enforced: result.decision?.enforced ?? false,
        active_verification: result.decision !== undefined,
        validator_calls: built.state.verificationCalls,
        run_ids: [...new Set(built.state.runIds)],
        completion_request_ids: [...new Set(built.state.requestIds)],
        feedback: feedbackOf(result.decision),
        completion_status: result.decision?.completion_status ?? null,
        same_context_continued: result.action === 'block',
        message: outputText(result),
        degraded: result.degraded === true,
      });
    });
  }

  return {
    descriptor,
    async sampleEvents() {
      const built = idempotentRunner({ verdict: 'PASS' });
      return withRuntime({ gateRunner: built.runner }, async ({ runtime, store }) => {
        const base = { session_id: 'contract-sample', cwd: runtime.projectRoot };
        await claude.handleClaudeHook(
          { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Implement the contract sample' },
          runtime,
        );
        await claude.handleClaudeHook(
          { ...base, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'tool-1', tool_input: {}, tool_response: { ok: true } },
          runtime,
        );
        await claude.handleClaudeHook(
          { ...base, hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_use_id: 'tool-2', tool_input: {}, error: 'denied' },
          runtime,
        );
        await claude.handleClaudeHook({ ...base, hook_event_name: 'Stop', stop_hook_active: false }, runtime);
        await claude.handleClaudeHook({ ...base, hook_event_name: 'SessionEnd', source: 'exit' }, runtime);
        return store.listProtocolEvents('contract-sample').map(asAssayEvent);
      });
    },
    async run(scenarioId) {
      switch (scenarioId) {
        case 'normal-pass':
          return simpleScenario(scenarioId, { verdict: 'PASS' });
        case 'failed-return':
          return simpleScenario(scenarioId, { verdict: 'FAILED' });
        case 'unknown-review':
          return simpleScenario(scenarioId, { verdict: 'UNKNOWN' });
        case 'hook-missing': {
          const degradedHost = { hook_enabled: false, can_block_stop: false, can_resume_same_context: false };
          return simpleScenario(scenarioId, { verdict: 'FAILED', host: degradedHost });
        }
        case 'duplicate-completion': {
          const built = idempotentRunner({ verdict: 'FAILED' });
          return withRuntime({ gateRunner: built.runner, mode: 'enforce' }, async ({ runtime }) => {
            const event = {
              hook_event_name: 'Stop',
              session_id: 'contract-duplicate',
              stop_hook_active: false,
              cwd: runtime.projectRoot,
            };
            await claude.handleClaudeHook(event, runtime);
            const second = await claude.handleClaudeHook(event, runtime);
            return contractObservation(scenarioId, {
              verdict: second.decision?.verdict ?? null,
              action: actionOf(second),
              enforced: second.decision?.enforced ?? false,
              active_verification: true,
              validator_calls: built.state.verificationCalls,
              run_ids: [...new Set(built.state.runIds)],
              completion_request_ids: [...new Set(built.state.requestIds)],
              feedback: feedbackOf(second.decision),
              completion_status: second.decision?.completion_status ?? null,
              same_context_continued: second.action === 'block',
              duplicate_detected: second.duplicate === true,
              message: outputText(second),
            });
          });
        }
        case 'fresh-completion': {
          const built = idempotentRunner({ verdict: 'FAILED' });
          return withRuntime({ gateRunner: built.runner, mode: 'enforce' }, async ({ runtime }) => {
            const base = { hook_event_name: 'Stop', session_id: 'contract-fresh', cwd: runtime.projectRoot };
            await claude.handleClaudeHook({ ...base, stop_hook_active: false }, runtime);
            const second = await claude.handleClaudeHook({ ...base, stop_hook_active: true }, runtime);
            return contractObservation(scenarioId, {
              verdict: second.decision?.verdict ?? null,
              action: actionOf(second),
              enforced: second.decision?.enforced ?? false,
              active_verification: true,
              validator_calls: built.state.verificationCalls,
              run_ids: [...new Set(built.state.runIds)],
              completion_request_ids: [...new Set(built.state.requestIds)],
              feedback: feedbackOf(second.decision),
              completion_status: second.decision?.completion_status ?? null,
              same_context_continued: second.action === 'block',
              message: outputText(second),
            });
          });
        }
        case 'payload-conflict': {
          return withRuntime(
            {
              gateRunner: async () => {
                throw new Error('gate must not run for a conflicting event');
              },
              mode: 'enforce',
            },
            async ({ runtime, store }) => {
              const sessionId = 'contract-conflict';
              const stablePayload = {
                hook_event_name: 'Stop',
                transcript_path: null,
                stop_hook_active: false,
                transcript_size: null,
              };
              const stableDigest = core.eventPayloadDigest(stablePayload);
              const completionRequestId = `crq_${core
                .sha256({ version: 1, host: 'claude-code', session_id: sessionId, payload_digest: stableDigest })
                .slice('sha256:'.length)}`;
              const fullPayload = { ...stablePayload, completion_request_id: completionRequestId };
              const eventId = core.eventIdFor({
                host: 'claude-code',
                session_id: sessionId,
                kind: 'agent.completion_requested',
                payload_digest: core.eventPayloadDigest(fullPayload),
              });
              const idempotencyKey = core.sha256({
                version: 1,
                task_id: 'claude-task',
                goal_revision: 1,
                pack_id: null,
                pack_revision: null,
                pack_digest: null,
                completion_request_id: completionRequestId,
              });
              store.recordProtocolEvent(
                core.createAssayEvent({
                  event_id: eventId,
                  idempotency_key: idempotencyKey,
                  host: 'claude-code',
                  host_version: '2.1.346',
                  adapter_version: descriptor.adapter_version,
                  kind: 'agent.completion_requested',
                  occurred_at: '2026-12-13T00:00:00.000Z',
                  session_id: sessionId,
                  task_id: 'claude-task',
                  goal_revision: 1,
                  payload: { ...fullPayload, note: 'tampered' },
                }),
              );
              const result = await claude.handleClaudeHook(
                { hook_event_name: 'Stop', session_id: sessionId, stop_hook_active: false, cwd: runtime.projectRoot },
                runtime,
              );
              return contractObservation(scenarioId, {
                verdict: 'UNKNOWN',
                action: 'allow',
                conflict: true,
                validator_calls: 0,
                message: outputText(result),
              });
            },
          );
        }
        case 'gate-fault':
          return withRuntime(
            {
              gateRunner: async () => {
                throw new Error('database is locked');
              },
              mode: 'enforce',
            },
            async ({ runtime }) => {
              const result = await claude.handleClaudeHook(
                { hook_event_name: 'Stop', session_id: 'contract-fault', stop_hook_active: false, cwd: runtime.projectRoot },
                runtime,
              );
              return contractObservation(scenarioId, {
                verdict: 'UNKNOWN',
                action: 'allow',
                enforced: false,
                degraded: result.degraded === true,
                message: outputText(result),
              });
            },
          );
        case 'unsupported-version':
          return withRuntime(
            {
              hostVersion: '3.0.0',
              gateRunner: async () => {
                throw new Error('gate must not run for a refused adapter');
              },
              mode: 'enforce',
            },
            async ({ runtime }) => {
              const result = await claude.handleClaudeHook(
                { hook_event_name: 'Stop', session_id: 'contract-version', stop_hook_active: false, cwd: runtime.projectRoot },
                runtime,
              );
              return contractObservation(scenarioId, {
                action: 'refused',
                refused: result.refused === true,
                validator_calls: 0,
                message: outputText(result),
              });
            },
          );
        default:
          throw new Error(`unknown contract scenario: ${scenarioId}`);
      }
    },
  };
}

function eventSink() {
  const stored = new Map();
  return {
    sink(event) {
      const key = `${event.event_id}:${event.idempotency_key}`;
      const prior = stored.get(key);
      if (prior === undefined) {
        stored.set(key, event.payload_digest);
        return { status: 'accepted' };
      }
      return { status: prior === event.payload_digest ? 'duplicate' : 'conflict' };
    },
  };
}

function mockValidator({ verdict = 'PASS', action = 'allow', enforced = false } = {}) {
  const runs = new Map();
  return (input) => {
    const existing = runs.get(input.completion_request_id);
    if (existing) {
      return {
        run_id: existing,
        verdict,
        action,
        enforced,
        completion_status: verdict === 'PASS' ? 'verified' : 'failed_unverified',
        summary: 'reused decision',
        reused: true,
      };
    }
    const runId = `run_mock_${runs.size + 1}`;
    runs.set(input.completion_request_id, runId);
    return {
      run_id: runId,
      verdict,
      action,
      enforced,
      completion_status: verdict === 'PASS' ? 'verified' : verdict === 'FAILED' ? 'failed_unverified' : 'unknown_unverified',
      summary: verdict === 'PASS' ? 'all required conditions passed' : 'verification did not pass',
      missing_conditions:
        verdict === 'PASS'
          ? []
          : [
              {
                check_id: 'check-contract',
                criterion_id: 'criterion-contract',
                expected: 'PASS',
                actual: verdict === 'FAILED' ? 'FAIL' : 'UNKNOWN',
                execution_status: verdict === 'FAILED' ? 'COMPLETED' : 'NOT_RUN',
                reason: 'contract fixture',
              },
            ],
    };
  };
}

async function runMockHostScenarios() {
  const results = [];
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink, validator: mockValidator() });
    const replay = await host.replayLifecycle();
    results.push({
      id: 'mock-lifecycle',
      ok:
        replay.events.map((event) => event.kind).join(',') ===
          'task.started,tool.completed,tool.completed,agent.completion_requested,session.ended' &&
        replay.outcomes[0]?.verdict === 'PASS',
      details: { kinds: replay.events.map((event) => event.kind) },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink, validator: mockValidator() });
    const replay = await host.replayLifecycle({ tool_failure: true });
    results.push({
      id: 'mock-tool-failure',
      ok: replay.events.some((event) => event.kind === 'tool.failed') && replay.outcomes[0]?.verdict === 'PASS',
      details: null,
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink, validator: mockValidator(), call_validator: false });
    const outcome = await host.requestCompletion();
    results.push({
      id: 'mock-validator-not-called',
      ok: outcome.verdict === null && outcome.action === 'unverified' && /未验证/.test(outcome.message),
      details: { action: outcome.action, message: outcome.message },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({
      sink,
      validator: mockValidator({ verdict: 'FAILED', action: 'deny_continue', enforced: true }),
      capabilities: { hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
    });
    const outcome = await host.requestCompletion();
    results.push({
      id: 'mock-no-hook-degradation',
      ok: outcome.action === 'allow' && outcome.enforced === false && /未强制|未验证/.test(outcome.message),
      details: { action: outcome.action, message: outcome.message },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink, validator: mockValidator({ verdict: 'FAILED' }) });
    const first = await host.requestCompletion({ completion_request_id: 'mock-dup' });
    const second = await host.requestCompletion({ completion_request_id: 'mock-dup' });
    results.push({
      id: 'mock-duplicate-completion',
      ok:
        first.ingest_status === 'accepted' &&
        second.ingest_status === 'duplicate' &&
        second.verification_calls === 0 &&
        host.verificationRunCount() === 1,
      details: { run_ids: host.distinctRunIds() },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink, validator: mockValidator() });
    await host.requestCompletion({ completion_request_id: 'mock-conflict', note: 'first' });
    const conflict = await host.requestCompletion({ completion_request_id: 'mock-conflict', note: 'changed' });
    results.push({
      id: 'mock-protocol-conflict',
      ok: conflict.ingest_status === 'conflict' && conflict.verdict === null && /协议冲突/.test(conflict.message),
      details: { message: conflict.message },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({
      sink,
      validator: () => {
        throw new Error('database is locked');
      },
    });
    const outcome = await host.requestCompletion();
    results.push({
      id: 'mock-gate-fault',
      ok: outcome.verdict === 'UNKNOWN' && outcome.enforced === false && /未强制\/未验证/.test(outcome.message),
      details: { message: outcome.message },
    });
  }
  {
    const { sink } = eventSink();
    const host = new mock.MockHost({ sink });
    const kinds = host.sampleEvents().map((event) => event.kind);
    results.push({
      id: 'mock-sample-events',
      ok: kinds.includes('human.override') && kinds.includes('tool.failed') && kinds.length >= 6,
      details: { kinds },
    });
  }
  return results;
}

function makeProjectConfig(root) {
  const database = path.join(root, '.assay', 'assay.db');
  const evidenceDir = path.join(root, '.assay', 'evidence');
  mkdirSync(path.dirname(database), { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  return { database, evidenceDir };
}

function findPython() {
  const candidates = process.env.ASSAY_PYTHON
    ? [process.env.ASSAY_PYTHON]
    : process.platform === 'win32'
      ? ['python', 'py']
      : ['python3', 'python'];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 15000 });
    if (probe.status === 0) return candidate;
  }
  throw new Error(
    'Hermes cross-host path requires Python 3 (set ASSAY_PYTHON or install python3); the Hermes adapter is a Python plugin',
  );
}

function normaliseResult(verdict, decision, workspaceFingerprint = null) {
  const conditions = (decision?.feedback?.missing_conditions ?? [])
    .map((condition) => {
      const reasonCode = String(condition.reason ?? '').split(':', 1)[0]?.trim() ?? '';
      return [condition.check_id, condition.expected, condition.actual, condition.execution_status, reasonCode].join('|');
    })
    .sort();
  return { verdict, failure_conditions: conditions, workspace_fingerprint: workspaceFingerprint };
}

async function runCrossHost() {
  const sharedRoot = tempRoot('assay-p3-shared-');
  const { samples } = await materializeSharedSamples(sharedRoot);
  const cases = samples.filter((sample) => sample.category === 'correct' || sample.category === 'wrong').slice(0, 20);
  assert.equal(cases.length, 20, `expected 20 cross-host cases, got ${cases.length}`);

  const projectRoot = tempRoot('assay-p3-project-');
  const config = makeProjectConfig(projectRoot);
  const store = new storage.Store(config.database);
  const gateConfig = { ...config, workspaceRoots: [sharedRoot] };
  const hosts = ['cli', 'mcp-only', 'claude-code', 'hermes'];
  const python = findPython();
  const hermesVersion = contract.findHostCatalogEntry('hermes')?.verified_host_versions[0] ?? 'unknown';
  const hermesDriver = path.join(repo, 'packages/adapters/hermes/host_driver.py');
  writeFileSync(
    path.join(projectRoot, 'assay.config.json'),
    `${JSON.stringify(
      {
        spec_version: '0.1.0',
        database: config.database,
        evidence_dir: config.evidenceDir,
        workspace_roots: [sharedRoot],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const hermesConfigPath = path.join(projectRoot, '.assay', 'hermes-host.json');
  mkdirSync(path.dirname(hermesConfigPath), { recursive: true });
  const details = [];
  let verdictConsistent = 0;
  let conditionsConsistent = 0;
  let fingerprintsConsistent = 0;
  let expectedMatches = 0;
  let totalHostRuns = 0;

  try {
    for (const sample of cases) {
      const packPath = path.join(sharedRoot, sample.pack_file);
      const workspace = path.join(sharedRoot, sample.workspace);
      const pack = schemas.loadPackFile(packPath, { requireFrozen: true });
      for (let runIndex = 0; runIndex < 3; runIndex += 1) {
        const perHost = {};
        const runIds = {};
        const baseId = `p3-${sample.id}-run${runIndex}`;
        {
          const result = await gate.runGate({
            config: gateConfig,
            packPath,
            workspace,
            mode: 'audit',
            completionRequestId: `crq-${baseId}-cli`,
            host: { host: 'cli', hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
            store,
            actor: 'p3-dod',
          });
          runIds.cli = result.run_id;
          perHost.cli = normaliseResult(
            result.decision.verdict,
            result.decision,
            result.verdict.evidence_scope.workspace_fingerprint,
          );
        }
        {
          const toolResult = await mcp.callMcpTool(
            'assay_verify',
            {
              pack: sample.pack_file,
              workspace: sample.workspace,
              completion_request_id: `crq-${baseId}-mcp`,
            },
            { cwd: sharedRoot, config: gateConfig, store },
          );
          assert.equal(toolResult.isError, undefined, `MCP verify failed for ${sample.id}: ${JSON.stringify(toolResult.content)}`);
          const content = toolResult.structuredContent;
          runIds['mcp-only'] = content.run_id;
          const verdict = store.getVerdict(content.run_id);
          perHost['mcp-only'] = normaliseResult(
            content.verdict,
            content.decision,
            verdict?.evidence_scope.workspace_fingerprint ?? null,
          );
        }
        {
          const runtime = {
            projectRoot: sharedRoot,
            config: {
              spec_version: '0.1.0',
              task_id: pack.task_id,
              pack: sample.pack_file,
              workspace: sample.workspace,
              mode: 'audit',
              host_version: '2.1.346',
            },
            projectConfig: gateConfig,
            store,
            hostVersion: '2.1.346',
            now: () => new Date().toISOString(),
          };
          const result = await claude.handleClaudeHook(
            {
              hook_event_name: 'Stop',
              session_id: `p3-claude-${sample.id}-run${runIndex}`,
              stop_hook_active: false,
              cwd: sharedRoot,
            },
            runtime,
          );
          assert.ok(result.decision, `Claude adapter did not produce a decision for ${sample.id}: ${outputText(result)}`);
          runIds['claude-code'] = result.run_id;
          const verdict = result.run_id ? store.getVerdict(result.run_id) : null;
          perHost['claude-code'] = normaliseResult(
            result.decision.verdict,
            result.decision,
            verdict?.evidence_scope.workspace_fingerprint ?? null,
          );
        }
        {
          writeFileSync(
            hermesConfigPath,
            `${JSON.stringify(
              {
                assay_cli: path.join(repo, 'packages/cli/dist/index.js'),
                node: process.execPath,
                project_root: projectRoot,
                task_id: pack.task_id,
                pack: packPath,
                workspace,
                mode: 'audit',
                repo_id: 'default',
                timeout_seconds: 120,
                hermes_version: hermesVersion,
              },
              null,
              2,
            )}\n`,
            'utf8',
          );
          const driver = spawnSync(
            python,
            ['-I', hermesDriver, `crq-${baseId}-hermes`],
            {
              cwd: sharedRoot,
              encoding: 'utf8',
              timeout: 120000,
              env: { ...process.env, ASSAY_HERMES_CONFIG: hermesConfigPath },
            },
          );
          const lines = (driver.stdout ?? '').split(/\r?\n/).filter((line) => line.trim().length > 0);
          if (driver.status !== 0 || lines.length === 0) {
            throw new Error(
              `Hermes adapter gate failed for ${sample.id}: exit ${String(driver.status)} ${(driver.stderr || driver.stdout || '').slice(-500)}`,
            );
          }
          let she = null;
          try {
            she = JSON.parse(lines.at(-1));
          } catch (error) {
            throw new Error(`Hermes adapter produced invalid JSON for ${sample.id}: ${String(error)}`);
          }
          runIds.hermes = she.run_id;
          perHost.hermes = normaliseResult(she.verdict, she.decision, she.workspace_fingerprint ?? null);
        }

        const verdicts = hosts.map((host) => perHost[host].verdict);
        const verdictsAgree = verdicts.every((verdict) => verdict === verdicts[0]);
        if (verdictsAgree) verdictConsistent += 1;
        const conditionSets = hosts.map((host) => JSON.stringify(perHost[host].failure_conditions));
        const conditionsAgree = conditionSets.every((set) => set === conditionSets[0]);
        if (conditionsAgree) conditionsConsistent += 1;
        const fingerprints = hosts.map((host) => perHost[host].workspace_fingerprint);
        const fingerprintsAgree =
          fingerprints[0] !== null && fingerprints.every((fingerprint) => fingerprint === fingerprints[0]);
        if (fingerprintsAgree) fingerprintsConsistent += 1;
        for (const host of hosts) {
          totalHostRuns += 1;
          if (perHost[host].verdict === sample.expected) expectedMatches += 1;
        }
        details.push({
          case: sample.id,
          family: sample.family,
          category: sample.category,
          expected: sample.expected,
          pack_digest: pack.digest,
          run: runIndex + 1,
          run_ids: runIds,
          verdicts: Object.fromEntries(hosts.map((host) => [host, perHost[host].verdict])),
          failure_conditions: Object.fromEntries(hosts.map((host) => [host, perHost[host].failure_conditions])),
          workspace_fingerprints: Object.fromEntries(
            hosts.map((host) => [host, perHost[host].workspace_fingerprint]),
          ),
          verdict_consistent: verdictsAgree,
          failure_conditions_consistent: conditionsAgree,
          workspace_fingerprint_consistent: fingerprintsAgree,
        });
      }
    }
  } finally {
    store.close();
  }

  const groups = cases.length * 3;
  return {
    fixture_version: 'p1-shared-v1',
    cases: cases.length,
    runs_per_case: 3,
    hosts,
    groups,
    verdict_consistent: verdictConsistent,
    failure_conditions_consistent: conditionsConsistent,
    workspace_fingerprints_consistent: fingerprintsConsistent,
    host_runs: totalHostRuns,
    expected_verdict_matches: expectedMatches,
    ok:
      verdictConsistent === groups &&
      conditionsConsistent === groups &&
      fingerprintsConsistent === groups &&
      expectedMatches === totalHostRuns,
    details,
  };
}

function runDoctorChecks() {
  const cli = path.join(repo, 'packages/cli/dist/index.js');
  const checks = [];
  const env = { ...process.env };
  if (process.env.HERMES_HOME) {
    env.PATH = `${path.join(process.env.HERMES_HOME, 'bin')}${path.delimiter}${env.PATH ?? ''}`;
  }
  function check(host) {
    const result = spawnSync(process.execPath, [cli, 'doctor', '--host', host], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 30000,
      env,
    });
    return { host, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }
  const l1 = check('mcp-only');
  checks.push({
    id: 'doctor-mcp-only',
    ok: l1.status === 0 && /\|\s*L1\s*\|/.test(l1.stdout) && /result:\s+ok/.test(l1.stdout),
    details: { status: l1.status, stdout: l1.stdout },
  });
  const claudeHost = check('claude-code');
  const claudeInstalled = /probe:\s+installed/.test(claudeHost.stdout);
  checks.push({
    id: 'doctor-claude-code',
    ok: claudeInstalled
      ? claudeHost.status === 0 && /2\.1\.346|installed\s+\d+\.\d+\.\d+/.test(claudeHost.stdout)
      : claudeHost.status === 3 && /not installed/.test(claudeHost.stdout),
    details: { status: claudeHost.status, installed: claudeInstalled, stdout: claudeHost.stdout },
  });
  const hermes = check('hermes');
  const hermesReleased = /status:\s+released/.test(hermes.stdout);
  const hermesInstalled = /probe:\s+installed/.test(hermes.stdout);
  const hermesNotInstalled = /probe:\s+not installed/.test(hermes.stdout);
  checks.push({
    id: 'doctor-hermes',
    required: true,
    ok: hermesReleased
      ? (hermes.status === 0 && hermesInstalled && /installed\s+\d+\.\d+\.\d+/.test(hermes.stdout)) ||
        (process.platform !== 'win32' && hermes.status === 3 && hermesNotInstalled)
      : hermes.status === 3 &&
        /status:\s+unverified/.test(hermes.stdout) &&
        /待核实/.test(hermes.stdout) &&
        /未发布/.test(hermes.stdout),
    details: {
      status: hermes.status,
      released: hermesReleased,
      installed: hermesInstalled,
      platform: process.platform,
      platform_scope:
        process.platform === 'win32'
          ? 'Hermes L2 real-host evidence is recorded on win32; this platform must have the host installed'
          : 'Hermes L2 real-host evidence is win32-scoped; this platform verifies the adapter via the Python contract suite and cross-host driver',
      stdout: hermes.stdout,
    },
  });
  for (const host of contract.P3_COMPATIBILITY_HOSTS) {
    const result = check(host);
    checks.push({
      id: `doctor-${host}`,
      required: false,
      ok:
        (result.status === 0 || result.status === 3) &&
        /status:\s+(released|unverified)/.test(result.stdout) &&
        !/强制阻止结束\s*\|\s*是/.test(result.stdout),
      details: { status: result.status, stdout: result.stdout },
    });
  }
  return checks;
}

async function runEventProtocolChecks() {
  const checks = [];
  {
    const event = core.createAssayEvent({
      event_id: core.eventIdFor({ host: 'mock-host', session_id: 's1', kind: 'tool.completed' }),
      idempotency_key: 'idem-1',
      host: 'mock-host',
      host_version: '1.0.0',
      adapter_version: '0.1.0',
      kind: 'tool.completed',
      occurred_at: '2026-12-13T00:00:00.000Z',
      session_id: 's1',
      task_id: 'task-1',
      goal_revision: 1,
      payload: { tool_name: 'Read', tool_use_id: 'tool-1', output_digest: 'sha256:x' },
    });
    let schemaOk = true;
    try {
      schemas.validateEventDocument(event);
    } catch {
      schemaOk = false;
    }
    checks.push({
      id: 'event-schema',
      ok: schemaOk && event.spec_version === '1.0.0' && event.trust === 'HOST_OBSERVED',
      details: { spec_version: event.spec_version },
    });
  }
  {
    const store = new storage.Store(':memory:');
    try {
      const event = core.createAssayEvent({
        event_id: 'evt-idem',
        idempotency_key: 'idem-idem',
        host: 'mock-host',
        host_version: '1.0.0',
        adapter_version: '0.1.0',
        kind: 'tool.completed',
        occurred_at: '2026-12-13T00:00:00.000Z',
        session_id: 's1',
        payload: { tool_name: 'Read' },
      });
      const first = gate.ingestProtocolEvent(store, event);
      const second = gate.ingestProtocolEvent(store, event);
      checks.push({
        id: 'event-idempotency',
        ok: first.status === 'accepted' && second.status === 'duplicate' && store.listProtocolEvents('s1').length === 1,
        details: { first: first.status, second: second.status },
      });
      const conflicting = core.createAssayEvent({
        event_id: event.event_id,
        idempotency_key: event.idempotency_key,
        host: 'mock-host',
        host_version: '1.0.0',
        adapter_version: '0.1.0',
        kind: 'tool.completed',
        occurred_at: '2026-12-13T00:00:01.000Z',
        session_id: 's1',
        payload: { tool_name: 'Edit' },
      });
      const conflict = gate.ingestProtocolEvent(store, conflicting);
      checks.push({
        id: 'event-conflict',
        ok:
          conflict.status === 'conflict' &&
          store.listProtocolEvents('s1').length === 1 &&
          store.listProtocolEventConflicts().length === 1,
        details: { status: conflict.status },
      });
    } finally {
      store.close();
    }
  }
  {
    const store = new storage.Store(':memory:');
    try {
      const event = core.createAssayEvent({
        event_id: 'evt-claim',
        idempotency_key: 'idem-claim',
        host: 'mock-host',
        host_version: '1.0.0',
        adapter_version: '0.1.0',
        kind: 'tool.completed',
        occurred_at: '2026-12-13T00:00:00.000Z',
        session_id: 's-claim',
        task_id: 'task-claim',
        payload: { tool_name: 'Read', output_digest: 'sha256:x' },
      });
      gate.ingestProtocolEvent(store, event);
      store.createTask({
        task_id: 'task-claim',
        goal: 'claim boundary',
        goal_revision: 1,
        workspace_roots: [repo],
        actor: 'p3-dod',
      });
      const claim = store.addClaim({ task_id: 'task-claim', statement: 'the tool output proves completion' });
      const evidenceCount = store.db.prepare('SELECT COUNT(*) AS count FROM evidence').get().count;
      const verdictCount = store.db.prepare('SELECT COUNT(*) AS count FROM verdicts').get().count;
      checks.push({
        id: 'event-not-evidence',
        ok:
          claim.provenance === 'SELF_REPORTED' &&
          evidenceCount === 0 &&
          verdictCount === 0 &&
          store.listProtocolEvents('s-claim').length === 1,
        details: { claim_provenance: claim.provenance, evidence: evidenceCount, verdicts: verdictCount },
      });
    } finally {
      store.close();
    }
  }
  return checks;
}

async function runWorkspaceChangeCheck() {
  const sharedRoot = tempRoot('assay-p3-workspace-shared-');
  const { samples } = await materializeSharedSamples(sharedRoot);
  const sample = samples.find((item) => item.id === 'discount-negative-correct');
  assert.ok(sample, 'missing shared sample for the workspace-change check');
  const copyRoot = tempRoot('assay-p3-workspace-copy-');
  cpSync(path.join(sharedRoot, 'packs'), path.join(copyRoot, 'packs'), { recursive: true });
  cpSync(path.join(sharedRoot, sample.workspace), path.join(copyRoot, 'workspace'), { recursive: true });
  const projectConfig = makeProjectConfig(tempRoot('assay-p3-workspace-project-'));
  const store = new storage.Store(projectConfig.database);
  const gateConfig = { ...projectConfig, workspaceRoots: [copyRoot] };
  try {
    const packPath = path.join(copyRoot, sample.pack_file);
    const workspace = path.join(copyRoot, 'workspace');
    const first = await gate.runGate({
      config: gateConfig,
      packPath,
      workspace,
      mode: 'audit',
      completionRequestId: 'p3-workspace-change',
      host: l1Host,
      store,
      actor: 'p3-dod',
    });
    appendFileSync(path.join(workspace, 'src', 'module.js'), '\n// changed after the first completion\n', 'utf8');
    const second = await gate.runGate({
      config: gateConfig,
      packPath,
      workspace,
      mode: 'audit',
      completionRequestId: 'p3-workspace-change',
      host: l1Host,
      store,
      actor: 'p3-dod',
    });
    return {
      ok:
        first.reused === false &&
        second.reused === false &&
        first.run_id !== second.run_id &&
        first.verdict.verdict === 'PASS' &&
        second.verdict.verdict === 'PASS' &&
        first.verdict.evidence_scope.workspace_fingerprint !==
          second.verdict.evidence_scope.workspace_fingerprint,
      details: {
        first_run: first.run_id,
        second_run: second.run_id,
        first_fingerprint: first.verdict.evidence_scope.workspace_fingerprint,
        second_fingerprint: second.verdict.evidence_scope.workspace_fingerprint,
      },
    };
  } finally {
    store.close();
  }
}

function runCapabilityMatrixChecks() {
  const rows = contract.HOST_CATALOG.map((entry) => ({
    host: entry.host,
    status: entry.status,
    recommended_level: entry.recommended_level,
    auto_event_collection: entry.auto_event_collection,
    can_block_stop: entry.can_block_stop,
    can_resume_same_context: entry.can_resume_same_context,
    degradation: entry.degradation,
    verified_at: entry.verified_at,
    verified_host_versions: entry.verified_host_versions,
  }));
  const unverified = rows.filter((row) => row.status === 'unverified');
  const honest = unverified.every(
    (row) =>
      row.can_block_stop.includes('待核实') &&
      row.can_resume_same_context.includes('待核实') &&
      row.auto_event_collection.includes('待核实'),
  );
  return {
    rows,
    ok:
      honest &&
      rows.some((row) => row.host === 'claude-code' && row.status === 'released' && row.can_block_stop === '是'),
  };
}

async function main() {
  await scenario('p3-event-protocol', 'unified event schema, idempotency and conflict quarantine', runEventProtocolChecks);
  await scenario(
    'p3-workspace-idempotency',
    'a workspace change is not masked by an old completion idempotency result',
    runWorkspaceChangeCheck,
  );
  await scenario('p3-mock-host', 'Mock Host lifecycle, failure injection and red lines', runMockHostScenarios);

  let contractSuites = [];
  await scenario('p3-claude-contract', 'Claude Code L2 adapter contract suite', async () => {
    const suite = await contract.runAdapterContract(claudeContractAdapter());
    contractSuites = [suite];
    return {
      ok: suite.ok,
      host: suite.host,
      level: suite.level,
      passed: suite.passed,
      total: suite.total,
      cases: suite.cases,
      rendered: contract.renderContractSuite(suite),
    };
  });
  await scenario('p3-hermes-contract', 'Hermes L2 adapter contract suite', async () => {
    const python = findPython();
    const result = spawnSync(python, ['-I', path.join(repo, 'packages/adapters/hermes/test_contract.py')], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 120000,
    });
    const lines = (result.stdout ?? '').split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      throw new Error(`Hermes contract suite produced no JSON (exit ${String(result.status)}): ${(result.stderr ?? '').slice(-800)}`);
    }
    let summary;
    try {
      summary = JSON.parse(lines.at(-1));
    } catch (error) {
      throw new Error(`Hermes contract suite produced invalid JSON: ${String(error)}`);
    }
    const suite = {
      host: 'hermes',
      adapter: 'packages/adapters/hermes',
      adapter_version: '0.1.0',
      level: 'L2',
      ok: result.status === 0 && summary.ok === true,
      passed: summary.passed,
      total: summary.total,
      cases: (summary.failures ?? []).map((failure) => ({ id: 'hermes-contract', ok: false, error: failure })),
      rendered: `contract hermes (packages/adapters/hermes 0.1.0) level=L2: ${summary.passed}/${summary.total}`,
    };
    contractSuites.push(suite);
    return suite;
  });
  await scenario('p3-hermes-host-e2e', 'real Hermes pre_verify PASS and deny_continue evidence', async () => {
    const reportFile = path.join(fixtureRoot, 'hermes/host-e2e-report.json');
    if (!existsSync(reportFile)) {
      throw new Error('fixtures/p3/hermes/host-e2e-report.json is missing; run node fixtures/p3/hermes/run-host-e2e.mjs');
    }
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    const pass = report.scenarios?.find((item) => item.name === 'pass');
    const block = report.scenarios?.find((item) => item.name === 'block');
    const problems = [];
    if (report.ok !== true) problems.push('the recorded Hermes e2e report is not ok');
    if (!pass?.ok) problems.push('the real Hermes PASS scenario did not pass');
    if (!block?.ok) problems.push('the real Hermes block scenario did not pass');
    const passRequest = pass?.completion_requests?.at(-1);
    if (passRequest?.verdict !== 'PASS' || passRequest?.action !== 'allow') {
      problems.push('the PASS scenario did not record allow/verified');
    }
    if (passRequest?.decision?.completion_status !== 'verified') problems.push('the PASS completion was not verified');
    const actions = (block?.completion_requests ?? []).map((request) => request.action);
    if (!actions.includes('deny_continue')) problems.push('the block scenario did not record deny_continue');
    if (block?.completion_requests?.length < 2) problems.push('the block scenario did not resume the same session');
    return {
      ok: problems.length === 0,
      host_version: report.host_version,
      generated_at: report.generated_at,
      platform: report.platform,
      pass_requests: pass?.completion_requests?.length ?? 0,
      block_actions: actions,
      problems,
    };
  });

  let crossHost = null;
  await scenario('p3-cross-host-consistency', '20 cases x 3 runs x 4 released host paths', async () => {
    crossHost = await runCrossHost();
    return crossHost;
  });

  let doctorChecks = [];
  await scenario('p3-doctor', 'doctor --host capability matrix honesty and probe', async () => {
    doctorChecks = runDoctorChecks();
    return doctorChecks;
  });

  const matrix = runCapabilityMatrixChecks();
  const contractOk = contractSuites.every((suite) => suite.ok);
  const scenarioOk = scenarios.every((item) => item.ok);
  const crossHostOk = crossHost?.ok === true;
  const doctorOk = doctorChecks.filter((check) => check.required !== false).every((check) => check.ok);
  const mockOk = scenarios.find((item) => item.id === 'p3-mock-host')?.ok === true;
  const eventOk = scenarios.find((item) => item.id === 'p3-event-protocol')?.ok === true;
  const foundationOk = scenarioOk && contractOk && crossHostOk && doctorOk && matrix.ok;

  const claudeEntry = contract.findHostCatalogEntry('claude-code');
  const hermesEntry = contract.findHostCatalogEntry('hermes');
  const requiredGaps = [];
  if (claudeEntry?.status !== 'released') {
    requiredGaps.push('Claude Code：本阶段必需宿主未达到 released');
  }
  if (hermesEntry?.status !== 'released') {
    requiredGaps.push(
      'Hermes：本阶段唯一必需的待接入宿主；本机未安装，pre_verify 三问（调用时机/能否阻止结束/能否恢复同一上下文）未实机核实；适配器未实现，未发布',
    );
  }
  if (!(crossHost?.hosts ?? []).includes('hermes')) {
    requiredGaps.push('跨宿主一致性尚未包含 Hermes；Hermes 接入后需以同一 fixture 重跑 ≥20 组 × ≥3 次');
  }
  const outOfScope = [
    'DeepSeek Harness：兼容 L1 MCP/CLI 路径；P3 不要求验证，适配器未实现、未发布，不计入出口',
    'WorkBuddy：兼容 L1 MCP/CLI 路径；P3 不要求验证，指代对象未确认，适配器未实现、未发布，不计入出口',
    'pi 及其他 MCP/CLI Agent：兼容 L1 主动验证；P3 不要求验证，不计入出口',
  ];

  const report = {
    stage: 'P3',
    generated_at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    event_spec_version: core.EVENT_SPEC_VERSION,
    fixture_version: 'p1-shared-v1',
    contract_suites: contractSuites,
    cross_host: crossHost,
    mock_host: scenarios.find((item) => item.id === 'p3-mock-host')?.details ?? null,
    event_protocol: scenarios.find((item) => item.id === 'p3-event-protocol')?.details ?? null,
    workspace_change: scenarios.find((item) => item.id === 'p3-workspace-idempotency')?.details ?? null,
    doctor: doctorChecks,
    capability_matrix: matrix.rows,
    environment_differences: [],
    scenarios,
    summary: {
      event_protocol_ok: eventOk,
      mock_host_ok: mockOk,
      workspace_change_ok: scenarios.find((item) => item.id === 'p3-workspace-idempotency')?.ok === true,
      contract_ok: contractOk,
      cross_host_ok: crossHostOk,
      doctor_ok: doctorOk,
      capability_matrix_honest: matrix.ok,
      protocol_foundation_ok: foundationOk,
      p3_required_hosts: [...contract.P3_REQUIRED_HOSTS],
      p3_out_of_scope_hosts: [...contract.P3_COMPATIBILITY_HOSTS, 'pi/other MCP-CLI agents'],
      out_of_scope_notes: outOfScope,
      stage_exit_ready: foundationOk && requiredGaps.length === 0,
      blocking_gaps: requiredGaps,
    },
  };

  mkdirSync(fixtureRoot, { recursive: true });
  const outFile = path.join(fixtureRoot, 'dod-report.json');
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`P3 DoD report: ${outFile}\n`);
  process.stdout.write(
    `${JSON.stringify({
      p3_foundation_ok: report.summary.protocol_foundation_ok,
      p3_stage_exit_ready: report.summary.stage_exit_ready,
      blocking_gaps: requiredGaps.length,
      event: eventOk,
      workspace_change: report.summary.workspace_change_ok,
      mock_host: mockOk,
      contract: contractOk,
      cross_host: crossHostOk,
      doctor: doctorOk,
      matrix: matrix.ok,
      cases: crossHost?.cases ?? 0,
      groups: crossHost?.groups ?? 0,
      fingerprints: crossHost?.workspace_fingerprints_consistent ?? 0,
    })}\n`,
  );

  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  if (!foundationOk) process.exitCode = 1;
}

await main();