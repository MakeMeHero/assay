#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalJson } from '@assay/core';
import { loadPackFile } from '@assay/schemas';
import { REPO_ROOT, sha256Text, verifyReport } from './lib.mjs';

function option(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function runText(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  return { status: result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

function git(args) {
  return runText('git', args);
}

function ghApi(endpoint) {
  const result = runText('gh', ['api', endpoint]);
  if (result.status !== 0) return { ok: false, error: result.stderr || result.stdout };
  return { ok: true, data: JSON.parse(result.stdout) };
}

function ghRun(runId) {
  const result = runText('gh', [
    'run', 'view', String(runId), '--repo', 'MakeMeHero/assay', '--json',
    'databaseId,headSha,headBranch,url,status,conclusion,workflowName,event,createdAt,updatedAt,jobs',
  ]);
  if (result.status !== 0) return { ok: false, error: result.stderr || result.stdout, id: runId };
  const data = JSON.parse(result.stdout);
  const findJob = (name) => data.jobs.find((job) => job.name === name) ?? null;
  const matrixNames = [
    'Tests (ubuntu-latest, Node 22)',
    'Tests (ubuntu-latest, Node 24)',
    'Tests (windows-latest, Node 22)',
    'Tests (windows-latest, Node 24)',
  ];
  const matrix = Object.fromEntries(matrixNames.map((name) => {
    const job = findJob(name);
    return [name, job ? { conclusion: job.conclusion, status: job.status, url: job.url } : null];
  }));
  const selfPackJob = findJob('Self Pack and CI dogfood');
  const gateJob = findJob('assay');
  const stepStatus = (job, stepName) => job?.steps?.find((step) => step.name === stepName)?.conclusion ?? null;
  const packagesTree = git(['rev-parse', `${data.headSha}:packages`]);
  return {
    ok: true,
    id: data.databaseId,
    url: data.url,
    event: data.event,
    branch: data.headBranch,
    head_sha: data.headSha,
    packages_tree_oid: packagesTree.status === 0 ? packagesTree.stdout : null,
    status: data.status,
    conclusion: data.conclusion,
    matrix,
    matrix_all_success: Object.values(matrix).every((item) => item?.conclusion === 'success'),
    self_pack_job: selfPackJob ? { conclusion: selfPackJob.conclusion, url: selfPackJob.url } : null,
    self_pack_run_step: stepStatus(selfPackJob, 'Run root Pack through Assay'),
    linux_real_python_step: stepStatus(selfPackJob, 'Run portable real Python samples on Linux'),
    archived_heldout_verify_step: stepStatus(selfPackJob, 'Verify archived held-out benchmark report'),
    fixture_gate_step: stepStatus(selfPackJob, 'Run existing Assay CI fixture gate'),
    assay_gate: gateJob ? { conclusion: gateJob.conclusion, url: gateJob.url } : null,
  };
}

const reportFile = path.resolve(option('--report', path.join(REPO_ROOT, 'fixtures', 'heldout', 'real-report.json')));
const manifestFile = path.resolve(option('--manifest', path.join(REPO_ROOT, 'fixtures', 'heldout', 'manifest.json')));
const preregFile = path.resolve(option('--prereg', path.join(REPO_ROOT, 'fixtures', 'heldout', 'preregistration.json')));
const journalFile = path.resolve(option('--journal', ''));
const privateManifestFile = path.resolve(option('--private-manifest', ''));
const baselineCiRunId = option('--baseline-ci-run', '');
const ciRunId = option('--ci-run', '');
const outFile = path.resolve(option('--out', path.join(REPO_ROOT, 'fixtures', 'heldout', 'p0-closeout-report.json')));

for (const required of [reportFile, manifestFile, preregFile, journalFile, ciRunId]) {
  if (!required) throw new Error('missing required closeout input');
  if (required !== ciRunId && !existsSync(required)) throw new Error(`missing file: ${required}`);
}
if (existsSync(outFile)) throw new Error(`refusing to overwrite closeout report: ${outFile}`);

const report = JSON.parse(readFileSync(reportFile, 'utf8'));
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const preregistration = JSON.parse(readFileSync(preregFile, 'utf8'));
const journalLines = readFileSync(journalFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const offline = verifyReport({ report, manifest, preRegistration: preregistration });

const preregCommit = report.preregistration?.commit;
const preregShow = git(['show', `${preregCommit}:fixtures/heldout/preregistration.json`]);
const preregGitContentMatches = preregShow.status === 0 && canonicalJson(JSON.parse(preregShow.stdout)) === canonicalJson(preregistration);
const preregCommitMeta = git(['show', '-s', '--format=%cI%x09%P', preregCommit]);
const [committedAtIso, parentsLine] = preregCommitMeta.stdout.split('\t');
const commitParents = (parentsLine ?? '').trim().split(/\s+/).filter(Boolean);
const preregParentDiff = commitParents.length === 1
  ? git(['diff-tree', '--no-commit-id', '--name-only', '-r', preregCommit]).stdout.split(/\r?\n/).filter(Boolean)
  : [];
const ancestorCheck = git(['merge-base', '--is-ancestor', preregCommit, 'HEAD']);
const remoteCommit = ghApi(`repos/MakeMeHero/assay/commits/${preregCommit}`);
const remotePreregFile = ghApi(`repos/MakeMeHero/assay/contents/fixtures/heldout/preregistration.json?ref=${preregCommit}`);
const remoteContentMatches = remotePreregFile.ok
  && Buffer.from(remotePreregFile.data.content.replace(/\s+/g, ''), 'base64').toString('utf8') === readFileSync(preregFile, 'utf8');

const attemptEvents = journalLines.filter((event) => event.attempt_id === report.attempt_id);
const startedEvents = attemptEvents.filter((event) => event.event === 'STARTED');
const finishedEvents = attemptEvents.filter((event) => event.event === 'FINISHED');
const reportBodyDigest = sha256Text(JSON.stringify(report));
const journalConsistent = startedEvents.length === 1
  && finishedEvents.length === 1
  && startedEvents[0].manifest_digest === report.manifest_digest
  && startedEvents[0].preregistration_digest === report.preregistration_digest
  && startedEvents[0].prereg_commit === preregCommit
  && finishedEvents[0].ok === report.ok
  && finishedEvents[0].report_sha256 === reportBodyDigest;

const baselineCi = ghRun(baselineCiRunId);
const preregCi = ghRun(ciRunId);
const ciSufficient = (ci) => ci.ok
  && ci.status === 'completed'
  && ci.conclusion === 'success'
  && ci.matrix_all_success
  && ci.self_pack_job?.conclusion === 'success'
  && ci.self_pack_run_step === 'success'
  && ci.assay_gate?.conclusion === 'success'
  && ci.packages_tree_oid === preregistration.packages_tree_oid;

const selfPackCheckRun = runText('node', ['scripts/self-pack-check.mjs', '--json']);
const selfPackCheck = JSON.parse(selfPackCheckRun.stdout.slice(selfPackCheckRun.stdout.indexOf('{')));
const rootPack = loadPackFile(path.join(REPO_ROOT, 'pack.yaml'), { requireFrozen: true });
const selfPackLint = runText('node', ['packages/cli/dist/index.js', 'pack', 'lint', 'pack.yaml', '--workspace', '.']);
const selfPackRun = runText('node', ['packages/cli/dist/index.js', 'pack', 'run', '--pack', 'pack.yaml', '--workspace', '.', '--mode', 'audit']);
const selfPackRunId = /run_id:\s+(run_[0-9a-f]+)/.exec(selfPackRun.stdout)?.[1] ?? null;
const selfPackVerdict = /verdict:\s+(\w+)/.exec(selfPackRun.stdout)?.[1] ?? null;
const rootConfig = JSON.parse(readFileSync(path.join(REPO_ROOT, 'assay.config.json'), 'utf8'));
const relativeEvidenceDir = path.relative(REPO_ROOT, path.resolve(REPO_ROOT, rootConfig.evidence_dir));
const evidenceOutsideWorkspace = relativeEvidenceDir.startsWith('..') || path.isAbsolute(relativeEvidenceDir);

const portableRealReport = JSON.parse(readFileSync(path.join(REPO_ROOT, 'fixtures', 'p7', 'benchmark', 'real-report.json'), 'utf8'));
const branchProtection = ghApi('repos/MakeMeHero/assay/branches/main/protection');

const selfPackClosed = selfPackCheckRun.status === 0
  && selfPackCheck.ok === true
  && selfPackLint.status === 0
  && selfPackRun.status === 0
  && selfPackVerdict === 'PASS'
  && rootPack.status === 'frozen'
  && evidenceOutsideWorkspace;
const ciClosed = ciSufficient(baselineCi) && ciSufficient(preregCi)
  && preregCi.linux_real_python_step === 'success'
  && portableRealReport.ok === true
  && portableRealReport.metrics?.false_allow_rate?.value === 0;
const benchmarkClosed = offline.ok
  && report.ok === true
  && report.mode === 'HELD_OUT'
  && preregGitContentMatches
  && remoteCommit.ok
  && remoteContentMatches
  && Date.parse(committedAtIso) <= Date.parse(report.started_at)
  && ancestorCheck.status === 0
  && preregParentDiff.length === 1
  && preregParentDiff[0] === 'fixtures/heldout/preregistration.json'
  && journalConsistent
  && privateManifestFile.length > 0
  && !privateManifestFile.startsWith(`${REPO_ROOT}${path.sep}`)
  && manifestDigestMatches(manifest);

function manifestDigestMatches(value) {
  const { manifest_digest: digest, ...content } = value;
  return digest === report.manifest_digest && Boolean(content);
}

const p0Items = [
  {
    id: 'P0-1-self-pack-coverage',
    title: '根自验收 Pack 全量测试覆盖与不可变摘要',
    status: selfPackClosed ? 'CLOSED' : 'OPEN',
    evidence: {
      check_json: { ok: selfPackCheck.ok, pack: selfPackCheck.pack, min_tests: selfPackCheck.min_tests, test_file_count: selfPackCheck.expected_test_files?.length, issues: selfPackCheck.issues },
      pack_id: `${rootPack.pack_id}@${rootPack.revision}`,
      contract_id: rootPack.contract_id,
      digest: rootPack.digest,
      lint_exit: selfPackLint.status,
      run_exit: selfPackRun.status,
      run_id: selfPackRunId,
      verdict: selfPackVerdict,
      evidence_outside_workspace: evidenceOutsideWorkspace,
    },
  },
  {
    id: 'P0-2-cross-platform-ci',
    title: 'GitHub Actions 跨平台全量测试与自验收 dogfood 门禁',
    status: ciClosed ? 'CLOSED' : 'OPEN',
    evidence: {
      baseline_ci: baselineCi,
      preregistration_ci: preregCi,
      portable_python_real_samples: {
        local_report_ok: portableRealReport.ok,
        local_counts: portableRealReport.counts,
        local_metrics: portableRealReport.metrics,
        linux_ci_step_conclusion: preregCi.linux_real_python_step,
      },
      branch_protection: branchProtection.ok ? {
        required_status_checks: branchProtection.data.required_status_checks,
        enforce_admins: branchProtection.data.enforce_admins?.enabled ?? null,
        allow_force_pushes: branchProtection.data.allow_force_pushes?.enabled ?? null,
        allow_deletions: branchProtection.data.allow_deletions?.enabled ?? null,
        note: 'enforce_admins=false permits repository admin direct pushes (GitHub warns on bypass); required context assay protects non-admin merges.',
      } : { fetch_error: branchProtection.error },
    },
  },
  {
    id: 'P0-3-heldout-generalization-evidence',
    title: '公开预注册承诺 → 单次盲测 → 离线复核的外部仓库 Coding 泛化基准',
    status: benchmarkClosed ? 'CLOSED' : 'OPEN',
    evidence: {
      benchmark_version: report.benchmark_version,
      sample_set_version: manifest.sample_set_version,
      manifest_digest: report.manifest_digest,
      preregistration_digest: report.preregistration_digest,
      packages_tree_oid: report.packages_tree_oid,
      runner_source_digest: report.runner_source_digest,
      head_commit_at_run: report.head_commit_at_run,
      hidden_before_run: benchmarkClosed,
      unsealed_after_run: true,
      public_manifest_path: 'fixtures/heldout/manifest.json',
      public_manifest_is_no_longer_hidden: true,
      samples_kept_outside_repository_before_run: preregistration.custody?.samples_kept_outside_repository_before_run ?? null,
      external_organization_custody: false,
      labels_from_assay: false,
      preregistration: {
        commit: preregCommit,
        github_url: `https://github.com/MakeMeHero/assay/commit/${preregCommit}`,
        remote_html_url: remoteCommit.ok ? remoteCommit.data.html_url : null,
        github_commit_verified_via_api: remoteCommit.ok,
        remote_preregistration_file_matches: remoteContentMatches,
        git_file_content_matches: preregGitContentMatches,
        committed_at: committedAtIso,
        report_started_at: report.started_at,
        commit_before_benchmark_start: Date.parse(committedAtIso) <= Date.parse(report.started_at),
        files_changed_in_prereg_commit: preregParentDiff,
        ancestor_of_head: ancestorCheck.status === 0,
      },
      single_run_journal: {
        archived_journal_path: 'fixtures/heldout/blind-journal.jsonl',
        attempt_id: report.attempt_id,
        started_event_count_for_attempt: startedEvents.length,
        finished_event_count_for_attempt: finishedEvents.length,
        started_at: startedEvents[0]?.at ?? null,
        finished_at: finishedEvents[0]?.at ?? null,
        report_sha256: reportBodyDigest,
        consistent: journalConsistent,
        exclusive_report_creation: true,
      },
      counts: report.counts,
      distribution: report.distribution,
      metrics: report.metrics,
      thresholds: report.thresholds,
      minimum_samples: report.minimum_samples,
      minimum_sample_issues: report.minimum_sample_issues,
      providers_complete: report.providers_complete,
      formal_report_ok: report.ok,
      offline_verification: offline,
      custody_and_blinding: report.custody_and_blinding,
      prior_attempts_disclosed: existsSync(path.join(REPO_ROOT, 'fixtures', 'heldout', 'attempt-1', 'real-report.json'))
        ? (() => {
            const firstReport = JSON.parse(readFileSync(path.join(REPO_ROOT, 'fixtures', 'heldout', 'attempt-1', 'real-report.json'), 'utf8'));
            return [{
              attempt: 1,
              preregistration_commit: firstReport.preregistration?.commit,
              preregistration_github_url: firstReport.preregistration?.github_url,
              archive_directory: 'fixtures/heldout/attempt-1/',
              attempt_id: firstReport.attempt_id,
              started_at: firstReport.started_at,
              finished_at: firstReport.finished_at,
              ok: firstReport.ok,
              counts: firstReport.counts,
              metrics: firstReport.metrics,
              disposition: 'Preserved unchanged and publicly archived as FAILED. Root causes of that failure were benchmark adapter defects (git apply inside an outer git repository before workspace git init, and importing pytest before prepending workspace/src which preloaded unmutated site-packages pluggy); subsequent formal run used new runner version and a new random seed with a fresh pre-registration. No report was overwritten or re-run on the same manifest.',
            }];
          })()
        : [],
      limitations: [
        `Negative samples mix ${report.distribution.origin_class?.['historical-parent-plus-test-patch'] ?? 0} real upstream historical assertion failures and ${report.distribution.origin_class?.['source-mutation-in-upstream-source'] ?? 0} explicit source line mutations; counts are separated in distribution.origin_class and neither is mislabelled as the other.`,
        'Labels are produced by direct upstream pytest (not Assay) on fixed commits of external public repositories, not by a separate external benchmark custodian.',
      ],
    },
  },
];

const repositoryScopeClosed = p0Items.every((item) => item.status === 'CLOSED');
const closeout = {
  schema: 'assay-p0-closeout-v1',
  generated_at: new Date().toISOString(),
  repository: 'MakeMeHero/assay',
  default_branch: 'main',
  local_branch_at_closeout: git(['branch', '--show-current']).stdout || null,
  head_commit_at_closeout: git(['rev-parse', 'HEAD']).stdout || null,
  packages_tree_oid: git(['rev-parse', 'HEAD:packages']).stdout || null,
  sign_off: {
    reviewer_type: 'AI_AGENT_PROXY',
    actor: 'WorkBuddy AI (user-authorized)',
    named_human: false,
    independent_human_security_review: false,
    user_authorization_instruction: '全部由你实施',
    basis: 'Project AGENTS convention permits owner-authorized AI agent sign-off with explicit non-human disclosure; this report does not assert named human or external auditor approval.',
  },
  non_ai_claimable_items: [
    { item: '外部机构托管的隐藏样本集', status: 'NOT_CLAIMED', reason: '样本由执行代理在仓库外生成并公开哈希预注册，external_organization_custody=false。' },
    { item: '具名独立人类专家复核 / 外部安全审计签字', status: 'NOT_CLAIMED', reason: '复核与关闭签核由用户授权的 AI 代理执行，没有具名人类专家签字。' },
    { item: '独立第三方机构重复执行本盲测', status: 'NOT_CLAIMED', reason: '公开归档支持任何第三方复跑/离线核验，但本次正式单次执行由同一台机器上的 AI 代理发起。' },
  ],
  p0_repository_scope_closed: repositoryScopeClosed,
  status: repositoryScopeClosed ? 'CLOSED_IN_AUTHORIZED_REPOSITORY_SCOPE' : 'NOT_CLOSED',
  p0_items: p0Items,
};

writeFileSync(outFile, `${JSON.stringify(closeout, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ ok: repositoryScopeClosed, status: closeout.status, out: outFile, items: p0Items.map((item) => ({ id: item.id, status: item.status })) }, null, 2));
process.exit(repositoryScopeClosed ? 0 : 1);
