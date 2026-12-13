import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '@assay/storage';
import { validateSampleDocument } from '@assay/schemas';
import {
  approveSample,
  listSampleCandidates,
  loadSampleLibrary,
  SampleError,
} from '../src/samples.js';
import { buildRedactionRules, redactValue } from '../src/redact.js';
import { FAILING, makePack, makeWorkspace, PASSING, runFixture, tempProject, writePack } from './helpers.js';

test('redaction removes workspace paths and secret shapes before export', () => {
  const rules = buildRedactionRules({ workspace: 'C:\\work\\repo' });
  const redacted = redactValue(
    {
      path: 'C:\\work\\repo\\src\\module.js',
      nested: ['token=supersecretvalue', 'Authorization: Bearer abcdefghijklmnop'],
    },
    rules,
  );
  const text = JSON.stringify(redacted.value);
  assert.equal(text.includes('C:\\\\work\\\\repo'), false);
  assert.equal(text.includes('supersecretvalue'), false);
  assert.equal(text.includes('abcdefghijklmnop'), false);
  assert.equal(text.includes('<workspace>'), true);
  assert.ok(redacted.rules.some((item) => item.rule === 'workspace_path'));
});

test('failure-to-dataset: candidates require approval and become approved samples', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', FAILING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-sample'));
  const ci = await runFixture(project, packPath, workspace);
  assert.equal(ci.verdict, 'FAILED');

  const store = new Store(project.config.database);
  try {
    const candidates = listSampleCandidates(store);
    const candidate = candidates.find((item) => item.run_id === ci.run_id);
    assert.ok(candidate);
    assert.equal(candidate.suggested_category, 'known_bad');
    assert.equal(candidate.verdict, 'FAILED');
    assert.deepEqual(candidate.selected_because, ['FAILED']);

    await assert.rejects(
      () =>
        approveSample({
          store,
          evidenceDir: project.config.evidenceDir,
          runId: ci.run_id,
          workspace,
          category: 'known_bad',
          sampleOrigin: 'real',
          reviewer: '',
          approvalBasis: 'reviewed failure',
          outDir: path.join(project.root, 'samples'),
        }),
      (error: unknown) => error instanceof SampleError && error.code === 'REVIEWER_REQUIRED',
    );

    const sample = await approveSample({
      store,
      evidenceDir: project.config.evidenceDir,
      runId: ci.run_id,
      workspace,
      category: 'known_bad',
      sampleOrigin: 'real',
      reviewer: 'P4 QA (AI agent proxy, authorized by project owner Mr.Li)',
      approvalBasis: 'Reviewed the failing check and confirmed the expected FAILED verdict',
      outDir: path.join(project.root, 'samples'),
    });
    assert.equal(sample.sample_id, `sample_${ci.run_id}`);
    assert.equal(sample.expected_verdict, 'FAILED');
    assert.equal(sample.reproducible_state, 'exact');
    assert.equal(sample.redaction.status, 'completed');
  } finally {
    store.close();
  }

  const library = await loadSampleLibrary(path.join(project.root, 'samples'));
  assert.equal(library.total, 1);
  assert.equal(library.counts.known_bad, 1);
  assert.equal(library.real_count, 1);
  assert.equal(library.origins.real, 1);
});

test('sample library rejects tampered bundles and unapproved metadata', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-sample-tamper'));
  const ci = await runFixture(project, packPath, workspace);
  const store = new Store(project.config.database);
  let sampleDir = '';
  try {
    const sample = await approveSample({
      store,
      evidenceDir: project.config.evidenceDir,
      runId: ci.run_id,
      workspace,
      category: 'known_good',
      sampleOrigin: 'synthetic',
      reviewer: 'P4 QA (AI agent proxy)',
      approvalBasis: 'Reviewed passing sample metadata',
      outDir: path.join(project.root, 'samples'),
    });
    sampleDir = path.join(project.root, 'samples', sample.sample_id);
    const document = JSON.parse(await readFile(path.join(sampleDir, 'sample.json'), 'utf8')) as Record<string, unknown>;
    assert.throws(
      () => validateSampleDocument({ ...document, approved_by: '' }),
      /sample (schema|semantic) validation failed/,
    );
    assert.throws(
      () => validateSampleDocument({ ...document, category: 'known_good', expected_verdict: 'FAILED' }),
      /sample semantic validation failed/,
    );
  } finally {
    store.close();
  }

  const bundleFile = path.join(sampleDir, 'evidence-bundle.json');
  const bundle = JSON.parse(await readFile(bundleFile, 'utf8')) as { verdict: { verdict: string } };
  bundle.verdict.verdict = 'FAILED';
  await writeFile(bundleFile, JSON.stringify(bundle), 'utf8');
  await assert.rejects(
    () => loadSampleLibrary(path.join(project.root, 'samples')),
    (error: unknown) => error instanceof SampleError && error.code === 'SAMPLE_EVIDENCE_DIGEST_MISMATCH',
  );
});