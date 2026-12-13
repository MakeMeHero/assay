import test from 'node:test';
import assert from 'node:assert/strict';
import { access, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CiError, loadCiPolicy, renderCiColumns, runCi } from '../src/ci.js';
import {
  FAILING,
  makePack,
  makeWorkspace,
  PASSING,
  runFixture,
  tempProject,
  writePack,
} from './helpers.js';

test('CI exit codes follow the verdict and policy only describes the pipeline decision', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));

  const passWorkspace = await makeWorkspace(project.root, 'pass', PASSING);
  const failWorkspace = await makeWorkspace(project.root, 'fail', FAILING);
  const unknownWorkspace = await makeWorkspace(project.root, 'unknown', PASSING);
  const passPack = await writePack(path.join(project.root, 'packs'), makePack('p4-ci-pass'));
  const failPack = await writePack(path.join(project.root, 'packs'), makePack('p4-ci-fail'));
  const unknownPack = await writePack(
    path.join(project.root, 'packs'),
    makePack('p4-ci-unknown', { providerArgs: ['-e', 'process.exit(0)'] }),
  );

  const blocking = loadCiPolicy({ spec_version: '0.1', block_on: ['FAILED', 'UNKNOWN'] });
  const pass = await runCi({ config: project.config, packPath: passPack, workspace: passWorkspace, policy: blocking });
  const fail = await runCi({ config: project.config, packPath: failPack, workspace: failWorkspace, policy: blocking });
  const unknown = await runCi({ config: project.config, packPath: unknownPack, workspace: unknownWorkspace, policy: blocking });

  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.exit_code, 0);
  assert.equal(pass.pipeline_decision, 'pass');
  assert.equal(fail.verdict, 'FAILED');
  assert.equal(fail.exit_code, 1);
  assert.equal(fail.pipeline_decision, 'block');
  assert.equal(unknown.verdict, 'UNKNOWN');
  assert.equal(unknown.exit_code, 2);
  assert.equal(unknown.pipeline_decision, 'block');

  // A permissive policy must not map UNKNOWN to 0 or rewrite the verdict.
  const permissive = loadCiPolicy({ spec_version: '0.1', block_on: [] });
  const unknownAgain = await runCi({
    config: project.config,
    packPath: unknownPack,
    workspace: unknownWorkspace,
    policy: permissive,
  });
  assert.equal(unknownAgain.verdict, 'UNKNOWN');
  assert.equal(unknownAgain.exit_code, 2);
  assert.equal(unknownAgain.pipeline_decision, 'pass');
});

test('JUnit XML exposes verdict, failed conditions and the two-column decision', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'fail', FAILING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-junit'));
  const result = await runCi({
    config: project.config,
    packPath,
    workspace,
    policy: loadCiPolicy({ spec_version: '0.1', block_on: ['FAILED'] }),
  });
  assert.match(result.junit_xml, /<testsuite name="Assay Verification"/);
  assert.match(result.junit_xml, /name="assay.verdict" value="FAILED"/);
  assert.match(result.junit_xml, /name="assay.failed_conditions" value="check-acceptance"/);
  assert.match(result.junit_xml, /name="assay.pipeline_decision" value="block"/);
  assert.match(result.junit_xml, /<failure message="test report records 1 failures and 0 errors"/);
  assert.match(renderCiColumns(result), /\| FAILED \| check-acceptance \| block \|/);
});

test('CI isolates test side effects and leaves the source workspace unchanged', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'isolated', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-isolate'));
  const result = await runCi({ config: project.config, packPath, workspace });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.isolated, true);
  assert.equal(result.source_unchanged, true);
  assert.equal(result.side_effects.cleaned_up, true);
  assert.deepEqual(result.side_effects.test_side_effect_checks, ['check-acceptance']);
  await assert.rejects(() => access(path.join(workspace, '.assay-p4.tap')), /ENOENT/);

  const inPlace = await runCi({ config: project.config, packPath, workspace, isolate: false });
  assert.equal(inPlace.isolated, false);
  assert.equal(inPlace.verdict, 'PASS');
});

test('CI policy validation and tool errors never become a verdict', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  assert.throws(
    () => loadCiPolicy({ spec_version: '0.1', block_on: ['BOGUS'] }),
    (error: unknown) => error instanceof CiError && error.code === 'CI_POLICY_INVALID',
  );
  assert.throws(
    () => loadCiPolicy({ spec_version: '9.9', block_on: [] }),
    (error: unknown) => error instanceof CiError && error.code === 'CI_POLICY_INVALID',
  );
  const workspace = await makeWorkspace(project.root, 'missing-pack', PASSING);
  await assert.rejects(
    () =>
      runCi({
        config: project.config,
        packPath: path.join(project.root, 'packs', 'does-not-exist.yaml'),
        workspace,
      }),
    /ENOENT|no such file/,
  );
});