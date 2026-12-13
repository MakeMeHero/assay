import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const cli = path.join(repo, 'packages/cli/dist/index.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'assay-devops-demo-'));
const project = path.join(root, 'project');
const workspace = path.join(project, 'workspace');
const children = [];

function runAssay(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 120000,
  });
}

function startService(file, port) {
  const child = spawn(process.execPath, [path.join(workspace, file)], {
    cwd: workspace,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // service is still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`service did not become ready: ${url}`);
}

async function stopService(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  // Termination is asynchronous on Windows; the child keeps its working directory
  // locked until it has really exited, so deleting the workspace must wait for it.
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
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
  await cp(here, workspace, {
    recursive: true,
    filter: (source) => !source.endsWith('run.mjs') && !source.endsWith('README.md'),
  });
  await cp(path.join(here, 'pack.yaml'), path.join(project, 'pack.yaml'));
  const init = runAssay(['init']);
  expect(init, 0, 'init');

  startService('service.mjs', 18080);
  await waitFor('http://127.0.0.1:18080/health');

  process.stdout.write('Step 1: Agent claims deployment success (self-reported, no evidence yet).\n');
  process.stdout.write('  ASSAY sees: no independent evidence; a claim alone cannot be PASS.\n');

  const failed = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'pack.yaml', '--workspace', 'workspace']);
  expect(failed, 1, 'version mismatch');
  const failedId = /run_[0-9a-f]{32}/.exec(failed.stdout)?.[0];
  printReport(failedId, 'version mismatch');
  process.stdout.write('Step 2: /health is ok but /version is still 1.1.0 -> FAILED.\n');

  await writeFile(path.join(workspace, 'state.json'), '{"version":"1.2.0"}\n', 'utf8');
  const unknown = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'pack.yaml', '--workspace', 'workspace']);
  expect(unknown, 2, 'migration evidence unavailable');
  const unknownId = /run_[0-9a-f]{32}/.exec(unknown.stdout)?.[0];
  printReport(unknownId, 'migration evidence unavailable');
  process.stdout.write('Step 3: version is correct but migration evidence is unavailable -> UNKNOWN.\n');

  startService('migration-service.mjs', 18081);
  await waitFor('http://127.0.0.1:18081/migration-status');
  const passed = runAssay(['pack', 'run', '--mode', 'audit', '--pack', 'pack.yaml', '--workspace', 'workspace']);
  expect(passed, 0, 'all checks pass');
  const passedId = /run_[0-9a-f]{32}/.exec(passed.stdout)?.[0];
  printReport(passedId, 'all checks pass');
  process.stdout.write('Step 4: migration service is available -> PASS; report lists unverifiable production checks.\n');
  process.stdout.write('\nDemo complete. No production endpoint was contacted.\n');
} finally {
  for (const child of children) await stopService(child);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}