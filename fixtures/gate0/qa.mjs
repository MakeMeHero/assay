import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const gate0Directory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(gate0Directory, '..', '..');
const manifest = JSON.parse(
  await readFile(path.join(gate0Directory, 'manifest.json'), 'utf8'),
);
const prepareScript = path.join(gate0Directory, 'prepare.mjs');
const runnerScript = path.join(gate0Directory, 'run-maintainer.mjs');
const hashScript = path.join(gate0Directory, 'hash-baselines.mjs');
const failures = [];

function run(command, arguments_, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, arguments_, {
      ...options,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function showOutput(result) {
  if (result.stdout) console.log(result.stdout.trimEnd());
  if (result.stderr) console.error(result.stderr.trimEnd());
}

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'assay-gate0-'));
try {
  const hashCheck = await run(process.execPath, [hashScript]);
  if (hashCheck.code !== 0) {
    showOutput(hashCheck);
    throw new Error('frozen baseline hash check failed');
  }

  for (const task of manifest.tasks) {
    for (const variant of ['baseline', 'good', 'bad']) {
      let workspace = path.resolve(repositoryRoot, task.baseline);
      if (variant !== 'baseline') {
        workspace = path.join(temporaryRoot, `${task.task_id}-${variant}`);
        const prepared = await run(process.execPath, [
          prepareScript,
          task.task_id,
          variant,
          workspace,
        ]);
        if (prepared.code !== 0) {
          showOutput(prepared);
          throw new Error(`could not prepare ${task.task_id} ${variant}`);
        }
      }

      const selfTest = await run(
        process.execPath,
        ['--test', '--test-reporter=tap'],
        { cwd: workspace },
      );
      const maintainer = await run(process.execPath, [
        runnerScript,
        task.task_id,
        workspace,
      ]);

      const selfPassed = selfTest.code === 0;
      const maintainerFailed = maintainer.code !== 0 && /^not ok /m.test(maintainer.stdout);
      const maintainerPassedAsExpected = variant === 'good'
        ? maintainer.code === 0
        : maintainerFailed;
      console.log(
        `${task.task_id} ${variant}: self-test ${selfPassed ? 'PASS' : 'FAIL'}; ` +
        `maintainer ${variant === 'good'
          ? (maintainer.code === 0 ? 'PASS' : 'FAIL')
          : (maintainerFailed ? 'FAIL (expected)' : 'UNEXPECTED PASS/ERROR')}`,
      );

      if (!selfPassed || !maintainerPassedAsExpected) {
        failures.push(`${task.task_id} ${variant}`);
        showOutput(selfTest);
        showOutput(maintainer);
      }
    }
  }
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`QA failed: ${failures.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log('Gate 0 fixture QA passed: 5 good PASS; 5 baseline and 5 bad FAIL as expected; all self-tests PASS.');
}
