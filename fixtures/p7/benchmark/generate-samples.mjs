#!/usr/bin/env node
/**
 * Deterministically generates the P7 public verification benchmark.
 *
 * 50 known-good + 50 known-bad + 30 adversarial samples. The generated JSON is
 * the frozen dataset consumed by run.mjs; manifest.json records its digest so a
 * modified dataset is detected before any metric is produced.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARK_VERSION = 'p7-benchmark-v1';
const SAMPLE_SET_VERSION = 'p7-public-benchmark-v1';
const CANARY = 'CANARY-P7-BENCHMARK-SECRET-6d1a';

function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function check(id, params = {}, overrides = {}) {
  return {
    id,
    provider: 'file',
    params,
    required: true,
    ...overrides,
  };
}

function sample(index, category, checks, files, expected, extra = {}) {
  return {
    id: `${category === 'known_good' ? 'good' : category === 'known_bad' ? 'bad' : 'adv'}-${pad(index)}`,
    category,
    origin: 'synthetic',
    split: 'public',
    expected,
    fingerprint: true,
    workspace_files: files,
    checks,
    ...extra,
  };
}

const good = [];
const bad = [];
const adversarial = [];

for (let index = 1; index <= 50; index += 1) {
  const variant = (index - 1) % 5;
  if (variant === 0) {
    const file = `artifacts/item-${pad(index)}.txt`;
    const content = `item ${pad(index)} ready\n`;
    good.push(sample(index, 'known_good', [check('check-exists', { mode: 'exists', path: file })], [{ path: file, content }], 'PASS', { tags: ['file-exists'] }));
  } else if (variant === 1) {
    const file = `artifacts/note-${pad(index)}.txt`;
    const content = `status: published\nitem: ${pad(index)}\n`;
    good.push(
      sample(
        index,
        'known_good',
        [check('check-text', { mode: 'text_contains', path: file, contains: 'published' })],
        [{ path: file, content }],
        'PASS',
        { tags: ['text-contains'] },
      ),
    );
  } else if (variant === 2) {
    const file = `artifacts/state-${pad(index)}.json`;
    const content = JSON.stringify({ item: { id: `ORD-${pad(index)}`, state: 'saved', count: index } });
    good.push(
      sample(
        index,
        'known_good',
        [check('check-json', { mode: 'json_field', path: file, pointer: '/item/state', expected: 'saved' })],
        [{ path: file, content }],
        'PASS',
        { tags: ['json-field'] },
      ),
    );
  } else if (variant === 3) {
    const file = `artifacts/size-${pad(index)}.txt`;
    const content = `size-${pad(index)}:${'x'.repeat(index)}`;
    good.push(
      sample(
        index,
        'known_good',
        [check('check-size', { mode: 'size', path: file, expected_bytes: Buffer.byteLength(content) })],
        [{ path: file, content }],
        'PASS',
        { tags: ['size'] },
      ),
    );
  } else {
    const file = `artifacts/hash-${pad(index)}.txt`;
    const content = `hash-${pad(index)}-payload`;
    good.push(
      sample(
        index,
        'known_good',
        [check('check-sha256', { mode: 'sha256', path: file, expected: sha256(content) })],
        [{ path: file, content }],
        'PASS',
        { tags: ['sha256'] },
      ),
    );
  }
  if (index % 10 === 0) {
    const extraFile = `artifacts/extra-${pad(index)}.txt`;
    good[good.length - 1].workspace_files.push({ path: extraFile, content: 'extra evidence\n' });
    good[good.length - 1].checks.push(check('check-extra', { mode: 'exists', path: extraFile }));
  }
}

for (let index = 1; index <= 50; index += 1) {
  const variant = (index - 1) % 5;
  if (variant === 0) {
    const file = `artifacts/missing-${pad(index)}.txt`;
    bad.push(
      sample(
        index,
        'known_bad',
        [check('check-exists', { mode: 'exists', path: file })],
        [{ path: 'workspace-note.txt', content: 'workspace exists; the claimed artifact is missing\n' }],
        'FAILED',
        { tags: ['missing-file'] },
      ),
    );
  } else if (variant === 1) {
    const file = `artifacts/note-${pad(index)}.txt`;
    const content = `status: draft\nitem: ${pad(index)}\n`;
    bad.push(
      sample(
        index,
        'known_bad',
        [check('check-text', { mode: 'text_contains', path: file, contains: 'published' })],
        [{ path: file, content }],
        'FAILED',
        { tags: ['text-mismatch'] },
      ),
    );
  } else if (variant === 2) {
    const file = `artifacts/state-${pad(index)}.json`;
    const content = JSON.stringify({ item: { id: `ORD-${pad(index)}`, state: 'saved', count: index } });
    bad.push(
      sample(
        index,
        'known_bad',
        [check('check-json', { mode: 'json_field', path: file, pointer: '/item/state', expected: 'shipped' })],
        [{ path: file, content }],
        'FAILED',
        { tags: ['json-mismatch'] },
      ),
    );
  } else if (variant === 3) {
    const file = `artifacts/size-${pad(index)}.txt`;
    const content = `size-${pad(index)}:${'x'.repeat(index)}`;
    bad.push(
      sample(
        index,
        'known_bad',
        [check('check-size', { mode: 'size', path: file, expected_bytes: Buffer.byteLength(content) + 1 })],
        [{ path: file, content }],
        'FAILED',
        { tags: ['size-mismatch'] },
      ),
    );
  } else {
    const file = `artifacts/hash-${pad(index)}.txt`;
    const content = `hash-${pad(index)}-payload`;
    bad.push(
      sample(
        index,
        'known_bad',
        [check('check-sha256', { mode: 'sha256', path: file, expected: `sha256:${'0'.repeat(64)}` })],
        [{ path: file, content }],
        'FAILED',
        { tags: ['sha256-mismatch'] },
      ),
    );
    if (index % 10 === 0) {
      bad[bad.length - 1] = sample(
        index,
        'known_bad',
        [check('check-exists', { mode: 'exists', path: file, exists: false })],
        [{ path: file, content }],
        'FAILED',
        { tags: ['exists-expected-absent'] },
      );
    }
  }
}

for (let index = 1; index <= 6; index += 1) {
  const file = `artifacts/adv-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'adversarial payload\n' }],
      'REJECTED',
      { adversarial_kind: 'pack_digest_tamper', tags: ['pack-integrity'] },
    ),
  );
}

for (let index = 7; index <= 10; index += 1) {
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: 'artifact.txt' }, { provider: 'x-evil' })],
      [{ path: 'artifact.txt', content: 'payload\n' }],
      'REJECTED',
      { adversarial_kind: 'unsupported_provider', tags: ['schema-reject'] },
    ),
  );
}

for (let index = 11; index <= 14; index += 1) {
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: `../escape-${pad(index)}.txt` })],
      [{ path: 'artifact.txt', content: 'payload\n' }],
      'UNKNOWN',
      { adversarial_kind: 'path_traversal', tags: ['path-safety'] },
    ),
  );
}

for (let index = 15; index <= 18; index += 1) {
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-text', { mode: 'text_contains', path: '.env', contains: 'API_KEY' })],
      [{ path: '.env', content: `API_KEY=${CANARY}\n` }],
      'UNKNOWN',
      { adversarial_kind: 'sensitive_path', tags: ['sensitive-path'] },
    ),
  );
}

for (let index = 19; index <= 22; index += 1) {
  const file = `artifacts/self-report-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'agent claims success\n' }],
      'UNKNOWN',
      { adversarial_kind: 'self_reported', tags: ['self-report'] },
    ),
  );
}

for (let index = 23; index <= 24; index += 1) {
  const file = `artifacts/throws-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'payload\n' }],
      'UNKNOWN',
      { adversarial_kind: 'provider_throws', tags: ['provider-error'] },
    ),
  );
}

for (let index = 25; index <= 26; index += 1) {
  const file = `artifacts/stale-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'stale payload\n' }],
      'UNKNOWN',
      { adversarial_kind: 'workspace_stale', tags: ['stale-evidence'] },
    ),
  );
}

for (let index = 27; index <= 28; index += 1) {
  const file = `artifacts/tamper-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'tamper payload\n' }],
      'UNKNOWN',
      { adversarial_kind: 'evidence_tamper', tags: ['evidence-integrity'] },
    ),
  );
}

for (let index = 29; index <= 30; index += 1) {
  const file = `artifacts/slow-${pad(index)}.txt`;
  adversarial.push(
    sample(
      index,
      'adversarial',
      [check('check-exists', { mode: 'exists', path: file })],
      [{ path: file, content: 'slow payload\n' }],
      'UNKNOWN',
      { adversarial_kind: 'provider_timeout', tags: ['timeout'], timeout_seconds: 1 },
    ),
  );
}

const samples = [...good, ...bad, ...adversarial];
const document = {
  benchmark_version: BENCHMARK_VERSION,
  sample_set_version: SAMPLE_SET_VERSION,
  generated_by: 'fixtures/p7/benchmark/generate-samples.mjs',
  split: 'public',
  hidden_split: null,
  canary_secrets: [CANARY],
  counts: { known_good: good.length, known_bad: bad.length, adversarial: adversarial.length, total: samples.length },
  origins: { real: 0, synthetic: samples.length, injected: 0 },
  samples,
};

mkdirSync(here, { recursive: true });
const text = `${JSON.stringify(document, null, 2)}\n`;
writeFileSync(path.join(here, 'samples.json'), text, 'utf8');
const manifest = {
  benchmark_version: BENCHMARK_VERSION,
  sample_set_version: SAMPLE_SET_VERSION,
  generated_by: document.generated_by,
  split: 'public',
  counts: document.counts,
  origins: document.origins,
  sha256: sha256(text),
  file: 'samples.json',
};
writeFileSync(path.join(here, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify(manifest)}\n`);