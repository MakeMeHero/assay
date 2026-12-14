#!/usr/bin/env node
/**
 * P7 release-candidate regression for the eight global red lines.
 * Each scenario uses the real runtime/storage/gate/report code; none of them
 * asserts a synthetic shortcut.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackDigest, newId } from '@assay/core';
import { loadPackDocument, loadPackFile, PackIntegrityError } from '@assay/schemas';
import { createDefaultProviders } from '@assay/providers';
import { EvidenceStore, Verifier, buildReportV1 } from '@assay/runtime';
import { Store } from '@assay/storage';
import { decide } from '@assay/gate';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const results = [];

function record(id, title, ok, detail) {
  results.push({ id, title, ok, detail });
}

function buildPack(id, checks, extra = {}) {
  const pack = {
    spec_version: '0.2.0',
    pack_id: `redline-${id}`,
    revision: 1,
    task_id: `redline-task-${id}`,
    task_goal: `red line scenario ${id}`,
    contract_id: `redline-contract-${id}`,
    goal_revision: 1,
    scope: { include: ['**/*'], exclude: [] },
    fingerprint: { include: ['**/*'], exclude: [] },
    unverifiable: [],
    criteria: checks.map((item) => ({
      id: item.criterion_id,
      description: `criterion ${item.criterion_id}`,
      required: true,
      check_ids: [item.id],
    })),
    invariants: [],
    checks,
    providers: {},
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'P7 red-line harness',
    approved_at: '2026-12-14T00:00:00.000Z',
    ...extra,
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function fileCheck(id, file, overrides = {}) {
  return {
    id,
    criterion_id: `criterion-${id}`,
    provider: 'file',
    params: { mode: 'exists', path: file, ...overrides },
    expected_result: 'PASS',
    timeout_seconds: 10,
    side_effect: 'NONE',
    required: true,
  };
}

function wrapProvider(base, collect) {
  return {
    name: base.name,
    version: base.version,
    capabilities: () => base.capabilities(),
    validate: (candidate, context) => base.validate(candidate, context),
    health: () => base.health(),
    collect,
  };
}

async function runVerification(pack, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-p7-redline-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  for (const file of options.files ?? [{ path: 'artifact.txt', content: 'artifact ready\n' }]) {
    const target = path.resolve(workspace, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
  }
  const store = new EvidenceStore(path.join(root, 'evidence'), [workspace], pack.evidence_policy.max_payload_bytes);
  await store.init();
  const providers = createDefaultProviders();
  if (options.fault) options.fault(providers);
  const verifier = new Verifier({
    pack,
    workspace,
    allowedRoots: [workspace],
    packDir: root,
    runId: newId('run'),
    evidenceStore: store,
    providers,
  });
  try {
    const outcome = await verifier.run();
    return { outcome, workspace, root };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function gateRequest(overrides = {}) {
  return {
    task_id: 'redline-task',
    goal_revision: 1,
    pack_id: 'redline-pack',
    pack_revision: 1,
    pack_digest: `sha256:${'a'.repeat(64)}`,
    pack_qualified: true,
    qualification_recommended_use: 'enforce_eligible',
    completion_request_id: 'redline-request',
    workspace_fingerprint: null,
    evidence_scope_digest: `sha256:${'b'.repeat(64)}`,
    verdict: 'FAILED',
    coverage: {
      total_checks: 1,
      required_checks: 1,
      optional_checks: 0,
      passed: 0,
      failed: 1,
      unknown: 0,
      uncovered_criteria: [],
      optional_unknown_checks: [],
    },
    results: [
      {
        check_id: 'check-1',
        criterion_id: 'criterion-1',
        required: true,
        expected: 'PASS',
        actual: 'FAIL',
        execution_status: 'COMPLETED',
        reason: 'FILE_MISMATCH: artifact.txt differs',
        evidence_refs: ['ev-1'],
      },
    ],
    requested_mode: 'enforce',
    host: {
      host: 'claude-code',
      host_version: '2.1.346',
      hook_enabled: true,
      can_block_stop: true,
      can_resume_same_context: true,
    },
    budget: { max_rounds: 2, max_elapsed_ms: 1000, max_tokens: 1000 },
    usage: {
      remediation_rounds: 0,
      failure_signature: null,
      repeated_signature_count: 0,
      elapsed_ms: 0,
      tokens: 0,
    },
    ...overrides,
  };
}

/* R1 — infrastructure failure must never produce PASS */
try {
  const pack = loadPackDocument(buildPack('r1', [fileCheck('check-1', 'artifact.txt')]), { requireFrozen: true });
  const { outcome } = await runVerification(pack, {
    fault: (providers) =>
      providers.set('file', wrapProvider(providers.get('file'), async () => {
        throw new Error('INFRASTRUCTURE_CRASH');
      })),
  });
  record(
    'R1',
    '基础设施异常绝不产出 PASS',
    outcome.verdict.verdict === 'UNKNOWN',
    `provider crash -> ${outcome.verdict.verdict}`,
  );
} catch (error) {
  record('R1', '基础设施异常绝不产出 PASS', false, String(error));
}

/* R2 — agent self-report is not evidence */
try {
  const pack = loadPackDocument(buildPack('r2', [fileCheck('check-1', 'artifact.txt')]), { requireFrozen: true });
  const { outcome } = await runVerification(pack, {
    fault: (providers) => {
      const base = providers.get('file');
      providers.set(
        'file',
        wrapProvider(base, async (candidate, context) => {
          const output = await base.collect(candidate, context);
          output.observations = output.observations.map((item) => ({
            ...item,
            provenance: 'SELF_REPORTED',
            self_reported: true,
            independently_observed: false,
          }));
          return output;
        }),
      );
    },
  });
  const selfReportedOnly = outcome.verdict.evidence_scope.includes_self_reported;
  record(
    'R2',
    'Agent 自述不是证据',
    outcome.verdict.verdict === 'UNKNOWN' && selfReportedOnly,
    `self-reported evidence -> ${outcome.verdict.verdict}, includes_self_reported=${String(selfReportedOnly)}`,
  );
} catch (error) {
  record('R2', 'Agent 自述不是证据', false, String(error));
}

/* R3 — a frozen Pack cannot be silently modified */
try {
  const original = buildPack('r3', [fileCheck('check-1', 'artifact.txt')]);
  const tampered = structuredClone(original);
  tampered.checks[0].params.contains = 'silently added';
  let rejected = false;
  let code = null;
  try {
    loadPackDocument(tampered, { requireFrozen: true });
  } catch (error) {
    rejected = error instanceof PackIntegrityError;
    code = error?.code ?? null;
  }
  record(
    'R3',
    'Pack 冻结后 Agent 不能静默修改',
    rejected && code === 'PACK_DIGEST_MISMATCH' && computePackDigest(original) !== computePackDigest(tampered),
    `tampered Pack rejected with ${String(code)}`,
  );
} catch (error) {
  record('R3', 'Pack 冻结后 Agent 不能静默修改', false, String(error));
}

/* R4 — human override never rewrites the machine verdict */
try {
  const pack = loadPackFile(path.join(repo, 'fixtures/p0/packs/discount.yaml'), { requireFrozen: true });
  const store = new Store(':memory:');
  try {
    store.ensureTaskForPack(pack, [repo], 'p7-red-line');
    store.ensureContractForPack(pack);
    store.registerPack(pack, 'p7-red-line');
    const runId = store.createRun(pack, 'enforce');
    const verdict = {
      spec_version: '0.1.0',
      run_id: runId,
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
      verdict: 'UNKNOWN',
      coverage: {
        total_checks: 1,
        required_checks: 1,
        optional_checks: 0,
        passed: 0,
        failed: 0,
        unknown: 1,
        uncovered_criteria: [],
        optional_unknown_checks: [],
      },
      evidence_scope: {
        run_id: runId,
        evidence_ids: [],
        providers: [],
        observed_at_start: null,
        observed_at_end: null,
        includes_self_reported: false,
        workspace_fingerprint: null,
        fingerprint_version: null,
        fingerprint_scope_digest: null,
        fingerprint_coverage_gaps: [],
        freshness: 'P0_NOT_EVALUATED',
      },
      created_at: '2026-12-14T00:00:00.000Z',
    };
    store.saveVerdict(verdict);
    store.addOverride(runId, 'human reviewer', 'manual acceptance');
    const machine = store.getVerdict(runId);
    const overrides = store.listOverrides(runId);
    record(
      'R4',
      '人工覆盖不篡改机器判定',
      machine?.verdict === 'UNKNOWN' &&
        overrides.length === 1 &&
        overrides[0]?.original_verdict === 'UNKNOWN' &&
        store.listAudit().some((entry) => entry.action === 'HUMAN_OVERRIDDEN'),
      `machine verdict=${machine?.verdict}, override original=${overrides[0]?.original_verdict}`,
    );
  } finally {
    store.close();
  }
} catch (error) {
  record('R4', '人工覆盖不篡改机器判定', false, String(error));
}

/* R5 — failures retry verification only; no write replay */
try {
  const first = decide(gateRequest());
  const exhausted = decide(
    gateRequest({
      usage: {
        remediation_rounds: 2,
        failure_signature: null,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: 0,
      },
    }),
  );
  const noWriteReplay = /不会重放历史写操作/.test(first.feedback.next_action);
  record(
    'R5',
    '失败只重试验证，不重放写操作',
    first.action === 'deny_continue' &&
      noWriteReplay &&
      exhausted.action === 'request_review' &&
      exhausted.reasons.some((item) => item.code === 'REMEDIATION_ROUNDS_EXHAUSTED'),
    `first=${first.action}, exhausted=${exhausted.action}, next_action keeps write replay out=${String(noWriteReplay)}`,
  );
} catch (error) {
  record('R5', '失败只重试验证，不重放写操作', false, String(error));
}

/* R6 — unverifiable conditions are explicitly listed */
try {
  const pack = loadPackDocument(
    buildPack('r6', [fileCheck('check-1', 'artifact.txt')], {
      unverifiable: [
        {
          id: 'u-semantic',
          description: 'goal semantics match the product expectation',
          reason: 'deterministic checks cannot judge intent',
        },
      ],
    }),
    { requireFrozen: true },
  );
  const { outcome } = await runVerification(pack);
  const report = buildReportV1({
    run: {
      run_id: outcome.verdict.run_id,
      task_id: pack.task_id,
      goal_revision: pack.goal_revision,
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
      mode: 'audit',
      started_at: '2026-12-14T00:00:00.000Z',
      finished_at: '2026-12-14T00:00:01.000Z',
    },
    pack,
    verdict: outcome.verdict,
    checks: outcome.outcomes.map((item) => ({
      check_id: item.check.id,
      result: item.record.result,
      execution_status: item.record.execution_status,
      reason: item.record.reason,
      evidence: item.evidence,
    })),
    overrides: [],
  });
  const listed = report.sections.unverifiable.some((item) => item.id === 'u-semantic');
  record('R6', '无法自动验证的条件必须显式列出', listed, `report unverifiable ids=${report.sections.unverifiable.map((item) => item.id).join(',') || '<none>'}`);
} catch (error) {
  record('R6', '无法自动验证的条件必须显式列出', false, String(error));
}

/* R7 — "unverified" is not PASS */
try {
  const unknownCoverage = {
    total_checks: 1,
    required_checks: 1,
    optional_checks: 0,
    passed: 0,
    failed: 0,
    unknown: 1,
    uncovered_criteria: [],
    optional_unknown_checks: [],
  };
  const unknownResult = {
    check_id: 'check-1',
    criterion_id: 'criterion-1',
    required: true,
    expected: 'PASS',
    actual: 'UNKNOWN',
    execution_status: 'PROVIDER_ERROR',
    reason: 'PROVIDER_ERROR: unavailable',
    evidence_refs: [],
  };
  const enforced = decide(
    gateRequest({ verdict: 'UNKNOWN', coverage: unknownCoverage, results: [unknownResult] }),
  );
  const audited = decide(
    gateRequest({
      verdict: 'UNKNOWN',
      coverage: unknownCoverage,
      results: [unknownResult],
      requested_mode: 'audit',
    }),
  );
  record(
    'R7',
    '"未验证" ≠ PASS',
    enforced.action === 'request_review' &&
      enforced.completion_status === 'needs_review' &&
      audited.action === 'allow' &&
      audited.completion_status === 'unknown_unverified',
    `enforce=${enforced.action}/${enforced.completion_status}, audit=${audited.action}/${audited.completion_status}`,
  );
} catch (error) {
  record('R7', '"未验证" ≠ PASS', false, String(error));
}

/* R8 — every verdict binds Pack version + evidence scope + time */
try {
  const pack = loadPackDocument(buildPack('r8', [fileCheck('check-1', 'artifact.txt')]), { requireFrozen: true });
  const { outcome } = await runVerification(pack);
  const verdict = outcome.verdict;
  const bound =
    verdict.pack_id === pack.pack_id &&
    verdict.pack_revision === pack.revision &&
    verdict.pack_digest === pack.digest &&
    verdict.evidence_scope.run_id === verdict.run_id &&
    verdict.evidence_scope.evidence_ids.length > 0 &&
    typeof verdict.evidence_scope.observed_at_start === 'string' &&
    typeof verdict.evidence_scope.observed_at_end === 'string' &&
    typeof verdict.created_at === 'string';
  record('R8', '每条判定绑定 Pack 版本 + 证据范围 + 时间', bound, `pack=${verdict.pack_id}@${verdict.pack_revision}, evidence=${verdict.evidence_scope.evidence_ids.length}, created_at=${verdict.created_at}`);
} catch (error) {
  record('R8', '每条判定绑定 Pack 版本 + 证据范围 + 时间', false, String(error));
}

const report = {
  stage: 'P7',
  generated_at: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  checks: results,
  passed: results.filter((item) => item.ok).length,
  total: results.length,
  ok: results.every((item) => item.ok),
};
await writeFile(path.join(here, 'red-lines-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({ ok: report.ok, passed: report.passed, total: report.total, failures: results.filter((item) => !item.ok) })}\n`,
);
if (!report.ok) process.exitCode = 1;