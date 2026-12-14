import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const platform = process.platform;
const outIndex = process.argv.indexOf('--out');
const outFile = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1]) : null;

function archiveName(base, suffix) {
  if (platform === 'win32') return `${base}.json`;
  return `${base}-${suffix}.json`;
}

const steps = [
  { id: 'build', command: 'npm run build' },
  { id: 'tests', command: 'npm test' },
  { id: 'p0-dod', command: 'node fixtures/p0/run-dod.mjs' },
  { id: 'p0-hash', command: 'node fixtures/p0/hash-fixtures.mjs --check' },
  { id: 'p1-dod', command: 'node fixtures/p1/run-dod.mjs' },
  { id: 'p1-hash', command: 'node fixtures/p1/hash-fixtures.mjs --check' },
  { id: 'shared-freeze', command: 'node fixtures/p1/shared/freeze.mjs --check' },
  { id: 'shared-smoke', command: 'node fixtures/p1/shared/smoke.mjs' },
  { id: 'shared-qualify', command: 'node fixtures/p1/shared/qualify.mjs' },
  { id: 'p1-compiler', command: 'node fixtures/p1/shared/compiler-acceptance.mjs --check' },
  { id: 'p2-dod', command: 'node fixtures/p2/run-dod.mjs' },
  { id: 'p3-dod', command: 'node fixtures/p3/run-dod.mjs' },
  { id: 'p4-dod', command: 'node fixtures/p4/run-dod.mjs' },
  { id: 'p4-hash', command: 'node fixtures/p4/hash-fixtures.mjs --check' },
  { id: 'p5-dod', command: 'node fixtures/p5/run-dod.mjs' },
  { id: 'p6-samples', command: 'node fixtures/p6/run-dod.mjs --only=samples' },
  { id: 'p6-dod', command: 'node fixtures/p6/run-dod.mjs' },
  { id: 'p7-dod', command: 'node fixtures/p7/run-dod.mjs' },
  { id: 'coding-demo', command: 'node demo/p1-coding/run.mjs' },
  { id: 'devops-demo', command: 'node demo/p1-devops/run.mjs' },
];

const results = [];
for (const step of steps) {
  process.stderr.write(`\n[verify] ${step.id}: ${step.command}\n`);
  const result = spawnSync(step.command, {
    cwd: repo,
    encoding: 'utf8',
    shell: true,
    timeout: 600000,
    env: { ...process.env },
  });
  const ok = result.status === 0;
  results.push({
    id: step.id,
    ok,
    exit_code: result.status,
    stdout_tail: (result.stdout ?? '').slice(-4000),
    stderr_tail: (result.stderr ?? '').slice(-4000),
  });
  if (!ok) {
    process.stderr.write(`[verify] ${step.id} FAILED with exit ${String(result.status)}\n`);
    break;
  }
}

async function archive(source, destination) {
  const from = path.join(repo, source);
  const to = path.join(repo, destination);
  if (from === to) return;
  await cp(from, to);
}

if (results.every((item) => item.ok)) {
  await archive('fixtures/p0/dod-report.json', `fixtures/p0/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p1/dod-report.json', `fixtures/p1/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p1/shared/qualification-report.json', `fixtures/p1/shared/${archiveName('qualification-report', platform)}`);
  await archive('fixtures/p1/shared/compiler-report.json', `fixtures/p1/shared/${archiveName('compiler-report', platform)}`);
  await archive('fixtures/p2/dod-report.json', `fixtures/p2/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p3/dod-report.json', `fixtures/p3/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p4/dod-report.json', `fixtures/p4/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p5/dod-report.json', `fixtures/p5/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p6/dod-report.json', `fixtures/p6/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p7/dod-report.json', `fixtures/p7/${archiveName('dod-report', platform)}`);
  await archive('fixtures/p7/benchmark/report.json', `fixtures/p7/benchmark/${archiveName('report', platform)}`);
  await archive('fixtures/p7/red-lines-report.json', `fixtures/p7/${archiveName('red-lines-report', platform)}`);
}

const summary = {
  platform,
  arch: process.arch,
  node: process.version,
  generated_at: new Date().toISOString(),
  ok: results.every((item) => item.ok),
  steps: results,
};
if (outFile) {
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  process.stdout.write(`verification report: ${outFile}\n`);
}
process.stdout.write(
  `${JSON.stringify({ platform, arch: process.arch, node: process.version, ok: summary.ok, steps: results.map((item) => `${item.id}:${item.ok ? 'ok' : 'FAILED'}`) })}\n`,
);
if (!summary.ok) process.exitCode = 1;