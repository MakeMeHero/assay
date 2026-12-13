import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/index.js';

function minimalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['SYSTEMROOT', 'TEMP', 'TMP']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).trimStart().charAt(0);
      return state !== 'Z';
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
      return state.length > 0 && !state.startsWith('Z');
    } catch {
      return false;
    }
  }
  return true;
}

function forceKill(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // Already gone.
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function setup(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-tree-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('timeout kills the entire process tree', async (t) => {
  const root = await setup(t);
  const pidFile = path.join(root, 'grandchild.pid');
  const script = path.join(root, 'parent.mjs');
  await writeFile(
    script,
    `import { spawn } from 'node:child_process';\n` +
      `import { writeFileSync } from 'node:fs';\n` +
      `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });\n` +
      `writeFileSync(process.argv[2], String(child.pid));\n` +
      `setTimeout(() => {}, 60000);\n`,
  );

  const result = await runProcess({
    command: 'node',
    args: [script, pidFile],
    cwd: root,
    env: minimalEnv(),
    // The chain is helper (.NET) -> node parent -> spawn grandchild -> write pid.
    // It takes roughly 0.4 s on an idle machine and well over 1 s under load, so a
    // 1 s budget timed out before the grandchild existed. The budget only needs to
    // be long enough for the grandchild to be spawned; the assertion is about the kill.
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    useJobObject: true,
  });

  assert.equal(result.timedOut, true);
  const written = await waitFor(() => existsSync(pidFile), 3000);
  assert.equal(written, true);
  const grandchild = Number((await readFile(pidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(grandchild) && grandchild > 0);

  const died = await waitFor(() => !alive(grandchild), 5000);
  if (!died) forceKill(grandchild);
  assert.equal(died, true, `grandchild ${grandchild} survived process-tree termination`);
});

test('non-absolute and shell-script commands are rejected without a shell', async (t) => {
  const root = await setup(t);
  const badRelative = await runProcess({
    command: 'echo',
    args: ['hello'],
    cwd: root,
    env: minimalEnv(),
    timeoutMs: 2000,
  });
  assert.equal(badRelative.spawnError?.code, 'INVALID_COMMAND');

  const scriptPath = path.join(root, 'evil.cmd');
  await writeFile(scriptPath, '@echo off\r\necho hacked\r\n');
  const badExtension = await runProcess({
    command: scriptPath,
    args: [],
    cwd: root,
    env: minimalEnv(),
    timeoutMs: 2000,
  });
  assert.equal(badExtension.spawnError?.code, 'INVALID_COMMAND');
});
