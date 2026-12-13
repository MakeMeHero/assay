#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixturesDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(fixturesDir, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const p1 = path.join(repo, 'fixtures/p1');

const core = await import(pathToFileURL(path.join(repo, 'packages/core/dist/index.js')).href);
const schemas = await import(pathToFileURL(path.join(repo, 'packages/schemas/dist/index.js')).href);
const storage = await import(pathToFileURL(path.join(repo, 'packages/storage/dist/index.js')).href);
const gate = await import(pathToFileURL(path.join(repo, 'packages/gate/dist/index.js')).href);

const tempRoots = [];
const openStores = [];
const scenarios = [];

function tempRoot(prefix) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function makeProject(workspaceName) {
  const root = tempRoot('assay-p2-dod-');
  const project = path.join(root, 'project');
  cpSync(path.join(p1, 'packs'), path.join(project, 'packs'), { recursive: true });
  cpSync(path.join(p1, 'scripts'), path.join(project, 'scripts'), { recursive: true });
  cpSync(path.join(p1, 'acceptance'), path.join(project, 'acceptance'), { recursive: true });
  cpSync(path.join(p1, 'workspaces', workspaceName), path.join(project, 'workspace'), { recursive: true });
  const config = {
    database: path.join(project, '.assay', 'assay.db'),
    evidenceDir: path.join(project, '.assay', 'evidence'),
    workspaceRoots: [path.join(project, 'workspace')],
  };
  writeFileSync(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify({ spec_version: '0.1.0', database: '.assay/assay.db', evidence_dir: '.assay/evidence', workspace_roots: ['.'] }, null, 2)}\n`,
  );
  const store = new storage.Store(config.database);
  openStores.push(store);
  return { root, project, workspace: path.join(project, 'workspace'), config, store };
}

function qualifiedPack(project, sourceName, suffix) {
  const source = path.join(project.project, 'packs', `${sourceName}.yaml`);
  const pack = schemas.loadPackFile(source, { requireFrozen: true });
  const qualified = {
    ...pack,
    ...(suffix
      ? {
          task_id: `${pack.task_id}-${suffix}`,
          contract_id: `${pack.contract_id}-${suffix}`,
          pack_id: `${pack.pack_id}-${suffix}`,
        }
      : {}),
    status: 'qualified',
    qualification: {
      qualified_at: '2026-12-13T00:00:00Z',
      qualified_by: 'p2-dod',
      report_digest: `sha256:${'9'.repeat(64)}`,
      recommended_use: 'enforce_eligible',
    },
  };
  qualified.digest = core.computePackDigest(qualified);
  const target = path.join(
    project.project,
    'packs',
    `qualified-${sourceName}${suffix ? `-${suffix}` : ''}.json`,
  );
  writeFileSync(target, `${JSON.stringify(qualified, null, 2)}\n`);
  return target;
}

const capableHost = {
  host: 'claude-code',
  hook_enabled: true,
  can_block_stop: true,
  can_resume_same_context: true,
};

function files(directory) {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

async function scenario(id, title, fn) {
  try {
    const details = await fn();
    scenarios.push({ id, title, ok: true, status: 'passed', details: details ?? null });
    process.stdout.write(`ok   ${id}\n`);
  } catch (error) {
    scenarios.push({
      id,
      title,
      ok: false,
      status: 'failed',
      details: { error: error instanceof Error ? error.message : String(error) },
    });
    process.stdout.write(`FAIL ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function runCli(cwd, args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    ...(input === undefined ? {} : { input }),
    env: { ...process.env, ASSAY_CONFIG: '' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseHookOutput(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(lines.length > 0, 'hook produced no output');
  return JSON.parse(lines.at(-1));
}

async function main() {
  const auditProject = makeProject('defective');
  await scenario('p2-a1-audit-failed-non-blocking', 'audit FAILED is recorded and never blocks or claims verification', async () => {
    const packPath = qualifiedPack(auditProject, 'clean');
    const result = await gate.runGate({
      config: auditProject.config,
      packPath,
      workspace: auditProject.workspace,
      mode: 'audit',
      completionRequestId: 'crq-audit-failed',
      host: capableHost,
      store: auditProject.store,
    });
    assert.equal(result.verdict.verdict, 'FAILED');
    assert.equal(result.decision.action, 'allow');
    assert.equal(result.decision.enforced, false);
    assert.equal(result.decision.completion_status, 'failed_unverified');
    assert.match(result.decision.feedback.display_label, /未通过强制验证/);
    assert.equal(auditProject.store.getTask(result.verdict.task_id)?.state, 'ACTIVE');
    return { run_id: result.run_id, label: result.decision.feedback.display_label };
  });

  const unknownProject = makeProject('base');
  await scenario('p2-a2-audit-unknown-non-blocking', 'audit UNKNOWN is recorded and never blocks', async () => {
    const packPath = qualifiedPack(unknownProject, 'stale');
    const result = await gate.runGate({
      config: unknownProject.config,
      packPath,
      workspace: unknownProject.workspace,
      mode: 'audit',
      completionRequestId: 'crq-audit-unknown',
      host: capableHost,
      store: unknownProject.store,
    });
    assert.equal(result.verdict.verdict, 'UNKNOWN');
    assert.equal(result.decision.action, 'allow');
    assert.equal(result.decision.completion_status, 'unknown_unverified');
    assert.match(result.decision.feedback.display_label, /未验证/);
    return { run_id: result.run_id };
  });

  await scenario('p2-a5-gate-shadow-review-and-ratio-report', 'gate review/report preserve the verdict and apply the frozen P2-A thresholds', async () => {
    auditProject.store.reviewCompletionRequest({
      completion_request_id: 'crq-audit-failed',
      result: 'correct',
      reviewer: 'P2 DoD reviewer',
      notes: 'the failure is real',
    });
    const cliRun = runCli(auditProject.project, [
      'gate',
      'run',
      '--pack',
      'packs/qualified-clean.json',
      '--workspace',
      'workspace',
      '--mode',
      'audit',
      '--host',
      'cli',
      '--completion-request-id',
      'crq-cli-audit',
      '--repo',
      'repo-cli',
    ]);
    assert.equal(cliRun.status, 1, cliRun.stderr);
    const review = runCli(auditProject.project, [
      'gate',
      'review',
      'crq-cli-audit',
      '--result',
      'correct',
      '--reviewer',
      'P2 DoD reviewer',
    ]);
    assert.equal(review.status, 0, review.stderr);
    const out = path.join(auditProject.root, 'gate-report.json');
    const reportRun = runCli(auditProject.project, ['gate', 'report', '--out', out]);
    assert.equal(reportRun.status, 0, reportRun.stderr);
    const report = JSON.parse(readFileSync(out, 'utf8'));
    assert.ok(report.unique_requests >= 2);
    assert.ok(report.reviews.correct >= 2);
    assert.equal(report.sufficient_for_ratio, false);

    const synthetic = [];
    for (let repo = 0; repo < 3; repo += 1) {
      for (let task = 0; task < 10; task += 1) {
        synthetic.push({
          repo_id: `repo-${repo}`,
          task_id: `task-${task}`,
          completion_request_id: `request-${repo}-${task}`,
          verdict: task < 7 ? 'PASS' : 'FAILED',
          action: 'allow',
          enforced: false,
          review_result: 'correct',
          created_at: '2026-01-01T00:00:00Z',
        });
      }
    }
    const syntheticSummary = gate.summarizeGateShadow(synthetic);
    assert.equal(syntheticSummary.sufficient_for_ratio, true);
    assert.equal(syntheticSummary.correct_samples.total, 30);
    assert.equal(syntheticSummary.targets.within_targets, false);
    return {
      real: {
        unique_requests: report.unique_requests,
        reviewed_correct_requests: report.reviews.correct,
        reviewed_correct_tasks: report.correct_samples.total,
      },
      synthetic: {
        sufficient_for_ratio: syntheticSummary.sufficient_for_ratio,
        false_reject_ratio: syntheticSummary.correct_samples.false_reject_ratio,
        within_targets: syntheticSummary.targets.within_targets,
      },
    };
  });

  const denyProject = makeProject('defective');
  await scenario('p2-b1-enforce-failed-deny-continue', 'enforce FAILED blocks with missing-condition feedback', async () => {
    const packPath = qualifiedPack(denyProject, 'clean', 'deny');
    const result = await gate.runGate({
      config: denyProject.config,
      packPath,
      workspace: denyProject.workspace,
      mode: 'enforce',
      completionRequestId: 'crq-enforce-deny',
      host: capableHost,
      store: denyProject.store,
    });
    assert.equal(result.decision.action, 'deny_continue');
    assert.equal(result.decision.remediation_round, 1);
    assert.equal(result.decision.feedback.missing_conditions.length, 1);
    const missing = result.decision.feedback.missing_conditions[0];
    assert.equal(missing.check_id, 'check-maintainer-test');
    assert.equal(missing.expected, 'PASS');
    assert.equal(missing.actual, 'FAIL');
    assert.ok(missing.evidence_refs.length > 0);
    assert.match(result.decision.feedback.next_action, /不会重放/);
    assert.equal(denyProject.store.getTask(result.verdict.task_id)?.state, 'REMEDIATING');
    return { run_id: result.run_id, missing_condition: missing };
  });

  await scenario('p2-b2-repeated-signature-review', 'the same failure signature does not consume another round', async () => {
    const { store, workspace, config, project } = denyProject;
    const packPath = path.join(project, 'packs', 'qualified-clean-deny.json');
    const result = await gate.runGate({
      config,
      packPath,
      workspace,
      mode: 'enforce',
      completionRequestId: 'crq-enforce-repeat',
      host: capableHost,
      store,
    });
    assert.equal(result.decision.action, 'request_review');
    assert.equal(result.decision.remediation_round, 1);
    assert.ok(result.decision.reasons.some((reason) => reason.code === 'REPEATED_FAILURE_SIGNATURE'));
    assert.equal(store.getTask(result.verdict.task_id)?.state, 'NEEDS_REVIEW');
    return { run_id: result.run_id, reasons: result.decision.reasons.map((reason) => reason.code) };
  });

  const roundsProject = makeProject('defective');
  let roundsLastRun = null;
  let roundsTaskId = null;
  await scenario('p2-b3-bounded-rounds', 'two repair rounds then request_review', async () => {
    const packPath = qualifiedPack(roundsProject, 'clean', 'rounds');
    const outcomes = [];
    for (let round = 1; round <= 3; round += 1) {
      if (round > 1) {
        appendFileSync(path.join(roundsProject.workspace, 'src', 'discount.js'), `\n// remediation ${round}\n`);
      }
      const result = await gate.runGate({
        config: roundsProject.config,
        packPath,
        workspace: roundsProject.workspace,
        mode: 'enforce',
        completionRequestId: `crq-rounds-${round}`,
        host: capableHost,
        store: roundsProject.store,
      });
      outcomes.push({ action: result.decision.action, round: result.decision.remediation_round });
      roundsLastRun = result.run_id;
      roundsTaskId = result.verdict.task_id;
      if (round <= 2) {
        assert.equal(result.decision.action, 'deny_continue');
        assert.equal(result.decision.remediation_round, round);
      } else {
        assert.equal(result.decision.action, 'request_review');
        assert.ok(result.decision.reasons.some((reason) => reason.code === 'REMEDIATION_ROUNDS_EXHAUSTED'));
      }
    }
    return { outcomes };
  });

  await scenario('p2-b4-human-override-preserves-verdict', 'human override closes NEEDS_REVIEW without changing the machine verdict', async () => {
    assert.ok(roundsLastRun && roundsTaskId);
    const before = roundsProject.store.getVerdict(roundsLastRun)?.verdict;
    roundsProject.store.addOverride(roundsLastRun, 'P2 DoD reviewer', 'manual acceptance');
    assert.equal(roundsProject.store.getVerdict(roundsLastRun)?.verdict, before);
    assert.equal(roundsProject.store.getTask(roundsTaskId)?.state, 'HUMAN_OVERRIDDEN');
    assert.ok(
      roundsProject.store.listAudit().some((entry) => entry.action === 'TASK_HUMAN_OVERRIDDEN'),
    );
    return { run_id: roundsLastRun, machine_verdict: before };
  });

  const passProject = makeProject('base');
  await scenario('p2-b5-enforce-pass-verified-and-no-write-replay', 'enforce PASS closes the task and the gate performs no business writes', async () => {
    const packPath = qualifiedPack(passProject, 'clean', 'pass');
    const before = files(passProject.workspace);
    const result = await gate.runGate({
      config: passProject.config,
      packPath,
      workspace: passProject.workspace,
      mode: 'enforce',
      completionRequestId: 'crq-pass',
      host: capableHost,
      store: passProject.store,
    });
    const after = files(passProject.workspace);
    assert.equal(result.verdict.verdict, 'PASS');
    assert.equal(result.decision.completion_status, 'verified');
    assert.equal(passProject.store.getTask(result.verdict.task_id)?.state, 'VERIFIED_CLOSED');
    assert.deepEqual(
      after.filter((file) => file !== '.assay-test-report.tap'),
      before.filter((file) => file !== '.assay-test-report.tap'),
    );
    return { run_id: result.run_id, new_files: after.filter((file) => !before.includes(file)) };
  });

  const idemProject = makeProject('base');
  await scenario('p2-a3-idempotent-completion-request', 'the same completion request produces one run', async () => {
    const packPath = qualifiedPack(idemProject, 'clean', 'idem');
    const first = await gate.runGate({
      config: idemProject.config,
      packPath,
      workspace: idemProject.workspace,
      mode: 'audit',
      completionRequestId: 'crq-idem',
      host: capableHost,
      store: idemProject.store,
    });
    const second = await gate.runGate({
      config: idemProject.config,
      packPath,
      workspace: idemProject.workspace,
      mode: 'audit',
      completionRequestId: 'crq-idem',
      host: capableHost,
      store: idemProject.store,
    });
    assert.equal(second.reused, true);
    assert.equal(second.run_id, first.run_id);
    assert.equal(idemProject.store.listCompletionRequests(first.verdict.task_id).length, 1);
    return { run_id: first.run_id };
  });

  await scenario('p2-a4-workspace-change-new-run', 'a changed workspace forces a new run for the same request id', async () => {
    const packPath = path.join(idemProject.project, 'packs', 'qualified-clean-idem.json');
    appendFileSync(path.join(idemProject.workspace, 'src', 'discount.js'), '\n// changed\n');
    const third = await gate.runGate({
      config: idemProject.config,
      packPath,
      workspace: idemProject.workspace,
      mode: 'audit',
      completionRequestId: 'crq-idem',
      host: capableHost,
      store: idemProject.store,
    });
    assert.equal(third.reused, false);
    assert.equal(idemProject.store.listCompletionRequests(third.verdict.task_id).length, 2);
    return { run_id: third.run_id };
  });

  const degradedProject = makeProject('defective');
  await scenario('p2-c1-host-degraded-allow-unverified', 'a host without block/resume gets an explicit unverified allow', async () => {
    const packPath = qualifiedPack(degradedProject, 'clean', 'degraded');
    const result = await gate.runGate({
      config: degradedProject.config,
      packPath,
      workspace: degradedProject.workspace,
      mode: 'enforce',
      completionRequestId: 'crq-degraded',
      host: { host: 'cli', hook_enabled: false, can_block_stop: false, can_resume_same_context: false },
      store: degradedProject.store,
    });
    assert.equal(result.decision.action, 'allow');
    assert.equal(result.decision.enforced, false);
    assert.equal(result.decision.completion_status, 'unverified');
    assert.equal(degradedProject.store.getTask(result.verdict.task_id)?.state, 'UNVERIFIED_CLOSED');
    return { run_id: result.run_id, label: result.decision.feedback.display_label };
  });

  await scenario('p2-c2-nonqualified-pack-audit-only', 'an unqualified Pack cannot be enforced', async () => {
    const packPath = path.join(degradedProject.project, 'packs', 'clean.yaml');
    const result = await gate.runGate({
      config: degradedProject.config,
      packPath,
      workspace: degradedProject.workspace,
      mode: 'enforce',
      completionRequestId: 'crq-nonqualified',
      host: capableHost,
      store: degradedProject.store,
    });
    assert.equal(result.decision.mode, 'audit');
    assert.equal(result.decision.enforced, false);
    assert.ok(result.decision.reasons.some((reason) => reason.code === 'PACK_NOT_ENFORCE_ELIGIBLE'));
    return { reasons: result.decision.reasons.map((reason) => reason.code) };
  });

  await scenario('p2-c3-gate-error-never-pass', 'gate internal errors fail open as UNKNOWN, never PASS', async () => {
    const request = {
      task_id: 't',
      goal_revision: 1,
      pack_id: 'p',
      pack_revision: 1,
      pack_digest: `sha256:${'a'.repeat(64)}`,
      pack_qualified: true,
      qualification_recommended_use: 'enforce_eligible',
      completion_request_id: 'c',
      workspace_fingerprint: null,
      evidence_scope_digest: null,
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
      results: [],
      requested_mode: 'enforce',
      host: capableHost,
      budget: { max_rounds: -1, max_elapsed_ms: 1, max_tokens: 1 },
      usage: {
        remediation_rounds: 0,
        failure_signature: null,
        repeated_signature_count: 0,
        elapsed_ms: 0,
        tokens: 0,
      },
    };
    const safe = gate.decideSafe(request);
    assert.ok(safe.error);
    assert.equal(safe.decision.action, 'allow');
    assert.equal(safe.decision.verdict, 'UNKNOWN');
    assert.equal(safe.decision.enforced, false);
    return { reasons: safe.decision.reasons.map((reason) => reason.code) };
  });

  await scenario('p2-c4-claims-are-self-reported', 'Agent claims are stored as SELF_REPORTED', async () => {
    const claim = denyProject.store.addClaim({ task_id: 'p1-freshness-clean-deny', statement: 'done' });
    assert.equal(claim.provenance, 'SELF_REPORTED');
    const claims = denyProject.store.listClaims('p1-freshness-clean-deny');
    assert.equal(claims.length, 1);
    return { claim_id: claim.id };
  });

  const hookProject = makeProject('defective');
  await scenario('p2-d1-claude-stop-hook-blocks', 'Claude Code Stop hook returns a top-level block decision in enforce mode', async () => {
    const packPath = qualifiedPack(hookProject, 'clean', 'hook');
    const install = runCli(hookProject.project, [
      'hook',
      'install',
      '--pack',
      path.relative(hookProject.project, packPath),
      '--workspace',
      'workspace',
      '--mode',
      'enforce',
      '--acknowledge-enforce',
      '--write',
      '--cli-path',
      cli,
    ]);
    assert.equal(install.status, 0, install.stderr);
    const stopEvent = JSON.parse(
      readFileSync(path.join(fixturesDir, 'hooks', 'stop.json'), 'utf8'),
    );
    stopEvent.cwd = hookProject.project;
    stopEvent.session_id = 'dod-hook-session';
    const hook = runCli(hookProject.project, ['hook', 'claude'], JSON.stringify(stopEvent));
    assert.equal(hook.status, 0, hook.stderr);
    const output = parseHookOutput(hook.stdout);
    assert.equal(output.decision, 'block');
    assert.equal(typeof output.reason, 'string');
    assert.match(output.reason, /缺失条件/);
    assert.equal('hookSpecificOutput' in output, false);
    return { output };
  });

  await scenario('p2-d2-claude-stop-hook-audit-pass', 'Claude Code Stop hook allows an audit PASS with a visible verification message', async () => {
    const passHookProject = makeProject('base');
    const packPath = qualifiedPack(passHookProject, 'clean', 'hookpass');
    const install = runCli(passHookProject.project, [
      'hook',
      'install',
      '--pack',
      path.relative(passHookProject.project, packPath),
      '--workspace',
      'workspace',
      '--mode',
      'audit',
      '--write',
      '--cli-path',
      cli,
    ]);
    assert.equal(install.status, 0, install.stderr);
    const stopEvent = JSON.parse(readFileSync(path.join(fixturesDir, 'hooks', 'stop.json'), 'utf8'));
    stopEvent.cwd = passHookProject.project;
    stopEvent.session_id = 'dod-hook-pass';
    const hook = runCli(passHookProject.project, ['hook', 'claude'], JSON.stringify(stopEvent));
    assert.equal(hook.status, 0, hook.stderr);
    const output = parseHookOutput(hook.stdout);
    assert.equal(output.decision, undefined);
    assert.match(String(output.systemMessage), /已验证/);
    return { output };
  });

  await scenario('p2-d3-hook-degraded-without-config', 'the hook degrades to "not verified" without breaking the host', async () => {
    const empty = tempRoot('assay-p2-noconfig-');
    const stopEvent = { hook_event_name: 'Stop', session_id: 'no-config', cwd: empty, stop_hook_active: false };
    const hook = runCli(empty, ['hook', 'claude'], JSON.stringify(stopEvent));
    assert.equal(hook.status, 0);
    const output = parseHookOutput(hook.stdout);
    assert.equal(output.decision, undefined);
    assert.match(String(output.systemMessage), /未验证/);
    return { output };
  });

  await scenario('p2-d4-mcp-forbidden-tools-rejected', 'MCP rejects approval tools and audits the attempt', async () => {
    const input = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dod', version: '1' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'pack_approve', arguments: { pack_id: 'x' } },
      }),
    ].join('\n') + '\n';
    const mcp = runCli(hookProject.project, ['mcp', 'serve'], input);
    assert.equal(mcp.status, 0, mcp.stderr);
    const messages = mcp.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const forbidden = messages.find((message) => message.id === 2);
    assert.ok(forbidden, 'no tools/call response');
    assert.equal(forbidden.result.isError, true);
    const payload = JSON.parse(forbidden.result.content[0].text);
    assert.equal(payload.error, 'FORBIDDEN_TOOL');
    const store = new storage.Store(path.join(hookProject.project, '.assay', 'assay.db'));
    try {
      assert.ok(store.listAudit().some((entry) => entry.action === 'MCP_FORBIDDEN_TOOL'));
    } finally {
      store.close();
    }
    return { error: payload.error };
  });

  await scenario('p2-d5-mcp-degrades-without-config', 'MCP initialize works without a project and tools report not initialized', async () => {
    const empty = tempRoot('assay-p2-mcpempty-');
    const input = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dod', version: '1' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'assay_task_start', arguments: { goal: 'x' } },
      }),
    ].join('\n') + '\n';
    const mcp = runCli(empty, ['mcp', 'serve'], input);
    assert.equal(mcp.status, 0, mcp.stderr);
    const messages = mcp.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(messages.find((message) => message.id === 1)?.result?.serverInfo?.name === 'assay');
    const call = messages.find((message) => message.id === 2);
    assert.equal(call.result.isError, true);
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.error, 'ASSAY_NOT_INITIALIZED');
    return { error: payload.error };
  });

  let shadow = null;
  const shadowReport = path.join(repo, 'shadow/buy-der/shadow-report.json');
  if (existsSync(shadowReport)) {
    const report = JSON.parse(readFileSync(shadowReport, 'utf8'));
    shadow = {
      distinct_repos: report.distinct_repos ?? 0,
      unique_requests: report.unique_requests ?? 0,
      reviewed_correct: report.reviewed?.correct ?? 0,
      sufficient_for_ratio: report.sufficient_for_ratio === true,
    };
  }

  let realGate = null;
  const realGateReport = path.join(repo, 'shadow/real-repos/gate-report.json');
  if (existsSync(realGateReport)) {
    const report = JSON.parse(readFileSync(realGateReport, 'utf8'));
    realGate = {
      distinct_repos: report.distinct_repos ?? 0,
      unique_requests: report.unique_requests ?? 0,
      reviewed_correct: report.reviews?.correct ?? 0,
      sufficient_for_ratio: report.sufficient_for_ratio === true,
      within_targets: report.targets?.within_targets === true,
      false_reject_ratio: report.correct_samples?.false_reject_ratio ?? null,
      unknown_ratio: report.correct_samples?.unknown_ratio ?? null,
      generated_at: report.generated_at ?? null,
    };
  }

  let enforcePilot = null;
  const pilotFile = path.join(repo, 'shadow/real-repos/enforce-pilot/enforce-pilot.json');
  if (existsSync(pilotFile)) {
    const report = JSON.parse(readFileSync(pilotFile, 'utf8'));
    enforcePilot = {
      qualified_pack: report.qualification?.pack_id ?? null,
      guard_rejected: report.guard?.rejected === true,
      pass_verdict: report.pass?.task?.verdict ?? null,
      pass_action: report.pass?.task?.action ?? null,
      pass_enforced: report.pass?.task?.enforced === 'yes',
      pass_task_state: report.pass?.task?.task_state ?? null,
      block_decision: report.block?.hook_output?.decision ?? null,
      block_verdict: report.block?.task?.verdict ?? null,
      block_action: report.block?.task?.action ?? null,
      block_enforced: report.block?.task?.enforced === 'yes',
      generated_at: report.generated_at ?? null,
    };
  }

  let projectHook = null;
  const projectHookFile = path.join(repo, 'shadow/real-repos/enforce-pilot/hook-project-settings-test.json');
  if (existsSync(projectHookFile)) {
    const report = JSON.parse(readFileSync(projectHookFile, 'utf8'));
    const kinds = report.host_events_observed ?? [];
    projectHook = {
      claude_exit: report.claude?.exit_code ?? null,
      event_kinds: kinds,
      five_event_kinds: [
        'task.started',
        'tool.completed',
        'tool.failed',
        'agent.completion_requested',
        'session.ended',
      ].every((kind) => kinds.includes(kind)),
      settings_merge_ok:
        report.settings_merge?.preserved_custom_key === true &&
        (report.settings_merge?.assay_events_present?.length ?? 0) === 5,
      completion_enforced: (report.completion_requests_observed ?? []).some(
        (item) => item.enforced === 1 && item.mode === 'enforce' && item.verdict === 'PASS',
      ),
      system_message_seen: (report.system_messages_seen_in_output ?? []).some((line) =>
        line.includes('Stop says: Assay:'),
      ),
      interactive_tui: report.interactive_tui_rendering ?? null,
    };
  }

  let hostE2e = null;
  const hostE2eReport = path.join(fixturesDir, 'host-e2e-report.json');
  if (existsSync(hostE2eReport)) {
    const report = JSON.parse(readFileSync(hostE2eReport, 'utf8'));
    hostE2e = {
      host: report.host,
      host_version: report.host_version,
      stop_hook_invocations: report.observed?.stop_hook_invocations ?? null,
      blocked_then_continued: (report.observed?.assistant_turns?.length ?? 0) >= 2,
      stop_reason: report.observed?.stop_reason ?? null,
      generated_at: report.generated_at,
    };
  }

  const passed = scenarios.filter((item) => item.ok).length;
  const failed = scenarios.length - passed;
  const shadowSufficient = realGate?.sufficient_for_ratio === true && realGate?.within_targets === true;
  const enforceReady =
    enforcePilot?.guard_rejected === true &&
    enforcePilot?.pass_verdict === 'PASS' &&
    enforcePilot?.pass_action === 'allow' &&
    enforcePilot?.pass_enforced === true &&
    enforcePilot?.block_decision === 'block' &&
    enforcePilot?.block_verdict === 'FAILED' &&
    enforcePilot?.block_action === 'deny_continue' &&
    enforcePilot?.block_enforced === true;
  const hostReady =
    projectHook?.claude_exit === 0 &&
    projectHook?.five_event_kinds === true &&
    projectHook?.settings_merge_ok === true &&
    projectHook?.completion_enforced === true;
  const p2ExitReady = failed === 0 && shadowSufficient && enforceReady && hostReady;
  const blockingGaps = [];
  if (!shadowSufficient) {
    blockingGaps.push(
      'P2-A real-repository gate shadow data has not reached 3 repos / 30 unique completion requests / 20 reviewed-correct tasks with ratios within target.',
    );
  }
  if (!enforceReady) {
    blockingGaps.push(
      'No successful real-project enforce pilot (qualified Pack, allow on pass, block on failure, acknowledgement guard).',
    );
  }
  if (!hostReady) {
    blockingGaps.push(
      'Project-level .claude/settings.json trust/merge and the five hook event kinds were not verified.',
    );
  }
  const notRun = [
    'Interactive TUI visual confirmation of the Stop systemMessage (the headless stream-json session observed the message; no human visual check in an interactive IDE session).',
    'Real incorrect completion claims on the P2-A repositories: all 33 reviewed tasks are correct samples, so false-accept behavior is still not measured.',
  ];
  if (!shadowSufficient) {
    notRun.push('P2-A ratio thresholds (false reject <=5%, UNKNOWN <=20%) on the required real sample.');
  }

  const report = {
    spec: 'p2-dod-v1',
    generated_at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    scenarios,
    summary: {
      total: scenarios.length,
      passed,
      failed,
      all_scenarios_passed: failed === 0,
    },
    p2_exit_ready: p2ExitReady,
    blocking_gaps: blockingGaps,
    real_shadow: {
      buy_der: shadow,
      real_gate: realGate,
      enforce_pilot: enforcePilot,
      project_hook: projectHook,
    },
    host_e2e: hostE2e,
    not_run: notRun,
  };
  writeFileSync(path.join(fixturesDir, 'dod-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(
    `\nP2 DoD scenarios: ${passed}/${scenarios.length} passed; exit_ready=${p2ExitReady}\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  for (const store of openStores) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
}