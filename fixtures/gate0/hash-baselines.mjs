import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const gate0Directory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(gate0Directory, '..', '..');
const manifest = JSON.parse(
  await readFile(path.join(gate0Directory, 'manifest.json'), 'utf8'),
);
const outputPath = path.join(gate0Directory, 'baseline-sha256.json');
const arguments_ = process.argv.slice(2);
if (arguments_.length > 1 || (arguments_.length === 1 && arguments_[0] !== '--write')) {
  throw new Error('Usage: node fixtures/gate0/hash-baselines.mjs [--write]');
}

async function hashFiles(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files = [];

  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await hashFiles(root, absolutePath));
    } else if (entry.isFile()) {
      const contents = await readFile(absolutePath);
      files.push({
        path: path.relative(root, absolutePath).split(path.sep).join('/'),
        sha256: createHash('sha256').update(contents).digest('hex'),
      });
    } else {
      throw new Error(`unsupported baseline entry: ${absolutePath}`);
    }
  }

  return files.sort((left, right) => left.path.localeCompare(right.path));
}

const catalog = {
  fixture_version: manifest.fixture_version,
  algorithm: 'SHA-256',
  baselines: [],
  fixture_files: (await hashFiles(gate0Directory)).filter(
    (file) => file.path !== 'baseline-sha256.json',
  ),
};
for (const task of manifest.tasks) {
  const baseline = path.resolve(repositoryRoot, task.baseline);
  catalog.baselines.push({
    task_id: task.task_id,
    baseline: task.baseline,
    files: await hashFiles(baseline),
  });
}

if (arguments_[0] === '--write') {
  await writeFile(outputPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${outputPath}`);
} else {
  const saved = JSON.parse(await readFile(outputPath, 'utf8'));
  assert.deepStrictEqual(
    saved,
    catalog,
    'baseline SHA-256 mismatch; inspect changes before regenerating the manifest',
  );
  console.log('Baseline SHA-256 manifest matches all frozen files.');
}
