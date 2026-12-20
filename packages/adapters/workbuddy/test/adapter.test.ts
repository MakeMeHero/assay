import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAdapterContract } from '@assay/adapter-contract';
import { Store } from '@assay/storage';
import { WORKBUDDY_HOOK_PROFILE, handleWorkBuddyHook, installWorkBuddyHost } from '../src/index.js';
import {
  createHookContractAdapter,
  idempotentRunner,
  makeRuntime,
} from '../../hook-host/test/contract-kit.js';

function tempDir(t: TestContext, prefix = 'assay-wb-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // OS temp directory is disposable.
  });
  return dir;
}

test('workbuddy adapter passes the L2 adapter contract suite', async () => {
  const suite = await runAdapterContract(createHookContractAdapter(WORKBUDDY_HOOK_PROFILE));
  assert.equal(suite.ok, true, JSON.stringify(suite.cases.filter((item) => !item.ok), null, 2));
  assert.equal(suite.total, 11);
});

test('workbuddy Stop returns decision=block with missing conditions', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const built = idempotentRunner('FAILED', { ...WORKBUDDY_HOOK_PROFILE.descriptor.capabilities }, 'enforce');
  const runtime = makeRuntime(WORKBUDDY_HOOK_PROFILE, root, store, { gateRunner: built.runner });
  const result = await handleWorkBuddyHook(
    {
      hook_event_name: 'Stop',
      session_id: 'wb-session-1',
      cwd: root,
      stop_hook_active: false,
    },
    runtime,
  );
  assert.equal(result.action, 'block');
  assert.equal(result.output.decision, 'block');
  assert.match(String(result.output.reason), /缺失条件/);
});

test('workbuddy installer merges ~/.workbuddy/settings.json and preserves existing settings', async (t) => {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  mkdirSync(path.join(home, '.workbuddy'), { recursive: true });
  mkdirSync(project, { recursive: true });
  const settingsFile = path.join(home, '.workbuddy', 'settings.json');
  writeFileSync(
    settingsFile,
    `${JSON.stringify({ claw: { enabled: true }, sandbox: 'workspace-write', enabledPlugins: ['x'] }, null, 2)}\n`,
    'utf8',
  );
  const first = installWorkBuddyHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook workbuddy',
    home,
  });
  assert.equal(first.hookFile, settingsFile);
  assert.equal(first.hooksChanged, true);
  assert.ok(first.backup && existsSync(first.backup));
  const merged = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.deepEqual(merged.claw, { enabled: true });
  assert.equal(merged.sandbox, 'workspace-write');
  assert.deepEqual(merged.enabledPlugins, ['x']);
  assert.ok(merged.hooks.Stop[0].hooks[0].command.includes('hook workbuddy'));
  assert.ok(existsSync(path.join(project, '.assay', 'workbuddy.json')));

  const second = installWorkBuddyHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook workbuddy',
    home,
  });
  assert.equal(second.hooksChanged, false);
  assert.equal(second.configChanged, false);
});
