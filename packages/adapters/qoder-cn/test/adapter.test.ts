import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAdapterContract } from '@assay/adapter-contract';
import { Store } from '@assay/storage';
import {
  QODER_CN_HOOK_PROFILE,
  handleQoderCnHook,
  installQoderCnHost,
} from '../src/index.js';
import {
  createHookContractAdapter,
  idempotentRunner,
  makeRuntime,
} from '../../hook-host/test/contract-kit.js';

function tempDir(t: TestContext, prefix = 'assay-qoder-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // OS temp directory is disposable.
  });
  return dir;
}

test('qoder-cn adapter passes the L2 adapter contract suite', async () => {
  const suite = await runAdapterContract(createHookContractAdapter(QODER_CN_HOOK_PROFILE));
  assert.equal(suite.ok, true, JSON.stringify(suite.cases.filter((item) => !item.ok), null, 2));
  assert.equal(suite.total, 11);
});

test('qoder-cn Stop blocks a FAILED verdict with missing conditions in the same context', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const built = idempotentRunner('FAILED', { ...QODER_CN_HOOK_PROFILE.descriptor.capabilities }, 'enforce');
  const runtime = makeRuntime(QODER_CN_HOOK_PROFILE, root, store, { gateRunner: built.runner });
  const result = await handleQoderCnHook(
    {
      hook_event_name: 'Stop',
      session_id: 'qoder-session-1',
      stop_hook_active: true,
      cwd: root,
      last_assistant_message: 'done',
    },
    runtime,
  );
  assert.equal(result.action, 'block');
  assert.equal(result.output.decision, 'block');
  assert.match(String(result.output.reason), /缺失条件/);
  assert.match(String(result.output.reason), /check-contract/);
  assert.equal(result.decision?.verdict, 'FAILED');
});

test('qoder-cn installer merges project .qoder/settings.json without losing existing hooks', async (t) => {
  const root = tempDir(t);
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.qoder'), { recursive: true });
  const settingsFile = path.join(project, '.qoder', 'settings.json');
  const existing = {
    model: 'auto',
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'user-stop-hook' }] }],
    },
  };
  writeFileSync(settingsFile, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');

  const first = installQoderCnHost({
    projectRoot: project,
    packPath: null,
    cliCommand: 'node "C:/assay/cli.js" hook qoder-cn',
  });
  assert.equal(first.configChanged, true);
  assert.equal(first.hooksChanged, true);
  assert.ok(first.backup && existsSync(first.backup));
  const config = JSON.parse(readFileSync(path.join(project, '.assay', 'qoder-cn.json'), 'utf8'));
  assert.equal(config.task_id, 'qoder-cn-task');
  assert.equal(config.pack, 'pack.yaml');
  assert.equal(config.mode, 'audit');
  const merged = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(merged.model, 'auto');
  const stopCommands = merged.hooks.Stop.flatMap((entry: { hooks: Array<{ command: string }> }) =>
    entry.hooks.map((hook) => hook.command),
  );
  assert.ok(stopCommands.includes('user-stop-hook'));
  assert.ok(stopCommands.includes('node "C:/assay/cli.js" hook qoder-cn'));
  assert.ok(merged.hooks.UserPromptSubmit?.length > 0);
  assert.ok(merged.hooks.PostToolUse?.length > 0);
  assert.ok(merged.hooks.SessionEnd?.length > 0);

  const second = installQoderCnHost({
    projectRoot: project,
    packPath: null,
    cliCommand: 'node "C:/assay/cli.js" hook qoder-cn',
  });
  assert.equal(second.configChanged, false);
  assert.equal(second.hooksChanged, false);
  assert.equal(second.backup, null);
  const backups = readdirSync(path.join(project, '.qoder')).filter((name) => name.includes('.assay-bak-'));
  assert.equal(backups.length, 1);
});

test('qoder-cn installer supports user-level ~/.qoder-cn/settings.json', async (t) => {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const result = installQoderCnHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook qoder-cn',
    global: true,
    home,
  });
  assert.equal(result.hookFile, path.join(home, '.qoder-cn', 'settings.json'));
  assert.ok(existsSync(result.hookFile));
});
