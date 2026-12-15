import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cliPackageVersion, resolveCliInvocation } from '../dist/hosts.js';

test('resolveCliInvocation references a persistent CLI directly', () => {
  const original = process.argv[1];
  try {
    const persistent = path.resolve('packages/cli/dist/index.js');
    process.argv[1] = persistent;
    const invocation = resolveCliInvocation();
    assert.equal(invocation.command, 'node');
    assert.equal(invocation.args[0], persistent);
  } finally {
    process.argv[1] = original;
  }
});

test('resolveCliInvocation pins the published version when running from an npx cache', () => {
  const original = process.argv[1];
  try {
    process.argv[1] = path.join(path.sep, 'tmp', '_npx', 'abc123', 'node_modules', '@makemehero008', 'assay', 'dist', 'assay.js');
    const invocation = resolveCliInvocation();
    assert.equal(invocation.command, 'npx');
    assert.deepEqual(invocation.args, ['-y', `@makemehero008/assay@${cliPackageVersion()}`]);
  } finally {
    process.argv[1] = original;
  }
});

test('resolveCliInvocation honours an explicit --cli-path', () => {
  const invocation = resolveCliInvocation({ cliPath: 'packages/cli/dist/index.js' });
  assert.equal(invocation.command, 'node');
  assert.equal(invocation.args[0], path.resolve('packages/cli/dist/index.js'));
});
