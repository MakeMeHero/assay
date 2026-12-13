import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '@assay/storage';
import { loadConfig } from './config.js';
import { onePositional, requireFlag, UsageError, type ParsedArgs } from './args.js';
import { newShadowEntry, summarizeShadow, type ShadowCheck, type ShadowEntry, type ShadowReview } from './shadow.js';

function shadowPath(cwd: string): string {
  return path.join(cwd, '.assay', 'shadow.jsonl');
}

async function readEntries(cwd: string): Promise<ShadowEntry[]> {
  const file = shadowPath(cwd);
  if (!existsSync(file)) return [];
  const text = await readFile(file, 'utf8');
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ShadowEntry);
}

async function appendEntry(cwd: string, entry: ShadowEntry): Promise<void> {
  await mkdir(path.join(cwd, '.assay'), { recursive: true });
  await appendFile(shadowPath(cwd), `${JSON.stringify(entry)}\n`, 'utf8');
}

async function writeEntries(cwd: string, entries: ShadowEntry[]): Promise<void> {
  await mkdir(path.join(cwd, '.assay'), { recursive: true });
  await writeFile(
    shadowPath(cwd),
    entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : ''),
    'utf8',
  );
}

export async function commandShadowRecord(cwd: string, parsed: ParsedArgs): Promise<number> {
  const pack = requireFlag(parsed, 'pack');
  const workspace = requireFlag(parsed, 'workspace');
  const repoId = requireFlag(parsed, 'repo').trim();
  const taskId = requireFlag(parsed, 'task').trim();
  const cliEntry = process.argv[1];
  if (!cliEntry) throw new UsageError('shadow record requires a CLI entry point');

  const run = spawnSync(
    process.execPath,
    [cliEntry, 'pack', 'run', '--mode', 'audit', '--pack', pack, '--workspace', workspace],
    { cwd, encoding: 'utf8', timeout: 180000, env: { ...process.env, ASSAY_CONFIG: '' } },
  );
  const runId = /run_[0-9a-f]{32}/.exec(run.stdout ?? '')?.[0];
  const verdict = /verdict:\s+(PASS|FAILED|UNKNOWN)/.exec(run.stdout ?? '')?.[1] as
    | 'PASS'
    | 'FAILED'
    | 'UNKNOWN'
    | undefined;
  if (run.status === 3 || !runId || !verdict) {
    process.stderr.write(`shadow record could not complete verification:\n${run.stdout ?? ''}${run.stderr ?? ''}\n`);
    return 3;
  }

  const config = loadConfig(cwd);
  const store = new Store(config.database);
  let checks: ShadowCheck[] = [];
  let packId = '';
  let packDigest = '';
  try {
    const report = store.getReport(runId);
    checks = (report?.checks ?? [])
      .filter((item) => item.result === 'FAIL' || item.result === 'UNKNOWN')
      .map((item) => ({
        check_id: item.check_id,
        result: item.result,
        execution_status: item.execution_status,
        reason: item.reason,
      }));
    packId = report?.pack?.pack_id ?? report?.run.pack_id ?? '';
    packDigest = report?.pack?.digest ?? report?.run.pack_digest ?? '';
  } finally {
    store.close();
  }

  const entry = newShadowEntry({
    repo_id: repoId,
    task_id: taskId,
    pack_id: packId,
    pack_digest: packDigest,
    run_id: runId,
    verdict,
    checks,
  });
  await appendEntry(cwd, entry);
  process.stdout.write(`shadow entry: ${entry.id}\n`);
  process.stdout.write(`run: ${runId}; verdict: ${verdict}; gate_action: ${entry.gate_action}\n`);
  process.stdout.write(`review: pending (use "assay shadow review ${entry.id} --result correct|incorrect|unknown --reviewer <name>")\n`);
  return 0;
}

export async function commandShadowReview(cwd: string, parsed: ParsedArgs): Promise<number> {
  const entryId = onePositional(parsed, 'entry_id');
  const result = requireFlag(parsed, 'result') as ShadowReview;
  if (!['correct', 'incorrect', 'unknown'].includes(result)) {
    throw new UsageError('--result must be correct, incorrect or unknown');
  }
  const reviewer = requireFlag(parsed, 'reviewer').trim();
  if (reviewer.length === 0) throw new UsageError('--reviewer must not be empty');
  const notes = parsed.flags.get('notes') ?? null;
  const entries = await readEntries(cwd);
  const entry = entries.find((item) => item.id === entryId);
  if (!entry) {
    process.stderr.write(`No shadow entry found: ${entryId}\n`);
    return 3;
  }
  entry.review = {
    result,
    reviewer,
    reviewed_at: new Date().toISOString(),
    notes,
  };
  await writeEntries(cwd, entries);
  process.stdout.write(`shadow entry ${entryId} reviewed as ${result} by ${reviewer}\n`);
  return 0;
}

export async function commandShadowReport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const entries = await readEntries(cwd);
  const summary = summarizeShadow(entries);
  const out = parsed.flags.get('out');
  if (out) {
    const target = path.resolve(cwd, out);
    await writeFile(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    process.stdout.write(`shadow report: ${target}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}