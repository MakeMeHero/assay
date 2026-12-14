#!/usr/bin/env node
/**
 * P7 Definition of Done for the locally executable deliverables.
 *
 * P7's six-part definition includes external evidence that cannot be produced
 * by this repository alone. The project owner approved scope exceptions for
 * the three external items on 2026-12-14 and directed P7 closure (see
 * doc/P7_阶段出口决定.md). This runner maximizes and verifies every local
 * deliverable, and reports the scope exceptions explicitly. It never turns a
 * missing external evidence item into "external verification completed".
 */
import { createHash } from 'node:crypto';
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
  verifyProviderCertification,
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

function sha256File(relative) {
  return `sha256:${createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex')}`;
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
  const verification = certification
    ? verifyProviderCertification(certification, {
        samples: readJson('fixtures/p7/reference-provider/acceptance-samples.json'),
        requireCertified: true,
      })
    : null;
  const ok =
    child.ok &&
    certification !== null &&
    certification.status === 'certified' &&
    certification.recommended_use === 'enforce_eligible' &&
    certification.metrics.false_accepts === 0 &&
    certification.metrics.false_reject_ratio <= 0.05 &&
    certification.attestation?.external_party === false &&
    conformance?.ok === true &&
    verification?.ok === true;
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
    certification_verification: verification,
    disclaimer:
      'Reference implementation authored by Assay. It is not a non-Assay team Provider and does not satisfy the external third-party requirement.',
  };
  steps.push({ id: 'provider', ok });
}

/* ------------------------------------------------------------------ */
/* 3b. Published interop kit + clean-room implementation               */
/* ------------------------------------------------------------------ */
if (!only || only === 'interop') {
  const referenceChild = runChild('interop-reference', ['fixtures/p7/interop/run-conformance.mjs']);
  const cleanRoomChild = runChild('interop-clean-room', ['fixtures/p7/interop/clean-room/run.mjs']);
  const reference = exists('fixtures/p7/interop/reference-report.json')
    ? readJson('fixtures/p7/interop/reference-report.json')
    : null;
  const cleanRoom = exists('fixtures/p7/interop/clean-room-report.json')
    ? readJson('fixtures/p7/interop/clean-room-report.json')
    : null;
  const specManifest = readJson('fixtures/p7/interop/spec-manifest.json');
  const digestIssues = [];
  const checkDigest = (entry) => {
    if (!exists(entry.path)) {
      digestIssues.push(`${entry.path}: missing`);
      return;
    }
    const actual = sha256File(entry.path);
    if (actual !== entry.sha256) digestIssues.push(`${entry.path}: digest mismatch`);
  };
  checkDigest(specManifest.spec_document);
  for (const schema of specManifest.schemas ?? []) checkDigest(schema);

  const cleanRoomSamples = readJson('fixtures/p7/interop/clean-room/acceptance-samples.json');
  const cleanRoomProviderModule = await import(
    new URL('./interop/clean-room/provider.mjs', import.meta.url).href
  );
  const cleanRoomConformance = await runProviderConformance({
    manifest: cleanRoomProviderModule.manifest,
    provider: cleanRoomProviderModule.provider,
    samples: cleanRoomSamples,
  });
  const cleanRoomCertification = exists('fixtures/p7/interop/clean-room/certification.json')
    ? readJson('fixtures/p7/interop/clean-room/certification.json')
    : null;
  const cleanRoomCertificationVerification = cleanRoomCertification
    ? verifyProviderCertification(cleanRoomCertification, {
        samples: cleanRoomSamples,
        requireCertified: true,
      })
    : null;
  const ok =
    referenceChild.ok &&
    cleanRoomChild.ok &&
    reference?.ok === true &&
    reference?.passed === 20 &&
    cleanRoom?.ok === true &&
    cleanRoom?.pack_cases?.passed === 20 &&
    cleanRoom?.runtime_cases?.passed === 6 &&
    digestIssues.length === 0 &&
    cleanRoomConformance.ok === true &&
    cleanRoomCertificationVerification?.ok === true &&
    /not an external/i.test(cleanRoom?.authorship ?? '');
  report.sections.interop = {
    ok,
    reference: reference
      ? { passed: reference.passed, total: reference.total, digest_issues: reference.case_digest_issues }
      : null,
    clean_room: cleanRoom
      ? {
          authorship: cleanRoom.authorship,
          pack_cases: cleanRoom.pack_cases,
          runtime_cases: cleanRoom.runtime_cases,
          implemented: cleanRoom.implemented,
          not_implemented: cleanRoom.not_implemented,
        }
      : null,
    spec_manifest: {
      spec_version: specManifest.spec_version,
      schemas: specManifest.schemas?.length ?? 0,
      digest_issues: digestIssues,
    },
    clean_room_conformance: {
      passed: cleanRoomConformance.passed,
      total: cleanRoomConformance.total,
      ok: cleanRoomConformance.ok,
    },
    clean_room_certification_verification: cleanRoomCertificationVerification,
    external_evidence: false,
    limitation: 'Assay-authored clean-room implementation; no external team has participated.',
  };
  steps.push({ id: 'interop', ok });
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
  const canonicalVerification = runChild('benchmark-verify', [
    'fixtures/p7/benchmark/verify-report.mjs',
    '--report',
    'fixtures/p7/benchmark/report.json',
  ]);
  const linuxVerification = runChild('benchmark-verify-linux', [
    'fixtures/p7/benchmark/verify-report.mjs',
    '--report',
    'fixtures/p7/benchmark/report-linux.json',
  ]);
  const isWindows = process.platform === 'win32';
  let realChild = {
    id: 'benchmark-real',
    ok: true,
    skipped: true,
    reason: 'P4 real samples depend on the Windows host Python venv recorded in their Pack snapshots.',
  };
  let realBenchmark = null;
  if (isWindows) {
    realChild = runChild('benchmark-real', ['fixtures/p7/benchmark/run-real-samples.mjs']);
    try {
      realBenchmark = readJson('fixtures/p7/benchmark/real-report.json');
    } catch {
      realBenchmark = null;
    }
  }
  const realOk =
    !isWindows ||
    (realChild.ok &&
      realBenchmark !== null &&
      realBenchmark.ok === true &&
      realBenchmark.counts.total === 3 &&
      realBenchmark.metrics.expected_match_rate.value === 1 &&
      realBenchmark.metrics.false_allow_rate.value === 0);
  const ok =
    child.ok &&
    canonicalVerification.ok &&
    linuxVerification.ok &&
    realOk &&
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
    report_verification: {
      canonical: canonicalVerification,
      linux: linuxVerification,
    },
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
    real: {
      child: realChild,
      report: realBenchmark
        ? {
            benchmark_version: realBenchmark.benchmark_version,
            sample_set_version: realBenchmark.sample_set_version,
            counts: realBenchmark.counts,
            origins: realBenchmark.origins,
            metrics: realBenchmark.metrics,
            samples: realBenchmark.samples.map((item) => ({
              id: item.id,
              expected: item.expected,
              actual: item.actual,
              match: item.match,
              status: item.status,
            })),
            limitations: realBenchmark.limitations,
            environment: realBenchmark.environment,
          }
        : null,
    },
    real_sample_policy:
      'Synthetic 130-sample public benchmark + 3 real itsdangerous samples (Windows host only). Real samples are a separate supplement; they are not a hidden split, not cross-provider coverage, and not an independent external reproduction.',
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
/* 5b. Retention measurement kit (synthetic data only)                 */
/* ------------------------------------------------------------------ */
if (!only || only === 'users') {
  const child = runChild('users-retention', ['fixtures/p7/users/retention.mjs']);
  let retention = null;
  try {
    retention = readJson('fixtures/p7/users/retention-report.json');
  } catch {
    retention = null;
  }
  const ok =
    child.ok &&
    retention !== null &&
    retention.enrolled === 5 &&
    retention.threshold_met === true &&
    retention.real_cohort === false &&
    retention.dod_evidence?.satisfies_real_user_retention === false;
  report.sections.users = {
    ok,
    child,
    cohort_id: retention?.cohort_id ?? null,
    origin: retention?.origin ?? null,
    enrolled: retention?.enrolled ?? null,
    retained: retention?.retained ?? null,
    retention_ratio: retention?.retention_ratio ?? null,
    threshold_met: retention?.threshold_met ?? null,
    real_cohort: retention?.real_cohort ?? null,
    satisfies_real_user_retention: retention?.dod_evidence?.satisfies_real_user_retention ?? null,
    limitation:
      'The bundled cohort is synthetic. The tool computes retention correctly, but DoD #4 still requires a real 5-user / 4-week cohort.',
  };
  steps.push({ id: 'users', ok });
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
  const decisionFile = 'doc/P7_阶段出口决定.md';
  const decision = exists(decisionFile) ? readFileSync(path.join(repo, decisionFile), 'utf8') : '';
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
  if (!acceptance.includes('范围例外')) issues.push('acceptance record must state the scope exception');
  if (!acceptance.includes('阶段出口')) issues.push('acceptance record must state the stage exit status');
  if (!acceptance.includes('external')) issues.push('acceptance record must enumerate external evidence gaps');
  if (decision.length === 0) issues.push(`${decisionFile} is missing`);
  if (!decision.includes('范围例外')) issues.push('decision record must state the scope exception');
  if (!decision.includes('不得')) issues.push('decision record must state the prohibited claims');
  if (!/范围例外/.test(readme)) issues.push('README must state the P7 scope exception closure');
  if (/完整项目已完成|外部互操作已验证|已生产可用|生产可用已验证/.test(readme)) {
    issues.push('README contains a prohibited completion/production claim');
  }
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
const fullRun = only === null;

const dod = [
  {
    id: 1,
    requirement: '规范可独立实现（外部团队仅读规范通过公开一致性测试集）',
    status: 'accepted_scope_exception',
    local_evidence:
      'doc/P7_Pack规范_v1.0.md (1.0.0-rc.1) + spec-manifest + 20 Pack cases + 6 runtime cases + Assay clean-room implementation (20/20 + 6/6)',
    gap: 'no external team has read the specification and implemented against it; project owner accepted this as a scope exception on 2026-12-14',
  },
  {
    id: 2,
    requirement: '第三方可扩展（至少一个非 Assay 团队 Provider 通过认证并在基准上有数字）',
    status: 'accepted_scope_exception',
    local_evidence:
      'reference Provider and clean-room Provider each certified 13/13 (external_party=false) + certification intake verifier + submission template',
    gap: 'no non-Assay team Provider has been certified; project owner accepted this as a scope exception on 2026-12-14',
  },
  {
    id: 3,
    requirement: '基准可复现（误放率、误拒率、UNKNOWN 率、跨宿主一致性附环境与版本）',
    status: sectionOk('benchmark') ? 'met_local' : 'failed',
    local_evidence:
      'fixtures/p7/benchmark/report.json + report-linux.json, both verified by fixtures/p7/benchmark/verify-report.mjs against the frozen manifest; plus 3 real itsdangerous samples on the Windows host (3/3 expected match, host-dependent)',
    gap: 'independent external-environment reproduction is still pending; two self-built environments and 3 host-dependent real samples are not an independent reproduction',
  },
  {
    id: 4,
    requirement: '真实用户留存（5 名目标用户连续 4 周，第 5 周仍主动使用 ≥60%）',
    status: 'accepted_scope_exception',
    local_evidence:
      'fixtures/p7/users/retention.mjs computes the frozen definition; synthetic demo cohort 4/5, explicitly marked non-real',
    gap: 'no real 5-user / 4-week cohort; project owner accepted this as a scope exception on 2026-12-14',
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

const residualExternalGaps = [
  'external_interop: no external team has implemented the RC.1 specification',
  'external_third_party_provider: no non-Assay Provider has been certified',
  'real_user_retention: no 5-user / 4-week retention evidence',
  'independent_external_reproduction: only Windows and Linux self-built environments plus 3 host-dependent real samples are recorded',
  'independent_security_spec_audit: not performed',
];

report.dod = dod;
report.steps = steps;
report.selected = selected;
report.scope_exception = {
  approved: true,
  approved_by: 'Project owner Mr.Li (session instruction, 2026-12-14)',
  recorded_by: 'Claude Code (AI agent)',
  decision_record: 'doc/P7_阶段出口决定.md',
  items: [
    'DoD #1 external interop team',
    'DoD #2 non-Assay third-party Provider',
    'DoD #4 real-user retention cohort',
  ],
  note: 'Scope exception closure is not evidence that the external verification happened.',
};
report.summary = {
  local_deliverables_ok: localDeliverablesOk,
  spec_rc_ok: sectionOk('spec'),
  sdk_ok: sectionOk('sdk'),
  provider_reference_ok: sectionOk('provider'),
  interop_kit_ok: sectionOk('interop'),
  benchmark_ok: sectionOk('benchmark'),
  red_lines_ok: sectionOk('red_lines'),
  retention_kit_ok: sectionOk('users'),
  pack_library_ok: sectionOk('pack_library'),
  downstream_ok: sectionOk('downstream'),
  docs_ok: sectionOk('docs'),
  external_interop: false,
  external_third_party_provider: false,
  real_user_retention: false,
  stage_exit_ready: fullRun && localDeliverablesOk,
  stage_exit_status: fullRun && localDeliverablesOk ? 'closed_with_scope_exceptions' : 'not_evaluated',
  blocking_gaps: [],
  residual_external_gaps: residualExternalGaps,
  scope_exception_granted: true,
  complete_project_claim: false,
  claim:
    'P7 阶段出口按项目所有者批准的范围例外关闭；仍是功能齐全、具备公开规范候选与可复现基准的工具，不是完整项目，也不是生产可用。',
};

report.ok = localDeliverablesOk;
await mkdir(here, { recursive: true });
await writeFile(path.join(here, 'dod-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({
    ok: report.ok,
    sections: Object.fromEntries(Object.entries(report.sections).map(([key, value]) => [key, value.ok])),
    stage_exit_ready: report.summary.stage_exit_ready,
    stage_exit_status: report.summary.stage_exit_status,
    scope_exception_granted: report.summary.scope_exception_granted,
    residual_external_gaps: residualExternalGaps,
  })}\n`,
);
if (!report.ok) process.exitCode = 1;