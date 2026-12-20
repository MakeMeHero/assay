import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAdapterContract } from '@assay/adapter-contract';
import { Store } from '@assay/storage';
import { CODEX_HOOK_PROFILE, handleCodexHook, installCodexHost } from '../src/index.js';
import {
  createHookContractAdapter,
  idempotentRunner,
  makeRuntime,
} from '../../hook-host/test/contract-kit.js';

function tempDir(t: TestContext, prefix = 'assay-codex-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // OS temp directory is disposable.
  });
  return dir;
}

test('codex adapter passes the L2 adapter contract suite', async () => {
  const suite = await runAdapterContract(createHookContractAdapter(CODEX_HOOK_PROFILE));
  assert.equal(suite.ok, true, JSON.stringify(suite.cases.filter((item) => !item.ok), null, 2));
  assert.equal(suite.total, 11);
});

test('codex Stop blocks with decision=block and reason, with or without hook_event_name', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const built = idempotentRunner('FAILED', { ...CODEX_HOOK_PROFILE.descriptor.capabilities }, 'enforce');
  const runtime = makeRuntime(CODEX_HOOK_PROFILE, root, store, { gateRunner: built.runner });
  const result = await handleCodexHook(
    { session_id: 'codex-session-1', stop_hook_active: false, cwd: root },
    runtime,
    { event: 'Stop' },
  );
  assert.equal(result.action, 'block');
  assert.equal(result.output.decision, 'block');
  assert.match(String(result.output.reason), /缺失条件/);
  assert.equal(result.decision?.verdict, 'FAILED');
});

test('codex hook without event override ignores unnamed payloads', async (t) => {
  const root = tempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const runtime = makeRuntime(CODEX_HOOK_PROFILE, root, store, {
    gateRunner: async () => {
      throw new Error('gate must not run for unnamed events');
    },
  });
  const result = await handleCodexHook({ session_id: 'codex-session-2', cwd: root }, runtime);
  assert.equal(result.action, 'allow');
  assert.deepEqual(result.output, {});
});

test('codex installer merges ~/.codex/hooks.json preserving existing hooks and commandWindows', async (t) => {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  mkdirSync(project, { recursive: true });
  const hooksFile = path.join(home, '.codex', 'hooks.json');
  const existingHooks = {
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: 'existing stop hook',
              commandWindows: 'cmd /c existing-stop.cmd',
              timeout: 30,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(hooksFile, `${JSON.stringify(existingHooks, null, 2)}\n`, 'utf8');
  const first = installCodexHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook codex Stop',
    home,
  });
  assert.equal(first.hookFile, hooksFile);
  assert.equal(first.hooksChanged, true);
  assert.ok(first.backup && existsSync(first.backup));
  const merged = JSON.parse(readFileSync(hooksFile, 'utf8'));
  const commands = merged.hooks.Stop.flatMap((entry: { hooks: Array<{ command: string }> }) =>
    entry.hooks.map((hook) => hook.command),
  );
  assert.ok(commands.includes('existing stop hook'));
  assert.ok(commands.includes('node "C:/assay/cli.js" hook codex Stop'));
  const existingEntry = merged.hooks.Stop[0].hooks[0];
  assert.equal(existingEntry.commandWindows, 'cmd /c existing-stop.cmd');
  assert.equal(merged.hooks.Stop.length, 2);
  assert.ok(existsSync(path.join(project, '.assay', 'codex.json')));

  const second = installCodexHost({
    projectRoot: project,
    cliCommand: 'node "C:/assay/cli.js" hook codex Stop',
    home,
  });
  assert.equal(second.hooksChanged, false);
  assert.equal(second.configChanged, false);
});
