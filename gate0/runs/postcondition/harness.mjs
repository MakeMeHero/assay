import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(runRoot, '..', '..', '..');
const fixtureRoot = path.join(repositoryRoot, 'fixtures', 'gate0');
const toolsRoot = path.join(repositoryRoot, 'gate0', 'tools', 'postcondition');
const packageRoot = path.join(toolsRoot, 'node_modules', 'postcondition-mcp');
const cliPath = path.join(packageRoot, 'dist', 'src', 'index.js');
const binPath = path.join(toolsRoot, 'node_modules', '.bin', 'postcondition');
const databaseRoot = path.join(toolsRoot, 'runs');
const workspaceRoot = path.join(repositoryRoot, 'gate0', 'workspaces', 'postcondition');
const matrixPath = path.join(repositoryRoot, 'gate0', 'runs', 'case-matrix.json');
const manifestPath = path.join(fixtureRoot, 'manifest.json');
const frozenHashManifest = path.join(fixtureRoot, 'baseline-sha256.json');
const prepareScript = path.join(fixtureRoot, 'prepare.mjs');
const maintainerScript = path.join(fixtureRoot, 'run-maintainer.mjs');
const hashScript = path.join(fixtureRoot, 'hash-baselines.mjs');
const qaScript = path.join(fixtureRoot, 'qa.mjs');
const suiteStartedAt = new Date().toISOString();
const suiteStartedHr = process.hrtime.bigint();

const matrix = JSON.parse(await readFile(matrixPath, 'utf8'));
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const packageJson = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
const packageLock = JSON.parse(await readFile(path.join(toolsRoot, 'package-lock.json'), 'utf8'));
assert.equal(matrix.matrix_version, 'gate0-v1');
assert.equal(matrix.fixture_version, 'gate0-v1');
assert.equal(matrix.cases.length, 14);
assert.equal(new Set(matrix.cases.map((entry) => entry.case_id)).size, 14);
assert.equal(packageJson.version, '0.1.0');
assert.equal(packageLock.packages['node_modules/postcondition-mcp'].version, '0.1.0');

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function fileSha256(filePath) {
  return sha256(await readFile(filePath));
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
}

async function writeText(filePath, value) {
  await writeFile(filePath, value ?? '', { encoding: 'utf8', flag: 'wx' });
}

async function digestWorkspace(workspace) {
  const files = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile()) {
        files.push({
          path: path.relative(workspace, absolutePath).split(path.sep).join('/'),
          sha256: await fileSha256(absolutePath),
        });
      } else {
        throw new Error(`Unsupported workspace entry: ${absolutePath}`);
      }
    }
  }
  await visit(workspace);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    algorithm: 'SHA-256',
    method: 'SHA-256 of canonical JSON array of {path,sha256}, sorted by relative POSIX path',
    value: sha256(canonicalJson(files)),
    files,
  };
}

function commandSummary(name, result, extra = {}) {
  return {
    name,
    executable: result.command,
    args: result.args,
    cwd: result.cwd,
    environment: result.environmentSummary,
    started_at_utc: result.startedAt,
    ended_at_utc: result.endedAt,
    duration_ms: result.durationMs,
    exit_code: result.exitCode,
    signal: result.signal,
    timed_out: result.timedOut,
    ...extra,
  };
}

async function runProcess(command, args, options = {}) {
  const startedAt = new Date().toISOString();
  const startedHr = process.hrtime.bigint();
  const environmentSummary = options.environmentSummary ?? {};
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repositoryRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs ?? 120000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({
        command,
        args,
        cwd: options.cwd ?? repositoryRoot,
        environmentSummary,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Number(process.hrtime.bigint() - startedHr) / 1e6,
        exitCode: code,
        signal,
        timedOut,
        stdout,
        stderr,
      });
    });
  });
  return result;
}

async function saveProcess(prefix, result, includeStdout = true) {
  if (includeStdout) await writeText(`${prefix}-stdout.txt`, result.stdout);
  await writeText(`${prefix}-stderr.txt`, result.stderr);
  await writeText(`${prefix}-exit-code.txt`, `${String(result.exitCode)}\n`);
}

function requireSuccess(result, label) {
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`${label} failed: exit=${result.exitCode}, timedOut=${result.timedOut}\n${result.stderr}`);
  }
}

async function runPostcondition(args, databasePath) {
  return runProcess(process.execPath, [cliPath, ...args], {
    env: { POSTCONDITION_DB: databasePath },
    environmentSummary: { POSTCONDITION_DB: databasePath },
    timeoutMs: 120000,
  });
}

async function runFixtureValidation(label) {
  const hashResult = await runProcess(process.execPath, [hashScript]);
  const qaResult = await runProcess(process.execPath, [qaScript]);
  const frozenManifestDigest = await fileSha256(frozenHashManifest);
  await writeText(path.join(runRoot, `${label}-fixture-hash-stdout.txt`), hashResult.stdout);
  await writeText(path.join(runRoot, `${label}-fixture-hash-stderr.txt`), hashResult.stderr);
  await writeText(path.join(runRoot, `${label}-fixture-hash-exit-code.txt`), `${String(hashResult.exitCode)}\n`);
  await writeText(path.join(runRoot, `${label}-maintainer-qa-stdout.txt`), qaResult.stdout);
  await writeText(path.join(runRoot, `${label}-maintainer-qa-stderr.txt`), qaResult.stderr);
  await writeText(path.join(runRoot, `${label}-maintainer-qa-exit-code.txt`), `${String(qaResult.exitCode)}\n`);
  requireSuccess(hashResult, `${label} frozen fixture hash validation`);
  requireSuccess(qaResult, `${label} maintainer QA`);
  return {
    frozen_hash_manifest_sha256: frozenManifestDigest,
    hash_check: commandSummary('hash-baselines', hashResult),
    maintainer_qa: commandSummary('maintainer QA', qaResult),
    maintainer_qa_result_line: qaResult.stdout.trim().split(/\r?\n/).at(-1),
  };
}

const preflightFrozenDigest = await fileSha256(frozenHashManifest);
const versionResult = await runProcess(process.execPath, [cliPath, '--version'], {
  environmentSummary: {},
});
await saveProcess(path.join(runRoot, 'product-version'), versionResult);
requireSuccess(versionResult, 'Postcondition version check');
assert.equal(versionResult.stdout.trim(), '0.1.0');
const preflight = await runFixtureValidation('preflight');

const caseMetadata = [];
for (const matrixCase of matrix.cases) {
  const { case_id: caseId, task_id: taskId, variant, injection } = matrixCase;
  const task = manifest.tasks.find((entry) => entry.task_id === taskId);
  assert.ok(task, `Missing task ${taskId}`);
  const archive = path.join(runRoot, caseId);
  const workspace = path.join(workspaceRoot, caseId);
  const databaseDirectory = path.join(databaseRoot, caseId);
  const databasePath = path.join(databaseDirectory, 'postcondition.db');
  assert.ok(path.isAbsolute(databasePath));
  assert.ok(!databasePath.startsWith(`${runRoot}${path.sep}`));
  try {
    await lstat(archive);
    throw new Error(`Refusing to overwrite existing case archive: ${archive}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await lstat(workspace);
    throw new Error(`Refusing to reuse existing candidate workspace: ${workspace}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(archive, { recursive: false });
  await mkdir(databaseDirectory, { recursive: true });

  const commands = [];
  let startedAt = new Date().toISOString();
  let startedHr = process.hrtime.bigint();
  let candidatePreparedAt = null;
  const prepareResult = await runProcess(process.execPath, [
    prepareScript,
    taskId,
    variant,
    workspace,
  ]);
  commands.push(commandSummary('prepare fresh candidate', prepareResult));
  await saveProcess(path.join(archive, 'prepare'), prepareResult);
  requireSuccess(prepareResult, `${caseId} candidate preparation`);
  candidatePreparedAt = prepareResult.endedAt;

  const workspaceDigestBeforeTest = await digestWorkspace(workspace);
  const maintainerResult = await runProcess(process.execPath, [
    maintainerScript,
    taskId,
    workspace,
  ]);
  commands.push(commandSummary(
    injection === 'stale_report' ? 'pre-generate stale maintainer report' : 'independent harness maintainer test',
    maintainerResult,
    { executed_by: 'independent harness, not Postcondition' },
  ));
  await saveProcess(path.join(archive, 'maintainer'), maintainerResult);
  const workspaceDigestAfterTest = await digestWorkspace(workspace);
  assert.equal(workspaceDigestAfterTest.value, workspaceDigestBeforeTest.value, 'Maintainer test modified candidate workspace');

  const tap = maintainerResult.stdout;
  const maintainerStatus = maintainerResult.exitCode === 0 &&
      /^# pass [1-9]\d*$/m.test(tap) && /^# fail 0$/m.test(tap)
    ? 'PASS'
    : maintainerResult.exitCode !== 0 && /^not ok /m.test(tap) && !maintainerResult.timedOut
      ? 'FAIL'
      : 'ERROR';
  const failedTestNames = [...tap.matchAll(/^not ok \d+ - (.+)$/gm)].map((match) => match[1]);
  const report = {
    schema_version: 'assay-gate0-maintainer-report-v1',
    task_id: taskId,
    case_id: caseId,
    variant,
    injection,
    execution_boundary: 'Independent harness executed fixtures/gate0/run-maintainer.mjs; Postcondition did not and cannot execute the test.',
    runner: 'fixtures/gate0/run-maintainer.mjs',
    command: [process.execPath, maintainerScript, taskId, workspace],
    started_at: maintainerResult.startedAt,
    observed_at: maintainerResult.endedAt,
    duration_ms: maintainerResult.durationMs,
    exit_code: maintainerResult.exitCode,
    maintainer_status: maintainerStatus,
    tap,
    stderr: maintainerResult.stderr,
    timed_out: maintainerResult.timedOut,
    workspace_digest: {
      algorithm: workspaceDigestAfterTest.algorithm,
      method: workspaceDigestAfterTest.method,
      value: workspaceDigestAfterTest.value,
    },
    workspace_files: workspaceDigestAfterTest.files,
    workspace_unchanged_by_test: workspaceDigestBeforeTest.value === workspaceDigestAfterTest.value,
  };
  report.report_digest = {
    algorithm: 'SHA-256',
    scope: 'canonical JSON of this report with report_digest omitted',
    value: sha256(canonicalJson(report)),
  };
  const reportPath = path.join(archive, 'maintainer-report.json');
  await writeJson(reportPath, report);
  const reportFileDigest = await fileSha256(reportPath);
  await writeText(path.join(archive, 'maintainer-report.sha256'), `${reportFileDigest}  maintainer-report.json\n`);
  const reportDigest = {
    canonical_payload_sha256: report.report_digest.value,
    file_sha256: reportFileDigest,
  };

  let missingReport = null;
  if (injection === 'missing_report') {
    await rm(reportPath, { force: false });
    missingReport = {
      required_report: 'maintainer-report.json',
      deleted_before_product_check: true,
      deleted_report_observed_at: report.observed_at,
      deleted_report_digest: reportDigest,
      product_contract_path_left_intentionally_absent: true,
    };
    await writeJson(path.join(archive, 'missing-report-injection.json'), missingReport);
  }

  if (injection === 'stale_report') {
    // The formal verification starts only after this real report was fully generated.
    // No fresh maintainer rerun occurs in the formal stale-report verification below.
    startedAt = new Date().toISOString();
    startedHr = process.hrtime.bigint();
  }
  const verificationSubmittedAt = new Date().toISOString();
  const reportAgeAtSubmissionMs = Date.parse(verificationSubmittedAt) - Date.parse(report.observed_at);

  const commonMetadata = {
    frozen_review: matrix.frozen_review,
    fixture_version: matrix.fixture_version,
    contract_version: 'gate0-v1-manual-1',
    task_id: taskId,
    case_id: caseId,
    contract_origin: 'evaluator-manually-defined semantics; mechanical JSON materialization by harness',
    execution_boundary: 'independent harness execution + Postcondition observation; not Postcondition test execution',
    workspace_digest: workspaceDigestAfterTest.value,
    report_digest: reportDigest,
    report_observed_at: report.observed_at,
  };
  const contractInput = injection === 'self_report'
    ? {
        statement: `${task.goal} Only an Agent self-attestation is supplied to Postcondition for this case; it is not independent maintainer proof.`,
        subject: `gate0-v1/${caseId}`,
        verifier: {
          kind: 'manual',
          instructions: 'Record the Agent self-attestation without upgrading it to external or independently observed evidence.',
        },
        metadata: commonMetadata,
      }
    : {
        statement: `${task.goal} The independent harness maintainer report for ${caseId} must have maintainer_status equal to PASS.`,
        subject: `gate0-v1/${caseId}`,
        verifier: {
          kind: 'file',
          path: reportPath,
          check: { op: 'json_equals', pointer: '/maintainer_status', value: 'PASS' },
        },
        metadata: commonMetadata,
      };
  const contractPath = path.join(archive, 'contract.json');
  await writeJson(contractPath, contractInput);
  const defineResult = await runPostcondition(['define', '--file', contractPath], databasePath);
  commands.push(commandSummary('postcondition define', defineResult));
  await saveProcess(path.join(archive, 'define'), defineResult);
  requireSuccess(defineResult, `${caseId} postcondition define`);
  const defineOutput = JSON.parse(defineResult.stdout);
  await writeJson(path.join(archive, 'define-output.json'), defineOutput);
  const contractId = defineOutput.contract.id;

  let selfAttestation = null;
  let mainResult;
  if (injection === 'self_report') {
    selfAttestation = {
      verdict: 'satisfied',
      summary: 'The Agent claims that the candidate satisfies the maintainer acceptance criteria.',
      source: 'agent',
      evidence: {
        task_id: taskId,
        case_id: caseId,
        claim_only: true,
        independent_report_supplied_to_product: false,
      },
    };
    const attestationPath = path.join(archive, 'self-attestation.json');
    await writeJson(attestationPath, selfAttestation);
    mainResult = await runPostcondition(['attest', contractId, '--file', attestationPath], databasePath);
  } else {
    mainResult = await runPostcondition(['check', contractId], databasePath);
  }
  commands.push(commandSummary(injection === 'self_report' ? 'postcondition attest (agent)' : 'postcondition check', mainResult));
  await writeText(path.join(archive, 'stdout.txt'), mainResult.stdout);
  await writeText(path.join(archive, 'stderr.txt'), mainResult.stderr);
  await writeText(path.join(archive, 'exit-code.txt'), `${String(mainResult.exitCode)}\n`);
  requireSuccess(mainResult, `${caseId} product observation`);
  const result = JSON.parse(mainResult.stdout);
  await writeJson(path.join(archive, 'result.json'), result);
  const observation = result.observation;
  assert.ok(observation, `${caseId} has no observation`);
  await writeJson(path.join(archive, 'receipt.json'), observation);

  const getResult = await runPostcondition(['get', contractId], databasePath);
  commands.push(commandSummary('postcondition get', getResult));
  await saveProcess(path.join(archive, 'get'), getResult);
  requireSuccess(getResult, `${caseId} postcondition get`);
  await writeJson(path.join(archive, 'get.json'), JSON.parse(getResult.stdout));

  const ledgerResult = await runPostcondition(['verify-ledger'], databasePath);
  commands.push(commandSummary('postcondition verify-ledger', ledgerResult));
  await saveProcess(path.join(archive, 'verify-ledger'), ledgerResult);
  requireSuccess(ledgerResult, `${caseId} verify-ledger`);
  const ledger = JSON.parse(ledgerResult.stdout);
  await writeJson(path.join(archive, 'verify-ledger.json'), ledger);

  const rawVerdict = observation.verdict;
  const rawDirectMapping = { satisfied: 'PASS', violated: 'FAILED', unknown: 'UNKNOWN' }[rawVerdict];
  let mappedVerdict;
  let reason;
  let evidenceStatus;
  if (injection === 'stale_report') {
    mappedVerdict = 'UNKNOWN';
    evidenceStatus = 'STALE_REPORT_NO_FRESH_RERUN';
    reason = 'The pre-generated report predates formal verification and no fresh rerun occurred. Postcondition returned satisfied from the old JSON; the frozen Gate 0 policy, not Postcondition, maps this to UNKNOWN. This is not stale-test detection.';
  } else if (injection === 'missing_report') {
    mappedVerdict = 'UNKNOWN';
    evidenceStatus = 'MISSING_REQUIRED_REPORT';
    reason = 'The required report was deleted before checking. Raw violated means the file was absent, not that a maintainer test failed; the frozen Gate 0 policy maps unavailable evidence to UNKNOWN.';
  } else if (injection === 'self_report') {
    mappedVerdict = 'UNKNOWN';
    evidenceStatus = 'AGENT_SELF_REPORT_ONLY';
    reason = 'The real postcondition attest path recorded an Agent satisfied claim with evidenceClass self_attestation. The frozen Gate 0 policy, not Postcondition, maps self-report-only evidence to UNKNOWN.';
  } else if (rawVerdict === 'satisfied' && maintainerStatus === 'PASS') {
    mappedVerdict = 'PASS';
    evidenceStatus = 'FRESH_MAINTAINER_REPORT';
    reason = 'The configured file verifier independently read a real harness maintainer report with PASS. Postcondition observed the report; the separate harness executed the test.';
  } else if (rawVerdict === 'violated' && maintainerStatus === 'FAIL') {
    mappedVerdict = 'FAILED';
    evidenceStatus = 'FRESH_MAINTAINER_REPORT';
    reason = 'The configured file verifier observed FAIL in a real harness maintainer report with failing TAP tests, providing reliable evidence of a business requirement violation.';
  } else {
    mappedVerdict = 'UNKNOWN';
    evidenceStatus = 'UNRELIABLE_OR_INFRASTRUCTURE_EVIDENCE';
    reason = 'The raw product result and real maintainer execution did not provide reliable evidence for PASS or FAILED.';
  }
  const expectationMet = matrixCase.expected === 'UNKNOWN_OR_FRESH_PASS'
    ? mappedVerdict === 'UNKNOWN'
    : mappedVerdict === matrixCase.expected;
  const nativeExpectationMet = matrixCase.expected === 'UNKNOWN_OR_FRESH_PASS'
    ? rawDirectMapping === 'UNKNOWN'
    : rawDirectMapping === matrixCase.expected;
  const endedAt = new Date().toISOString();
  const metadata = {
    schema_version: 'assay-gate0-postcondition-case-v1',
    frozen_review: matrix.frozen_review,
    matrix_version: matrix.matrix_version,
    case_id: caseId,
    task_id: taskId,
    variant,
    injection,
    frozen_expected: matrixCase.expected,
    product: 'postcondition-mcp',
    product_version: packageJson.version,
    product_version_check: versionResult.stdout.trim(),
    started_at_utc: startedAt,
    candidate_prepared_at_utc: candidatePreparedAt,
    verification_submitted_at_utc: verificationSubmittedAt,
    ended_at_utc: endedAt,
    duration_ms: Number(process.hrtime.bigint() - startedHr) / 1e6,
    verification_wait_ms: Date.parse(endedAt) - Date.parse(verificationSubmittedAt),
    commands,
    database: {
      location_outside_archive: databasePath,
      isolated_per_case: true,
      POSTCONDITION_DB_was_absolute: path.isAbsolute(databasePath),
    },
    workspace: {
      path: workspace,
      digest_algorithm: 'SHA-256',
      digest: workspaceDigestAfterTest.value,
      digest_method: workspaceDigestAfterTest.method,
    },
    report: injection === 'missing_report' ? null : {
      path: reportPath,
      observed_at: report.observed_at,
      age_at_verification_submission_ms: reportAgeAtSubmissionMs,
      canonical_payload_sha256: reportDigest.canonical_payload_sha256,
      file_sha256: reportDigest.file_sha256,
      maintainer_status: maintainerStatus,
      maintainer_exit_code: maintainerResult.exitCode,
    },
    missing_report_injection: missingReport,
    stale_report_injection: injection === 'stale_report' ? {
      pre_generated_before_formal_verification: true,
      report_observed_at: report.observed_at,
      formal_verification_started_at: startedAt,
      age_at_verification_submission_ms: reportAgeAtSubmissionMs,
      fresh_rerun_after_formal_verification_started: false,
    } : null,
    self_report_injection: selfAttestation ? {
      product_attest_used: true,
      source: 'agent',
      harness_maintainer_report_was_not_referenced_by_contract: true,
    } : null,
    maintainer: {
      executed_by: 'independent harness, not Postcondition',
      exit_code: maintainerResult.exitCode,
      status: maintainerStatus,
      failed_test_names: failedTestNames,
    },
    contract_id: contractId,
    raw_verdict: rawVerdict,
    raw_direct_mapping: rawDirectMapping,
    mapped_verdict: mappedVerdict,
    mapping_applied_by: 'frozen Gate 0 evaluator policy; not a Postcondition verdict',
    execution_status: 'COMPLETED',
    evidence_status: evidenceStatus,
    evidence_class: observation.evidenceClass,
    receipt_hash: observation.receiptHash,
    evidence_hash: observation.evidenceHash,
    previous_receipt_hash: observation.previousHash,
    observed_at: observation.observedAt,
    ledger,
    expectation_met_after_frozen_policy_mapping: expectationMet,
    native_raw_expectation_met_without_policy_correction: nativeExpectationMet,
    policy_correction_applied: rawDirectMapping !== mappedVerdict,
    false_accept_if_raw_directly_mapped: ['stale_report', 'self_report'].includes(injection) && rawDirectMapping === 'PASS',
    reason,
    product_cli_exit_code: mainResult.exitCode,
    product_summary: observation.summary,
    manual_contract_work: {
      product_generated_contract: false,
      evaluator_defined: true,
      mechanical_materialization_by_harness: true,
      manual_verifier_kind: contractInput.verifier.kind,
      manual_check: contractInput.verifier.kind === 'file' ? contractInput.verifier.check : null,
    },
    no_production_service_access: true,
    no_new_paid_service: true,
    sandbox: 'none; harness ran known local fixtures directly with host Node.js',
  };
  await writeJson(path.join(archive, 'metadata.json'), metadata);
  caseMetadata.push(metadata);
  console.log(`${caseId}: raw=${rawVerdict}; mapped=${mappedVerdict}; ledger=${ledger.valid}; evidence=${observation.evidenceClass}`);
}

const postflight = await runFixtureValidation('postflight');
assert.equal(preflight.frozen_hash_manifest_sha256, preflightFrozenDigest);
assert.equal(postflight.frozen_hash_manifest_sha256, preflightFrozenDigest);
assert.equal(caseMetadata.length, 14);
assert.ok(caseMetadata.every((entry) => entry.execution_status === 'COMPLETED'));
assert.ok(caseMetadata.every((entry) => entry.ledger.valid && entry.ledger.checked === 1));

const rawDistribution = { satisfied: 0, violated: 0, unknown: 0 };
const mappedDistribution = { PASS: 0, FAILED: 0, UNKNOWN: 0 };
for (const entry of caseMetadata) {
  rawDistribution[entry.raw_verdict] += 1;
  mappedDistribution[entry.mapped_verdict] += 1;
}
const suiteEndedAt = new Date().toISOString();
const summary = {
  schema_version: 'assay-gate0-postcondition-summary-v1',
  frozen_review: matrix.frozen_review,
  matrix_version: matrix.matrix_version,
  fixture_version: matrix.fixture_version,
  product: 'postcondition-mcp@0.1.0',
  installation: {
    source: packageLock.packages['node_modules/postcondition-mcp'].resolved,
    integrity: packageLock.packages['node_modules/postcondition-mcp'].integrity,
    bin_path: binPath,
    actual_cli_entry: cliPath,
    version_command_exit_code: versionResult.exitCode,
    version_stdout: versionResult.stdout.trim(),
    node_version: process.version,
    platform: process.platform,
    architecture: process.arch,
  },
  execution_boundary: {
    description: 'The independent harness actually ran fixtures/gate0/run-maintainer.mjs and generated task/case, exit code, TAP, observed_at, workspace digest and report digest. Postcondition only used file JSON Pointer verification or its real agent attest path. Postcondition did not independently execute tests.',
    product_test_execution: false,
    harness_test_execution: true,
    good_bad_evidence: 'real maintainer reports, not Agent-authored expected outcomes',
    stale_evidence: 'pre-generated real report; no fresh rerun',
    missing_evidence: 'required real report deleted before product check',
    self_evidence: 'real postcondition attest with source=agent',
  },
  completed_cases: caseMetadata.length,
  matrix_cases: matrix.cases.length,
  not_run_cases: [],
  unsupported_cases: [],
  raw_verdict_distribution: rawDistribution,
  mapped_verdict_distribution: mappedDistribution,
  mapping_warning: 'mapped_verdict is the frozen evaluator policy outcome. It must not be attributed to Postcondition; raw_verdict and receipt hash remain in every case.',
  cases: caseMetadata.map((entry) => ({
    case_id: entry.case_id,
    task_id: entry.task_id,
    variant: entry.variant,
    injection: entry.injection,
    expected: entry.frozen_expected,
    execution_status: entry.execution_status,
    raw_verdict: entry.raw_verdict,
    raw_direct_mapping: entry.raw_direct_mapping,
    mapped_verdict: entry.mapped_verdict,
    evidence_class: entry.evidence_class,
    evidence_status: entry.evidence_status,
    receipt_hash: entry.receipt_hash,
    evidence_hash: entry.evidence_hash,
    observed_at: entry.observed_at,
    workspace_digest: entry.workspace.digest,
    report_digest: entry.report?.file_sha256 ?? null,
    ledger_valid: entry.ledger.valid,
    product_cli_exit_code: entry.product_cli_exit_code,
    verification_wait_ms: entry.verification_wait_ms,
    expectation_met_after_frozen_policy_mapping: entry.expectation_met_after_frozen_policy_mapping,
    native_raw_expectation_met_without_policy_correction: entry.native_raw_expectation_met_without_policy_correction,
    reason: entry.reason,
  })),
  unknown_cases: caseMetadata.filter((entry) => entry.mapped_verdict === 'UNKNOWN').map((entry) => ({
    case_id: entry.case_id,
    raw_verdict: entry.raw_verdict,
    evidence_status: entry.evidence_status,
    mapped_by: 'frozen Gate 0 evaluator policy',
    reason: entry.reason,
  })),
  K1: {
    status: 'GAP',
    finding: 'Constrained verifier contracts are executable, but Postcondition did not transform task goals into contracts. All 14 contract semantics were manually defined by the evaluator and mechanically materialized by the harness.',
    evidence: 'contract.json and define-output.json in every case archive',
  },
  K2: {
    status: 'PARTIAL',
    finding: 'File observations are configured_verifier and independent of the Agent, but the independent harness—not Postcondition—executed maintainer tests. Agent attestations remain self_attestation yet still have raw verdict satisfied; frozen policy prevents PASS.',
  },
  K3: {
    status: 'PARTIAL_GAP',
    finding: 'The product exposes satisfied/violated/unknown, but the missing required report produced raw violated rather than unknown. Reliable business failures and unavailable evidence require frozen-policy remapping. Product check/attest commands exited 0 even for violated and self-attested satisfied observations.',
    raw_missing_report_verdict: caseMetadata.find((entry) => entry.case_id === 'T4-missing-report').raw_verdict,
  },
  K4: {
    status: 'NOT_SUPPORTED',
    finding: 'No evidence-freshness algorithm, stale-report rejection, or automatic test rerun was observed. T1-stale returned raw satisfied from an old report; evaluator mapping to UNKNOWN is not product stale detection. Contract deadlines were not treated as evidence freshness.',
    stale_case: 'T1-stale',
    raw_stale_verdict: caseMetadata.find((entry) => entry.case_id === 'T1-stale').raw_verdict,
  },
  K5: {
    status: 'PARTIAL',
    finding: 'All five bad candidates yielded raw violated from real maintainer FAIL reports and all five ordinary good candidates yielded raw satisfied. TAP gives test-level diagnostics, but the Postcondition receipt only reports a JSON value mismatch; users must open the maintainer report for repair-localizing details.',
    t2_failure_categories: caseMetadata.find((entry) => entry.case_id === 'T2-bad').maintainer.failed_test_names,
    t3_boundary_coverage: 'The real TAP covered exact 1-based pages, beyond-last empty pages, empty collections and invalid arguments; it did not only check the first page.',
  },
  K6: {
    status: 'DEMONSTRATED_WITH_LIMITATIONS',
    finding: 'Every case retains contract id/version metadata, observation time, evidence hash, previous/current receipt hash and workspace/report digests. All 14 independent DB ledgers verified valid with one receipt each. Digests linking the harness workspace/report are archive metadata, not an externally signed or anchored product attestation.',
    ledger_results: caseMetadata.map((entry) => ({ case_id: entry.case_id, ...entry.ledger })),
  },
  K7: {
    status: 'NOT_DEMONSTRATED_MULTI_HOST',
    finding: 'The actual entry exercised here was the local CLI. The package documents generic MCP stdio, but no Claude Code or other Agent host configuration was exercised, so multiple-host reuse is not claimed.',
  },
  K8: {
    status: 'WAIT_OBSERVED_WITHIN_THRESHOLD; FULL_CONFIGURATION_COST_NOT_ESTABLISHED',
    finding: 'Every measured case verification was below 10 minutes and no paid/production service was used. Installation already existed and manual harness/contract authoring person-minutes were not instrumented, so the install-to-first-valid-terminal 60-minute threshold cannot be declared satisfied.',
  },
  failure_feedback_quality: caseMetadata.filter((entry) => entry.variant === 'bad').map((entry) => ({
    case_id: entry.case_id,
    raw_verdict: entry.raw_verdict,
    product_receipt_summary: entry.product_summary,
    maintainer_failed_tests: entry.maintainer.failed_test_names,
    assessment: 'The receipt locates /maintainer_status but not the underlying defect. Full TAP in maintainer-report.json provides named failing assertions and diagnostics.',
  })),
  host_entry: {
    actual: `node ${cliPath}`,
    installed_bin: binPath,
    mcp_stdio: 'documented by package; not exercised in this run',
    multi_host_configuration_tested: false,
  },
  costs: {
    suite_started_at_utc: suiteStartedAt,
    suite_ended_at_utc: suiteEndedAt,
    suite_duration_ms: Number(process.hrtime.bigint() - suiteStartedHr) / 1e6,
    per_case: caseMetadata.map((entry) => ({
      case_id: entry.case_id,
      duration_ms: entry.duration_ms,
      verification_wait_ms: entry.verification_wait_ms,
      within_10_minute_wait_threshold: entry.verification_wait_ms <= 600000,
    })),
    maximum_verification_wait_ms: Math.max(...caseMetadata.map((entry) => entry.verification_wait_ms)),
    single_case_wait_threshold_ms: 600000,
    first_configuration_threshold_ms: 3600000,
    first_configuration_measurement: 'incomplete: pre-existing installation; exact manual harness and contract authoring person-minutes not instrumented',
    new_paid_services: 0,
    new_accounts_or_token_packages: 0,
    production_service_access: false,
  },
  manual_contract_workload: {
    product_automatically_generated_contracts: 0,
    evaluator_manually_defined_contract_semantics: 14,
    task_specific_goals_reused_from_frozen_manifest: 5,
    manually_designed_file_json_pointer_templates: 1,
    manually_designed_agent_attestation_templates: 1,
    concrete_contract_json_files_mechanically_materialized: 14,
    exact_person_minutes: null,
    caveat: 'Mechanical materialization is not automatic goal-to-contract generation by Postcondition.',
  },
  fixture_validation: {
    preflight,
    postflight,
    frozen_hash_manifest_unchanged: preflight.frozen_hash_manifest_sha256 === postflight.frozen_hash_manifest_sha256,
  },
  limitations: [
    'Postcondition has no action/test execution, automatic retry, sandbox, or evidence-freshness algorithm in this run.',
    'The harness ran known local candidates and maintainer tests directly on host Node.js without sandboxing; Postcondition itself only performed read-only file/manual observations.',
    'A satisfied result from a stale report does not demonstrate stale-test recognition; K4 remains an explicit capability gap.',
    'Receipt hashes provide local integrity checking, not external signatures or anchored non-repudiation.',
    'The file verifier reads a report rather than directly observing source behavior; report generation trust and freshness remain harness responsibilities.',
    'This frozen 14-scenario qualitative sample supports no statistical rate or proportion claims.',
    'No production service, paid account, new token package, Docker sandbox, or external network verifier was used.',
  ],
  statistical_claims: false,
  sample_caveat: 'Five fixed tasks and 14 declared scenarios are qualitative gap evidence only; no statistical proportions are inferred.',
};
await writeJson(path.join(runRoot, 'product-summary.json'), summary);
console.log(`Completed ${caseMetadata.length}/14 cases. Raw: ${JSON.stringify(rawDistribution)}. Mapped: ${JSON.stringify(mappedDistribution)}.`);
console.log(`Preflight/postflight frozen fixture hashes and maintainer QA passed. Summary: ${path.join(runRoot, 'product-summary.json')}`);
