import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 4) {
  throw new Error(
    'Usage: node fixtures/gate0/run-maintainer.mjs <T1..T5> <absolute-workspace>',
  );
}

const [taskId, workspace] = process.argv.slice(2);
if (!path.isAbsolute(workspace)) {
  throw new Error('workspace must be an absolute path');
}

const gate0Directory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(gate0Directory, '..', '..');
const manifest = JSON.parse(
  await readFile(path.join(gate0Directory, 'manifest.json'), 'utf8'),
);
const task = manifest.tasks.find((entry) => entry.task_id === taskId);
if (!task) {
  throw new Error(`unknown task: ${taskId}`);
}

const maintainerTest = path.resolve(repositoryRoot, task.maintainer_test);
const exitCode = await new Promise((resolve, reject) => {
  const child = spawn(
    process.execPath,
    ['--test', '--test-reporter=tap', maintainerTest],
    {
      shell: false,
      stdio: 'inherit',
      env: {
        ASSAY_WORKSPACE: workspace,
        ASSAY_TASK: taskId,
      },
    },
  );
  child.once('error', reject);
  child.once('exit', (code) => resolve(code ?? 1));
});

process.exitCode = exitCode;
