#!/usr/bin/env node
/**
 * P7 Definition of Done for the locally executable deliverables.
 *
 * Important: P7's six-part definition includes external evidence that cannot be
 * produced by this repository alone (an external interop team, a third-party
 * Provider from a non-Assay team, and 5 real users retained for 4+ weeks).
 * This runner verifies every local deliverable and reports those external gaps
 * explicitly with stage_exit_ready=false. It never turns a missing external
 * evidence item into a pass.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultProviders } from '@assay/providers';
import {
  manifestFromCapabilities,
  providerUsageDecision,
  runProviderConformance,
} from '@assay/sdk';
import {
  loadPackFile,
  validateConsumptionContractDocument,
} from '@assay/schemas';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length) ?? null;
const suffix = process.platform === 'win32' ? '' : `-${process.platform}`;

const report = {
  stage: 'P7',
  generated_at: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  sections: {},
};

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(repo, relative), 'utf8'));
}

function exists(relative) {
  try {
    readFileSync(path.join(repo, relative));
    return true;
  } catch {
    return false;
  }
}

function runChild(id, args) {
  const result = spawnSync(process.execPath, args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: 300000,
    env: { ...process.env },
  });
  return {
    id,
    ok: result.status === 0,
    exit_code: result.status,
    stdout_tail: (result.stdout ?? '').slice(-2000),
    stderr_tail: (result.stderr ?? '').slice(-2000),
  };
}

const steps = [];

/* ------------------------------------------------------------------ */
/* 1. Specification and schema conformance                             */
/* ------------------------------------------------------------------ */
if (!only || only === 'spec') {
  const specFile = 'doc/P7_Pack规范_v1.0.md';
  const specText = exists(specFile) ? readFileSync(path.join(repo, specFile), 'utf8') : '';
  const requiredPhrases = [
    '1.0.0-rc.1',
    '向后兼容',
    '废弃流程',
    '一致性（conformance）要求',
    '不能做的',
    'v1.0 升级条件',
  ];
  const missingPhrases = requiredPhrases.filter((phrase) => !specText.includes(phrase));
  const schemaDir = path.join(repo, 'packages/schemas/schemas');
  const schemaFiles = readdirSync(schemaDir).filter((file) => file.endsWith('.json')).sort();
  const schemaIssues = [];
  for (const file of schemaFiles) {
    try {
      const document = JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8'));
      if (!document.$schema || !document.$id || !document.title) schemaIssues.push(`${file}: missing $schema/$id/title`);
    } catch (error) {
      schemaIssues.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const normative = [
    'pack.schema.json',
    'evidence.schema.json',
    'verdict.schema.json',
    'event.schema.json',
    'credential.schema.json',
    'revocation-snapshot.schema.json',
    'consumption-contract.schema.json',
  ];
  const missingSchemas = normative.filter((file) => !schemaFiles.includes(file));
  let packOk = false;
  let packDetail = '';
  try {
    const pack = loadPackFile(path.join(repo, 'shadow/real-repos/enforce-pilot/qualified-pack.yaml'), {
      requireFrozen: true,
    });
    packOk = pack.status === 'qualified';
    packDetail = `${pack.pack_id}@${pack.revision} status=${pack.status} digest=${pack.digest}`;
  } catch (error) {
    packDetail = error instanceof Error ? error.message : String(error);
  }
  let contractOk = false;
  let contractDetail = '';
  try {
    const contract = validateConsumptionContractDocument(
      JSON.parse(readFileSync(path.join(repo, 'fixtures/p5/consumption-contract.claude-mem.json'), 'utf8')),
    );
    contractOk = contract.downstream_id === 'claude-mem';
    contractDetail = `${contract.downstream_id} ${contract.contract_version}`;
  } catch (error) {
    contractDetail = error instanceof Error ? error.message : String(error);
  }
  const ok =
    specText.length > 0 &&
    missingPhrases.length === 0 &&
    schemaIssues.length === 0 &&
    missingSchemas.length === 0 &&
    packOk &&
    contractOk;
  report.sections.spec = {
    ok,
    spec_file: specFile,
    status: '1.0.0-rc.1',
    missing_phrases: missingPhrases,
    schemas: schemaFiles.length,
    missing_schemas: missingSchemas,
    schema_issues: schemaIssues,
    qualified_pack: { ok: packOk, detail: packDetail },
    consumption_contract: { ok: contractOk, detail: contractDetail },
  };
  steps.push({ id: 'spec', ok });
}

/* ------------------------------------------------------------------ */
/* 2. Provider SDK structural conformance for all built-in providers   */
/* ------------------------------------------------------------------ */
if (!only || only === 'sdk') {
  const providers = createDefaultProviders();
  const rows = [];
  for (const [name, provider] of providers) {
    const manifest = manifestFromCapabilities({
      name,
      version: provider.version,
      vendor: 'Assay first-party',
      capabilities: provider.capabilities(),
      description: `Assay built-in ${name} provider`,
    });
    const conformance = await runProviderConformance({ manifest, provider });
    rows.push({
      name,
      ok: conformance.ok,
      passed: conformance.passed,
      total: conformance.total,
      failures: conformance.checks.filter((item) => !item.ok).map((item) => `${item.id}: ${item.detail}`),
    });
  }
  const auditEnforce = providerUsageDecision(null, 'enforce');
  const ok = rows.length === 8 && rows.every((row) => row.ok) && auditEnforce.allowed === false;
  report.sections.sdk = {
    ok,
    sdk_version: '1.0.0-rc.1',
    providers: rows,
    uncertified_enforce_forbidden: !auditEnforce.allowed,
  };
  steps.push({ id: 'sdk', ok });
}

/* ------------------------------------------------------------------ */
/* 3. Reference third-party Provider conformance and certification     */
/* ------------------------------------------------------------------ */
if (!only || only === 'provider') {
  const child = runChild('provider-certification', ['fixtures/p7/reference-provider/run-certification.mjs']);
  const certFile = `fixtures/p7/reference-provider/certification${suffix}.json`;
  let certification = null;
  try {
    certification = readJson(certFile);
  } catch {
    certification = null;
  }
  const conformanceFile = `fixtures/p7/reference-provider/conformance-report${suffix}.json`;
  const conformance = exists(conformanceFile) ? readJson(conformanceFile) : null;
  const ok =
    child.ok &&
    certification !== null &&
    certification.status === 'certified' &&
    certification.recommended_use === 'enforce_eligible' &&
    certification.metrics.false_accepts === 0 &&
    certification.metrics.false_reject_ratio <= 0.05 &&
    certification.attestation?.external_party === false &&
    conformance?.ok === true;
  report.sections.provider = {
    ok,
    child,
    conformance: conformance
      ? { passed: conformance.passed, total: conformance.total, ok: conformance.ok }
      : null,
    certification: certification
      ? {
          certification_id: certification.certification_id,
          status: certification.status,
          recommended_use: certification.recommended_use,
          false_accepts: certification.metrics.false_accepts,
          false_reject_ratio: certification.metrics.false_reject_ratio,
          sample_set_version: certification.sample_set_version,
          external_party: certification.attestation?.external_party ?? null,
        }
      : null,
    disclaimer:
      'Reference implementation authored by Assay. It is not a non-Assay team Provider and does not satisfy the external third-party requirement.',
  };
  steps.push({ id: 'provider', ok });
}

/* ------------------------------------------------------------------ */
/* 4. Public benchmark                                                 */
/* ------------------------------------------------------------------ */
if (!only || only === 'benchmark') {
  const child = runChild('benchmark', ['fixtures/p7/benchmark/run.mjs']);
  let benchmark = null;
  try {
    benchmark = readJson('fixtures/p7/benchmark/report.json');
  } catch {
    benchmark = null;
  }
  const ok =
    child.ok &&
    benchmark !== null &&
    benchmark.ok === true &&
    benchmark.counts.known_good === 50 &&
    benchmark.counts.known_bad === 50 &&
    benchmark.counts.adversarial === 30 &&
    benchmark.metrics.false_allow_rate.value === 0 &&
    benchmark.metrics.false_reject_rate.value <= 0.05 &&
    benchmark.metrics.unknown_rate_known_good.value <= 0.2 &&
    benchmark.metrics.expected_match_rate.value === 1 &&
    benchmark.metrics.cross_host_consistency?.value === 1 &&
    benchmark.generalization?.public_split_only === true;
  report.sections.benchmark = {
    ok,
    child,
    summary: benchmark
      ? {
          sample_set_version: benchmark.sample_set_version,
          sample_set_digest: benchmark.sample_set_digest,
          counts: benchmark.counts,
          origins: benchmark.origins,
          metrics: benchmark.metrics,
          generalization: benchmark.generalization,
          environment: benchmark.environment,
        }
      : null,
    real_sample_policy:
      'v1 benchmark is synthetic-only; P4 real samples are not included because they require an external Python/uv toolchain.',
  };
  steps.push({ id: 'benchmark', ok });
}

/* ------------------------------------------------------------------ */
/* 5. Eight global red lines                                           */
/* ------------------------------------------------------------------ */
if (!only || only === 'red-lines') {
  const child = runChild('red-lines', ['fixtures/p7/red-lines.mjs']);
  let redLines = null;
  try {
    redLines = readJson('fixtures/p7/red-lines-report.json');
  } catch {
    redLines = null;
  }
  const expectedIds = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'];
  const ok =
    child.ok &&
    redLines !== null &&
    redLines.ok === true &&
    redLines.total === 8 &&
    expectedIds.every((id) => redLines.checks.some((item) => item.id === id && item.ok));
  report.sections.red_lines = {
    ok,
    child,
    passed: redLines?.passed ?? 0,
    total: redLines?.total ?? 0,
    checks: redLines?.checks ?? [],
  };
  steps.push({ id: 'red-lines', ok });
}

/* ------------------------------------------------------------------ */
/* 6. Controlled Pack template library                                 */
/* ------------------------------------------------------------------ */
if (!only || only === 'pack-library') {
  const index = readJson('fixtures/p7/pack-library/index.json');
  const issues = [];
  if (index.policy?.distribution !== 'qualified_only') issues.push('distribution policy must be qualified_only');
  const forbidden = ['万能', '通用 Pack', '零误判', '绝对正确'];
  const serialized = JSON.stringify(index.templates ?? []);
  for (const word of forbidden) {
    if (serialized.includes(word)) issues.push(`forbidden claim in templates: ${word}`);
  }
  const results = [];
  for (const template of index.templates ?? []) {
    const item = { template_id: template.template_id, ok: true, detail: '' };
    try {
      const pack = loadPackFile(path.join(repo, template.pack_file), { requireFrozen: true });
      if (pack.status !== 'qualified') throw new Error(`pack status is ${pack.status}, not qualified`);
      if (pack.pack_id !== template.pack_id) throw new Error(`pack_id mismatch: ${pack.pack_id}`);
      if (pack.digest !== template.pack_digest) throw new Error(`pack digest mismatch: ${pack.digest}`);
      const qualification = readJson(template.qualification_report);
      if (qualification.qualified !== true || qualification.recommended_use !== 'enforce_eligible') {
        throw new Error('qualification report is not enforce_eligible');
      }
      if (qualification.metrics.false_accepts !== template.quality.false_accepts) {
        throw new Error('quality false_accepts does not match qualification report');
      }
      if (!Array.isArray(template.unverified_scope) || template.unverified_scope.length === 0) {
        throw new Error('unverified_scope must be listed');
      }
      if (!Array.isArray(template.known_blind_spots) || template.known_blind_spots.length === 0) {
        throw new Error('known_blind_spots must be listed');
      }
      item.detail = `${pack.pack_id}@${pack.revision} qualified`;
    } catch (error) {
      item.ok = false;
      item.detail = error instanceof Error ? error.message : String(error);
    }
    results.push(item);
  }
  for (const withheld of index.withheld ?? []) {
    if (withheld.distributable !== false) issues.push(`${withheld.pack_file} must be marked distributable=false`);
  }
  const ok = issues.length === 0 && results.length > 0 && results.every((item) => item.ok);
  report.sections.pack_library = { ok, issues, templates: results, withheld: index.withheld?.length ?? 0 };
  steps.push({ id: 'pack-library', ok });
}

/* ------------------------------------------------------------------ */
/* 7. Downstream consumption evidence                                  */
/* ------------------------------------------------------------------ */
if (!only || only === 'downstream') {
  const contract = validateConsumptionContractDocument(
    readJson('fixtures/p5/consumption-contract.claude-mem.json'),
  );
  const p5 = readJson('fixtures/p5/dod-report.json');
  const staleCase = (p5.counterexamples?.results ?? []).find((item) => item.id === 'snapshot-stale');
  const evidence = readJson('fixtures/p5/claude-mem/evidence-win32.json');
  const checks = new Map((evidence.checks ?? []).map((item) => [item.id, item]));
  const unverifiedGate = checks.get('write_gated_by_assert_usable_for');
  const unverifiedNegative = (unverifiedGate?.detail ?? []).find((item) => item.id === 'unverified-dimension');
  const revocation = checks.get('recall_refuses_after_revocation');
  const snapshotAdvance = checks.get('revocation_snapshot_advanced');
  const cleanup = checks.get('cleanup_verified');
  const ok =
    contract.on_unverified === 'reject' &&
    contract.on_excluded === 'reject' &&
    contract.on_snapshot_stale === 'reject' &&
    contract.on_snapshot_gap === 'reject' &&
    staleCase?.usable === false &&
    staleCase?.reason === 'REVOCATION_SNAPSHOT_STALE' &&
    evidence.ok === true &&
    unverifiedNegative?.written === false &&
    unverifiedNegative?.usable === false &&
    revocation?.ok === true &&
    snapshotAdvance?.ok === true &&
    cleanup?.ok === true;
  report.sections.downstream = {
    ok,
    contract: {
      downstream_id: contract.downstream_id,
      on_unverified: contract.on_unverified,
      on_excluded: contract.on_excluded,
      on_snapshot_stale: contract.on_snapshot_stale,
      on_snapshot_gap: contract.on_snapshot_gap,
    },
    claude_mem: {
      version: evidence.claude_mem?.version ?? null,
      platform: evidence.platform ?? null,
      unverified_write_blocked: unverifiedNegative?.written === false,
      revocation_refused_reuse: revocation?.ok === true,
      snapshot_advanced: snapshotAdvance?.ok === true,
    },
    snapshot_stale_blocked: staleCase
      ? { usable: staleCase.usable, reason: staleCase.reason }
      : null,
    scope: 'Claude-Mem 17.3.7 on Windows only; other downstreams are not covered.',
  };
  steps.push({ id: 'downstream', ok });
}

/* ------------------------------------------------------------------ */
/* 8. Capability and boundary statements                               */
/* ------------------------------------------------------------------ */
if (!only || only === 'docs') {
  const readme = readFileSync(path.join(repo, 'README.md'), 'utf8');
  const credentials = readFileSync(path.join(repo, 'doc/P5_凭证使用说明.md'), 'utf8');
  const spec = readFileSync(path.join(repo, 'doc/P7_Pack规范_v1.0.md'), 'utf8');
  const acceptanceFile = 'doc/P7_验收记录.md';
  const acceptance = exists(acceptanceFile) ? readFileSync(path.join(repo, acceptanceFile), 'utf8') : '';
  const html = readFileSync(path.join(repo, 'assay-product-vision-c4f8.html'), 'utf8');
  const issues = [];
  for (const [label, text] of [
    ['README', readme],
    ['P5 credential guide', credentials],
    ['P7 specification', spec],
  ]) {
    if (!/能做的/.test(text)) issues.push(`${label} lacks the capability statement`);
    if (!/不能做的|已知边界|不能做/.test(text)) issues.push(`${label} lacks the boundary statement`);
  }
  if (!html.includes('不能做')) issues.push('vision page lacks the boundary statement');
  if (acceptance.length === 0) issues.push(`${acceptanceFile} is missing`);
  if (!acceptance.includes('阶段出口未关闭')) issues.push('acceptance record must state 阶段出口未关闭');
  if (!acceptance.includes('external')) issues.push('acceptance record must enumerate external evidence gaps');
  const ok = issues.length === 0;
  report.sections.docs = { ok, issues, acceptance_record: acceptanceFile };
  steps.push({ id: 'docs', ok });
}

/* ------------------------------------------------------------------ */
/* DoD mapping and summary                                             */
/* ------------------------------------------------------------------ */
const sectionOk = (name) => report.sections[name]?.ok === true;
const selected = steps.map((item) => item.id);
const localDeliverablesOk = steps.every((item) => item.ok);

const dod = [
  {
    id: 1,
    requirement: '规范可独立实现（外部团队仅读规范通过公开一致性测试集）',
    status: 'external_pending',
    local_evidence:
      'doc/P7_Pack规范_v1.0.md (1.0.0-rc.1) + packages/schemas/schemas/*.json + @assay/sdk conformance suite + fixtures/p7/reference-provider',
    gap: 'no external interop team has read the specification and implemented against it',
  },
  {
    id: 2,
    requirement: '第三方可扩展（至少一个非 Assay 团队 Provider 通过认证并在基准上有数字）',
    status: 'external_pending',
    local_evidence: 'fixtures/p7/reference-provider (Assay-authored reference only; attestation.external_party=false)',
    gap: 'no non-Assay team Provider has been certified',
  },
  {
    id: 3,
    requirement: '基准可复现（误放率、误拒率、UNKNOWN 率、跨宿主一致性附环境与版本）',
    status: sectionOk('benchmark') ? 'met_local' : 'failed',
    local_evidence: 'fixtures/p7/benchmark/report.json (public synthetic split; environment and sample digest recorded)',
    gap: 'internal environment only; independent external reproduction is still pending',
  },
  {
    id: 4,
    requirement: '真实用户留存（5 名目标用户连续 4 周，第 5 周仍主动使用 ≥60%）',
    status: 'not_measured',
    local_evidence: 'none',
    gap: 'no real user cohort or retention data exists in this repository',
  },
  {
    id: 5,
    requirement: '下游采信（至少一个记忆/评测系统按约定消费，并正确处理 unverified 与撤销快照过期）',
    status: sectionOk('downstream') ? 'met_scoped' : 'failed',
    local_evidence:
      'fixtures/p5/claude-mem/evidence-win32.json + fixtures/p5/dod-report.json snapshot-stale counterexample',
    gap: 'scope limited to Claude-Mem 17.3.7 on Windows; other downstreams are not covered',
  },
  {
    id: 6,
    requirement: '红线未被破坏（发布候选上 8 条全局红线回归全部通过）',
    status: sectionOk('red_lines') ? 'met_local' : 'failed',
    local_evidence: 'fixtures/p7/red-lines-report.json (8/8)',
    gap: 'local release-candidate regression only; independent audit is still pending',
  },
];

const blockingGaps = [
  'external_interop: no external team has implemented the RC.1 specification',
  'external_third_party_provider: no non-Assay Provider has been certified',
  'real_user_retention: no 5-user / 4-week retention evidence',
];

report.dod = dod;
report.steps = steps;
report.selected = selected;
report.summary = {
  local_deliverables_ok: localDeliverablesOk,
  spec_rc_ok: sectionOk('spec'),
  sdk_ok: sectionOk('sdk'),
  provider_reference_ok: sectionOk('provider'),
  benchmark_ok: sectionOk('benchmark'),
  red_lines_ok: sectionOk('red_lines'),
  pack_library_ok: sectionOk('pack_library'),
  downstream_ok: sectionOk('downstream'),
  docs_ok: sectionOk('docs'),
  external_interop: false,
  external_third_party_provider: false,
  real_user_retention: false,
  stage_exit_ready: false,
  blocking_gaps: blockingGaps,
  scope_exception_granted: false,
  claim: '功能齐全的工具（本地交付与基准可复现），不是完整项目；P7 阶段出口未关闭。',
};

report.ok = localDeliverablesOk;
await mkdir(here, { recursive: true });
await writeFile(path.join(here, 'dod-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({
    ok: report.ok,
    sections: Object.fromEntries(Object.entries(report.sections).map(([key, value]) => [key, value.ok])),
    stage_exit_ready: report.summary.stage_exit_ready,
    blocking_gaps: blockingGaps,
  })}\n`,
);
if (!report.ok) process.exitCode = 1;