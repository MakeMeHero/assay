import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const baselineFile = path.join(root, 'baseline-sha256.json');
const checkOnly = process.argv.includes('--check');
const ignored = new Set(['README.md', 'baseline-sha256.json', 'dod-report.json', 'dod-report-linux.json']);

async function walk(directory, base = directory) {
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      const relativeDir = path.relative(base, absolute).split(path.sep).join('/');
      if (relativeDir === 'shared') continue;
      output.push(...await walk(absolute, base));
    } else if (entry.isFile()) {
      const relative = path.relative(base, absolute).split(path.sep).join('/');
      if (ignored.has(relative) || relative.endsWith('.tap')) continue;
      output.push(relative);
    }
  }
  return output;
}

const files = (await walk(root)).sort();
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const hashes = {};
for (const relative of files) {
  const content = await readFile(path.join(root, relative));
  // Hashes are defined over LF-normalized bytes so a CRLF checkout on Windows
  // does not change the frozen fixture digest.
  const normalized = content.toString('utf8').replaceAll('\r\n', '\n');
  hashes[relative] = `sha256:${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}
const aggregate = createHash('sha256');
for (const relative of files) aggregate.update(`${relative}\0${hashes[relative]}\n`);
const result = {
  fixture_version: manifest.fixture_version,
  frozen_at: manifest.frozen_at,
  aggregate_digest: `sha256:${aggregate.digest('hex')}`,
  files: hashes,
};

if (checkOnly) {
  const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
  if (JSON.stringify(baseline) !== JSON.stringify(result)) {
    process.stderr.write('Fixture hash check failed\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(`Fixture hash OK: ${result.aggregate_digest}\n`);
  }
} else {
  await writeFile(baselineFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  process.stdout.write(`Wrote ${baselineFile}\n${result.aggregate_digest}\n`);
}