import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAdapterContract } from '@assay/adapter-contract';
import { Store } from '@assay/storage';
import { CURSOR_HOOK_PROFILE, handleCursorHook, installCursorHost } from '../src/index.js';
import {
  createHookContractAdapter,
  idempotentRunner,
  makeRuntime,
} from '../../hook-host/test/contract-kit.js';

function tempDir(t: TestContext, prefix = 'assay-cursor-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // OS temp directory is disposable.
  });
  return dir;
}

test('cursor adapter passes the L2 adapter contract suite', async () => {
  const suite = await runAdapterContract(createHookContractAdapter(CURSOR_HOOK_PROFILE));
  assert.equal(suite.ok, true, JSON.stringify(suite.cases.filter((item) => !item.ok), null, 2));
  assert.equal(suite.total, 11);
});

test('cursor Stop continues with followup_message and no Claude-style decision field', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const built = idempotentRunner('FAILED', { ...CURSOR_HOOK_PROFILE.descriptor.capabilities }, 'enforce');
  const runtime = makeRuntime(CURSOR_HOOK_PROFILE, root, store, { gateRunner: built.runner });
  const result = await handleCursorHook(
    { conversation_id: 'cursor-conversation-1', status: 'completed', loop_count: 0, cwd: root },
    runtime,
    { event: 'stop' },
  );
  assert.equal(result.action, 'block');
  assert.equal(typeof result.output.followup_message, 'string');
  assert.match(String(result.output.followup_message), /缺失条件/);
  assert.equal('decision' in result.output, false);
});

test('cursor Stop ignores aborted or errored turns', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  let calls = 0;
  const runtime = makeRuntime(CURSOR_HOOK_PROFILE, root, store, {
    gateRunner: async () => {
      calls += 1;
      throw new Error('gate must not run for aborted turns');
    },
  });
  for (const status of ['aborted', 'error']) {
    const result = await handleCursorHook(
      { conversation_id: 'cursor-conversation-2', status, loop_count: 0, cwd: root },
      runtime,
      { event: 'stop' },
    );
    assert.equal(result.action, 'allow');
    assert.deepEqual(result.output, {});
  }
  assert.equal(calls, 0);
});

test('cursor installer merges project .cursor/hooks.json and preserves existing entries', async (t) => {
  const root = tempDir(t);
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.cursor'), { recursive: true });
  const hooksFile = path.join(project, '.cursor', 'hooks.json');
  writeFileSync(
    hooksFile,
    `${JSON.stringify(
      {
        version: 1,
        hooks: {
          postToolUse: [{ command: 'existing-formatter', matcher: '^Write$', timeout: 5 }],
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const first = installCursorHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook cursor stop',
  });
  assert.equal(first.hooksChanged, true);
  assert.ok(first.backup && existsSync(first.backup));
  const merged = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.equal(merged.version, 1);
  assert.equal(merged.hooks.postToolUse[0].command, 'existing-formatter');
  assert.equal(merged.hooks.stop.length, 1);
  assert.equal(merged.hooks.stop[0].command, 'node "C:/assay/cli.js" hook cursor stop');
  assert.equal(merged.hooks.stop[0].loop_limit, 5);
  const config = JSON.parse(readFileSync(path.join(project, '.assay', 'cursor.json'), 'utf8'));
  assert.equal(config.task_id, 'cursor-task');

  const second = installCursorHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook cursor stop',
  });
  assert.equal(second.hooksChanged, false);
  assert.equal(second.configChanged, false);
});

test('cursor installer supports user-level global hook file only when requested', async (t) => {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const result = installCursorHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook cursor stop',
    global: true,
    home,
  });
  assert.equal(result.hookFile, path.join(home, '.cursor', 'hooks.json'));
  assert.ok(existsSync(result.hookFile));
  assert.equal(existsSync(path.join(project, '.cursor', 'hooks.json')), false);
});
