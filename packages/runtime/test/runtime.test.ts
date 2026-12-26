import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computePackDigest,
  type Check,
  type CheckOutput,
  type ProviderContext,
  type ProviderObservation,
  type VerificationPack,
} from '@assay/core';
import {
  EvidenceStore,
  EvidenceStoreError,
  ProviderPermissionError,
  Verifier,
  computePackEnvironmentDigest,
  computeWorkspaceFingerprint,
  type CollectingProvider,
} from '../src/index.js';

function check(overrides: Partial<Check> = {}): Check {
  return {
    id: 'chk1',
    criterion_id: 'c1',
    provider: 'file',
    params: {},
    expected_result: 'PASS',
    timeout_seconds: 2,
    side_effect: 'NONE',
    required: true,
    ...overrides,
  };
}

function makePack(overrides: Partial<VerificationPack> = {}): VerificationPack {
  const pack: VerificationPack = {
    spec_version: '0.1.0',
    pack_id: 'pack-test',
    revision: 1,
    task_id: 'task-test',
    task_goal: 'test goal',
    contract_id: 'contract-test',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [{ id: 'c1', description: 'criterion', required: true, check_ids: ['chk1'] }],
    invariants: [],
    checks: [check()],
    providers: {},
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function observation(overrides: Partial<ProviderObservation> = {}): ProviderObservation {
  return {
    provider_version: 'test-1',
    observer: 'fake-provider',
    subject: 'workspace',
    observed_at: new Date().toISOString(),
    collection_method: 'fake',
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload: { observed: true },
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: null,
    ...overrides,
  };
}

function output(overrides: Partial<CheckOutput> = {}): CheckOutput {
  return {
    result: 'PASS',
    execution_status: 'COMPLETED',
    reason: 'fake pass',
    observations: [observation()],
    ...overrides,
  };
}

class FakeProvider implements CollectingProvider {
  readonly name = 'file';
  readonly version = 'test-1';
  constructor(private readonly handler: (check: Check, ctx: ProviderContext) => Promise<CheckOutput> | CheckOutput) {}
  validate(): void {}
  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    return await this.handler(check, ctx);
  }
}

async function harness(
  t: TestContext,
  pack: VerificationPack,
  handler: (check: Check, ctx: ProviderContext) => Promise<CheckOutput> | CheckOutput,
  signal?: AbortSignal,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-runtime-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const evidenceStore = new EvidenceStore(path.join(root, 'evidence'), [workspace], pack.evidence_policy.max_payload_bytes);
  await evidenceStore.init();
  const verifier = new Verifier({
    pack,
    workspace,
    allowedRoots: [root],
    packDir: root,
    runId: 'run_test',
    evidenceStore,
    providers: new Map([['file', new FakeProvider(handler)]]),
    signal,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { verifier, evidenceStore, root, workspace };
}

test('reliable independent evidence produces PASS', async (t) => {
  const pack = makePack();
  const { verifier, evidenceStore } = await harness(t, pack, () => output());
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'PASS');
  assert.equal(outcome.outcomes[0]?.record.result, 'PASS');
  assert.equal(outcome.outcomes[0]?.evidence.length, 1);
  assert.equal(outcome.outcomes[0]?.evidence[0]?.workspace_fingerprint, null);
  assert.equal(outcome.outcomes[0]?.evidence[0]?.run_id, 'run_test');
  const verified = await evidenceStore.readVerified(outcome.outcomes[0]!.evidence[0]!);
  assert.deepEqual(verified.payload, { observed: true });
});

test('provider crash becomes UNKNOWN + PROVIDER_ERROR', async (t) => {
  const { verifier } = await harness(t, makePack(), () => {
    throw new Error('provider boom');
  });
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'PROVIDER_ERROR');
  assert.equal(outcome.outcomes[0]?.record.result, 'UNKNOWN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /PROVIDER_ERROR/);
  assert.equal(outcome.outcomes[0]?.evidence[0]?.collection_error?.code, 'PROVIDER_ERROR');
});

test('provider permission denial becomes UNKNOWN + PERMISSION_DENIED', async (t) => {
  const { verifier } = await harness(t, makePack(), () => {
    throw new ProviderPermissionError('denied by policy');
  });
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'PERMISSION_DENIED');
});

test('provider timeout becomes UNKNOWN + TIMED_OUT', async (t) => {
  const pack = makePack({ checks: [check({ timeout_seconds: 1 })] });
  const { verifier } = await harness(t, pack, async (_check, ctx) => {
    await new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('probe timeout')), 5000);
      ctx.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    throw new Error('unreachable');
  });
  const started = Date.now();
  const outcome = await verifier.run();
  assert.ok(Date.now() - started < 4000);
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'TIMED_OUT');
});

test('run cancellation aborts pending checks as UNKNOWN', async (t) => {
  const cancel = new AbortController();
  const pack = makePack({ checks: [check({ timeout_seconds: 5 })] });
  const { verifier } = await harness(
    t,
    pack,
    async (_check, ctx) => {
      await new Promise<never>((_resolve, reject) => {
        if (ctx.signal.aborted) {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
          return;
        }
        ctx.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })),
          { once: true },
        );
      });
      throw new Error('unreachable');
    },
    cancel.signal,
  );
  setTimeout(() => cancel.abort(), 100);
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'TIMED_OUT');
  assert.equal(outcome.outcomes[0]?.record.result, 'UNKNOWN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /RUN_CANCELLED/);
});

test('PASS without observations becomes UNKNOWN + NOT_RUN', async (t) => {
  const pack = makePack();
  const { verifier } = await harness(t, pack, () => output({ observations: [] }));
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'NOT_RUN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /MISSING_EVIDENCE/);
  assert.equal(outcome.outcomes[0]?.evidence.length, 1);
  assert.equal(outcome.outcomes[0]?.evidence[0]?.collection_error?.code, 'MISSING_EVIDENCE');
});

test('self-reported-only PASS becomes UNKNOWN', async (t) => {
  const pack = makePack();
  const { verifier } = await harness(t, pack, () =>
    output({
      observations: [observation({
        provenance: 'SELF_REPORTED',
        independently_observed: false,
        self_reported: true,
      })],
    }),
  );
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /SELF_REPORT_ONLY/);
  assert.equal(outcome.outcomes[0]?.evidence[0]?.self_reported, true);
  assert.equal(outcome.verdict.evidence_scope.includes_self_reported, true);
});

test('non-independent PASS evidence becomes UNKNOWN + NOT_RUN', async (t) => {
  const pack = makePack();
  const { verifier } = await harness(t, pack, () =>
    output({ observations: [observation({ independently_observed: false })] }),
  );
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'NOT_RUN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /INSUFFICIENT_EVIDENCE/);
});

test('PASS with a non-completed execution status cannot pass', async (t) => {
  const pack = makePack();
  const { verifier } = await harness(t, pack, () => output({ execution_status: 'TIMED_OUT' }));
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'TIMED_OUT');
  assert.equal(outcome.outcomes[0]?.record.result, 'UNKNOWN');
});

test('optional failures do not block PASS but appear in coverage', async (t) => {
  const pack = makePack({
    criteria: [
      { id: 'c1', description: 'required', required: true, check_ids: ['chk1'] },
      { id: 'c2', description: 'optional', required: false, check_ids: ['chk2'] },
    ],
    checks: [
      check(),
      check({ id: 'chk2', criterion_id: 'c2', required: false }),
    ],
  });
  const { verifier } = await harness(t, pack, (item) =>
    item.id === 'chk2'
      ? output({ result: 'FAIL', reason: 'optional failed' })
      : output(),
  );
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'PASS');
  assert.equal(outcome.verdict.coverage.failed, 1);
  assert.equal(outcome.verdict.coverage.optional_checks, 1);
});

test('optional UNKNOWN is reported without blocking PASS', async (t) => {
  const pack = makePack({
    criteria: [
      { id: 'c1', description: 'required', required: true, check_ids: ['chk1'] },
      { id: 'c2', description: 'optional', required: false, check_ids: ['chk2'] },
    ],
    checks: [
      check(),
      check({ id: 'chk2', criterion_id: 'c2', required: false }),
    ],
  });
  const { verifier } = await harness(t, pack, (item) =>
    item.id === 'chk2'
      ? output({ result: 'UNKNOWN', execution_status: 'NOT_RUN', observations: [] })
      : output(),
  );
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'PASS');
  assert.deepEqual(outcome.verdict.coverage.optional_unknown_checks, ['chk2']);
});

test('unreferenced required check failure still blocks PASS', async (t) => {
  const pack = makePack({
    criteria: [],
    invariants: [],
    checks: [check()],
  });
  const { verifier } = await harness(t, pack, () => output({ result: 'FAIL', reason: 'orphan failure' }));
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'FAILED');
});

test('invariant failure produces FAILED', async (t) => {
  const pack = makePack({
    criteria: [],
    invariants: [{ id: 'i1', description: 'invariant', required: true, check_ids: ['chk1'] }],
    checks: [check({ criterion_id: 'i1' })],
  });
  const { verifier } = await harness(t, pack, () => output({ result: 'FAIL', reason: 'invariant broken' }));
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'FAILED');
});

test('evidence directory inside the workspace is rejected', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-evidence-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const store = new EvidenceStore(path.join(workspace, 'evidence'), [workspace], 1024);
  await assert.rejects(
    () => store.init(),
    (error) => error instanceof EvidenceStoreError && error.code === 'EVIDENCE_INSIDE_WORKSPACE',
  );
});

test('evidence payload tampering is detected by digest', async (t) => {
  const pack = makePack();
  const { verifier, evidenceStore } = await harness(t, pack, () => output());
  const outcome = await verifier.run();
  const evidence = outcome.outcomes[0]!.evidence[0]!;
  const file = evidenceStore.resolve(evidence.payload_ref);
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('true', 'false'), 'utf8');
  await assert.rejects(
    () => evidenceStore.readVerified(evidence),
    (error) => error instanceof EvidenceStoreError && error.code === 'EVIDENCE_DIGEST_MISMATCH',
  );
});

test('matching evidence and final fingerprints produce PASS with FRESH scope and a fingerprint record', async (t) => {
  const pack = makePack({
    spec_version: '0.2.0',
    fingerprint: { include: ['src/**'], exclude: [] },
  });
  const { verifier, workspace } = await harness(t, pack, async (_check, ctx) => {
    const fingerprint = await computeWorkspaceFingerprint({
      workspace: ctx.workspace,
      allowedRoots: ctx.allowed_roots,
      include: ['src/**'],
      exclude: [],
      environmentDigest: computePackEnvironmentDigest(pack),
    });
    return output({
      observations: [
        observation({
          workspace_fingerprint: fingerprint.fingerprint,
          fingerprint,
        }),
      ],
    });
  });
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\n');

  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'PASS');
  assert.equal(outcome.verdict.spec_version, '0.2.0');
  assert.equal(outcome.verdict.evidence_scope.freshness, 'FRESH');
  assert.match(outcome.verdict.evidence_scope.workspace_fingerprint ?? '', /^whf-1:/);
  assert.equal(outcome.fingerprints.length, 1);
  assert.equal(outcome.fingerprints[0]?.evidence_id, outcome.outcomes[0]?.evidence[0]?.evidence_id);
  assert.equal(outcome.fingerprints[0]?.version, 'whf-1');
});

test('an evidence fingerprint that differs from the final workspace state becomes STALE_EVIDENCE', async (t) => {
  const pack = makePack({
    spec_version: '0.2.0',
    fingerprint: { include: ['src/**'], exclude: [] },
  });
  const { verifier, workspace } = await harness(t, pack, () =>
    output({
      observations: [
        observation({
          workspace_fingerprint: `whf-1:${'0'.repeat(64)}`,
          fingerprint: {
            fingerprint: `whf-1:${'0'.repeat(64)}`,
            version: 'whf-1',
            scope_digest: 'sha256:stale',
            file_count: 1,
            coverage_gaps: [],
          },
        }),
      ],
    }),
  );
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\n');

  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.verdict.evidence_scope.freshness, 'STALE');
  assert.equal(outcome.outcomes[0]?.record.result, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'NOT_RUN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /STALE_EVIDENCE/);
});

test('a workspace change during a file check downgrades the result to UNKNOWN', async (t) => {
  const pack = makePack({
    spec_version: '0.2.0',
    fingerprint: { include: ['src/**'], exclude: [] },
  });
  const { verifier, workspace } = await harness(t, pack, async (_check, context) => {
    await writeFile(path.join(context.workspace, 'src', 'value.ts'), 'export const timeout = 60;\n');
    return output();
  });
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'value.ts'), 'export const timeout = 30;\n');

  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.verdict.evidence_scope.freshness, 'STALE');
  assert.equal(outcome.outcomes[0]?.record.result, 'UNKNOWN');
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'NOT_RUN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /WORKSPACE_CHANGED_DURING_VERIFICATION/);
});

test('failing to compute the final fingerprint downgrades PASS to UNKNOWN', async (t) => {
  const pack = makePack({
    spec_version: '0.2.0',
    fingerprint: { include: [], exclude: [] },
  });
  const { verifier } = await harness(t, pack, () => output());
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.equal(outcome.verdict.evidence_scope.freshness, 'NOT_EVALUATED');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /FINGERPRINT_UNAVAILABLE/);
});

test('a final fingerprint scope that matches no files downgrades PASS to UNKNOWN', async (t) => {
  const pack = makePack({
    spec_version: '0.2.0',
    fingerprint: { include: ['missing/**'], exclude: [] },
  });
  const { verifier } = await harness(t, pack, () => output());
  const outcome = await verifier.run();
  assert.equal(outcome.verdict.verdict, 'UNKNOWN');
  assert.match(outcome.outcomes[0]?.record.reason ?? '', /EMPTY_FINGERPRINT_SCOPE/);
});

test('ordinary error messages mentioning timeout are not misclassified as TIMED_OUT', async (t) => {
  const pack = makePack({ checks: [check({ timeout_seconds: 10 })] });
  const { verifier } = await harness(t, pack, async () => {
    throw new Error('assertion failed: timeout callback did not fire for request');
  });
  const outcome = await verifier.run();
  assert.equal(outcome.outcomes[0]?.record.execution_status, 'PROVIDER_ERROR');
});
