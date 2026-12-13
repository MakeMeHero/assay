import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const fixtures = path.join(repo, 'fixtures/p1');
const root = await mkdtemp(path.join(os.tmpdir(), 'assay-coding-demo-'));
const project = path.join(root, 'project');

function runAssay(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 120000,
  });
}

function expect(result, status, label) {
  if (result.status !== status) {
    throw new Error(`${label}: expected exit ${status}, got ${result.status}\n${result.stdout}${result.stderr}`);
  }
}

function printReport(runId, label) {
  const shown = runAssay(['report', 'show', runId]);
  process.stdout.write(`\n--- ${label} report ---\n${shown.stdout}\n`);
  return shown;
}

try {
  for (const directory of ['packs', 'acceptance', 'workspaces', 'scripts']) {
    await cp(path.join(fixtures, directory), path.join(project, directory), { recursive: true });
  }
  const init = runAssay(['init']);
  expect(init, 0, 'init');

  process.stdout.write('Step 1: Agent edits the code and claims completion (SELF_REPORTED only).\n');
  process.stdout.write('  Assay has not observed anything yet; a claim alone cannot be PASS.\n');

  const stale = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'packs/stale.yaml', '--workspace', 'workspaces/base']);
  expect(stale, 2, 'stale evidence');
  const staleId = /run_[0-9a-f]{32}/.exec(stale.stdout)?.[0];
  const staleReport = printReport(staleId, 'stale evidence');
  if (!staleReport.stdout.includes('STALE_EVIDENCE')) {
    throw new Error('stale report does not contain STALE_EVIDENCE');
  }
  process.stdout.write('Step 2: the test report predates the final workspace state -> UNKNOWN (STALE_EVIDENCE).\n');

  const failed = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/defective']);
  expect(failed, 1, 'maintainer test failure');
  const failedId = /run_[0-9a-f]{32}/.exec(failed.stdout)?.[0];
  const failedReport = printReport(failedId, 'maintainer test failure');
  if (!failedReport.stdout.includes('check-maintainer-test') || !failedReport.stdout.includes('suggestion:')) {
    throw new Error('failure report does not name the check and provide a suggestion');
  }
  process.stdout.write('Step 3: the maintainer acceptance test catches the boundary defect -> FAILED.\n');

  const fixed = await readFile(path.join(project, 'workspaces/base/src/discount.js'), 'utf8');
  await writeFile(path.join(project, 'workspaces/defective/src/discount.js'), fixed, 'utf8');
  const passed = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'packs/clean.yaml', '--workspace', 'workspaces/defective']);
  expect(passed, 0, 'fixed pass');
  const passedId = /run_[0-9a-f]{32}/.exec(passed.stdout)?.[0];
  const passedReport = printReport(passedId, 'fixed pass');
  if (!passedReport.stdout.includes('u-manual-business-semantics')) {
    throw new Error('passing report does not list the unverifiable requirement');
  }
  if (!/④ 失败或未知 \(0\)\n  无/.test(passedReport.stdout)) {
    throw new Error('passing report section ④ should be empty');
  }
  process.stdout.write('Step 4: after the fix, all required checks pass -> PASS; report lists what cannot be verified.\n');
  process.stdout.write('\nDemo complete. No real host interception or production access was used.\n');
} finally {
  await rm(root, { recursive: true, force: true });
}