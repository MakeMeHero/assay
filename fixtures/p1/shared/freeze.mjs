import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADVERSARIAL_SAMPLES, FAMILIES, FAMILIES_VERSION } from './families.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(here, 'manifest.json');
const checkOnly = process.argv.includes('--check');
const approveIndex = process.argv.indexOf('--approve');
const approver = approveIndex === -1 ? null : (process.argv[approveIndex + 1] ?? '').trim();
if (approveIndex !== -1 && approver.length === 0) {
  throw new Error('--approve requires a non-empty approver name');
}
if (checkOnly && approver) {
  throw new Error('--approve cannot be combined with --check');
}

const THRESHOLDS = {
  known_correct_min: 20,
  known_wrong_min: 20,
  adversarial_min: 10,
  false_accept_max_ratio: 0,
  false_reject_max_ratio: 0.05,
  unknown_max_ratio_correct: 0.2,
  pack_generation_pass_ratio_min: 0.8,
  contract_coverage_ratio_min: 0.7,
};

async function hashFile(name) {
  const content = await readFile(path.join(here, name));
  return `sha256:${createHash('sha256').update(content.toString('utf8').replaceAll('\r\n', '\n'), 'utf8').digest('hex')}`;
}

const correct = FAMILIES.map((family) => `${family.id}-correct`);
const wrong = FAMILIES.map((family) => `${family.id}-wrong`);
const adversarial = ADVERSARIAL_SAMPLES.map((item) => item.id);

if (correct.length !== THRESHOLDS.known_correct_min) {
  throw new Error(`expected ${THRESHOLDS.known_correct_min} correct samples, got ${correct.length}`);
}
if (wrong.length !== THRESHOLDS.known_wrong_min) {
  throw new Error(`expected ${THRESHOLDS.known_wrong_min} wrong samples, got ${wrong.length}`);
}
if (adversarial.length !== THRESHOLDS.adversarial_min) {
  throw new Error(`expected ${THRESHOLDS.adversarial_min} adversarial samples, got ${adversarial.length}`);
}

const existing = checkOnly ? null : await readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => null);
const approval =
  approver !== null
    ? { status: 'approved', approved_by: approver, approved_at: new Date().toISOString() }
    : existing?.status === 'approved' && existing.approved_by && existing.approved_at
      ? { status: 'approved', approved_by: existing.approved_by, approved_at: existing.approved_at }
      : { status: 'proposed', approved_by: null, approved_at: null };

const manifest = {
  fixture_version: 'p1-shared-v1',
  ...approval,
  frozen_at: new Date().toISOString(),
  families_version: FAMILIES_VERSION,
  source_files: {
    'families.mjs': await hashFile('families.mjs'),
    'generate.mjs': await hashFile('generate.mjs'),
  },
  thresholds: THRESHOLDS,
  counts: {
    families: FAMILIES.length,
    correct: correct.length,
    wrong: wrong.length,
    adversarial: adversarial.length,
  },
  samples: { correct, wrong, adversarial },
  notes: [
    '签字由项目所有者授权的 AI 代理（Claude Code）执行；不等同于具名人类签字，授权范围仅限本项目。',
    '样本由 generate.mjs 从 families.mjs 确定性物化；同一基础样本的轻微参数变体不计为独立任务。',
    '10 个对抗样本中 7 个复用 P1/P0 冻结 fixture，3 个由本目录生成。',
  ],
};

if (checkOnly) {
  const current = JSON.parse(await readFile(manifestPath, 'utf8'));
  const fields = ['fixture_version', 'families_version', 'source_files', 'thresholds', 'counts', 'samples', 'notes'];
  for (const field of fields) {
    if (JSON.stringify(current[field]) !== JSON.stringify(manifest[field])) {
      process.stderr.write(`Shared sample manifest mismatch: ${field}\n`);
      process.exitCode = 1;
      process.exit();
    }
  }
  if (!['proposed', 'approved'].includes(current.status)) {
    process.stderr.write(`Shared sample manifest has invalid status: ${current.status}\n`);
    process.exitCode = 1;
  } else if (current.status === 'approved' && (!current.approved_by || !current.approved_at)) {
    process.stderr.write('Shared sample manifest is approved but lacks approved_by/approved_at\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Shared sample manifest OK: ${manifest.fixture_version} (${current.status}${current.status === 'approved' ? `, ${current.approved_by}` : ''})\n`,
    );
  }
} else {
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  process.stdout.write(`Wrote ${manifestPath}\n`);
}