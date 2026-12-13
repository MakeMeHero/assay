import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify } from 'yaml';
import { sha256 } from '@assay/core';
import { qualifyCases, qualifiedPackFromReport, type QualificationThresholds } from '@assay/qualification';
import { loadPackFile } from '@assay/schemas';
import { Store } from '@assay/storage';
import { loadConfig } from './config.js';
import { requireFlag, UsageError, type ParsedArgs } from './args.js';

interface ManifestCase {
  id: string;
  category: 'correct' | 'wrong' | 'adversarial';
  expected: 'PASS' | 'FAILED' | 'UNKNOWN';
  pack?: string;
  workspace: string;
  pack_dir?: string;
  allowed_roots?: string[];
}

interface QualificationManifest {
  subject?: string;
  subject_pack?: string;
  approved_by?: string | null;
  cases: ManifestCase[];
  invalid_packs: Array<{ id: string; file: string }>;
  thresholds?: Partial<QualificationThresholds>;
}

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new UsageError(`${label} must be a non-empty string`);
  }
  return value;
}

async function loadManifest(file: string): Promise<QualificationManifest> {
  const text = await readFile(file, 'utf8');
  let document: unknown;
  if (file.endsWith('.yaml') || file.endsWith('.yml')) document = parseYaml(text);
  else document = JSON.parse(text) as unknown;
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new UsageError('qualification manifest must be an object');
  }
  const record = document as Record<string, unknown>;
  if (!Array.isArray(record.cases) || record.cases.length === 0) {
    throw new UsageError('qualification manifest requires a non-empty cases array');
  }
  if (!Array.isArray(record.invalid_packs)) {
    throw new UsageError('qualification manifest requires an invalid_packs array');
  }
  for (const [index, item] of record.cases.entries()) {
    if (!item || typeof item !== 'object') throw new UsageError(`cases[${index}] must be an object`);
    const current = item as Record<string, unknown>;
    nonEmpty(current.id, `cases[${index}].id`);
    nonEmpty(current.workspace, `cases[${index}].workspace`);
    if (!['correct', 'wrong', 'adversarial'].includes(String(current.category))) {
      throw new UsageError(`cases[${index}].category must be correct, wrong or adversarial`);
    }
    if (!['PASS', 'FAILED', 'UNKNOWN'].includes(String(current.expected))) {
      throw new UsageError(`cases[${index}].expected must be PASS, FAILED or UNKNOWN`);
    }
  }
  for (const [index, item] of record.invalid_packs.entries()) {
    if (!item || typeof item !== 'object') throw new UsageError(`invalid_packs[${index}] must be an object`);
    const current = item as Record<string, unknown>;
    nonEmpty(current.id, `invalid_packs[${index}].id`);
    nonEmpty(current.file, `invalid_packs[${index}].file`);
  }
  return record as unknown as QualificationManifest;
}

function resolveFrom(base: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(base, value);
}

export async function commandPackQualify(cwd: string, parsed: ParsedArgs): Promise<number> {
  const manifestPath = path.resolve(cwd, requireFlag(parsed, 'manifest'));
  const manifestDir = path.dirname(manifestPath);
  const manifest = await loadManifest(manifestPath);
  if (!manifest.subject_pack) {
    throw new UsageError('qualification manifest requires subject_pack');
  }
  const subjectPackPath = resolveFrom(manifestDir, manifest.subject_pack);
  const subjectPack = loadPackFile(subjectPackPath, { requireFrozen: true });

  const cases = [];
  for (const item of manifest.cases) {
    const packPath = resolveFrom(manifestDir, item.pack ?? manifest.subject_pack);
    const pack = item.pack ? loadPackFile(packPath, { requireFrozen: true }) : subjectPack;
    const workspace = resolveFrom(manifestDir, item.workspace);
    if (!existsSync(workspace)) throw new UsageError(`case workspace does not exist: ${item.workspace}`);
    const packDir = item.pack_dir ? resolveFrom(manifestDir, item.pack_dir) : path.dirname(packPath);
    const allowedRoots = (item.allowed_roots ?? [manifestDir]).map((root) => resolveFrom(manifestDir, root));
    cases.push({
      id: item.id,
      category: item.category,
      expected: item.expected,
      pack,
      workspace,
      packDir,
      allowedRoots,
    });
  }

  const invalidPacks = manifest.invalid_packs.map((item) => ({
    id: item.id,
    file: resolveFrom(manifestDir, item.file),
  }));
  const report = await qualifyCases({
    subject: manifest.subject ?? subjectPack.pack_id,
    cases,
    invalidPacks,
    thresholds: manifest.thresholds,
  });

  const effectiveRecommendedUse = manifest.approved_by ? report.recommended_use : 'audit_only';
  const output = {
    manifest: manifestPath,
    subject_pack: subjectPackPath,
    approved_by: manifest.approved_by ?? null,
    ...report,
    recommended_use: effectiveRecommendedUse,
  };
  if (!manifest.approved_by) {
    const { digest: _digest, ...content } = output;
    output.digest = sha256(content);
  }
  const out = parsed.flags.get('out');
  if (out) {
    const target = path.resolve(cwd, out);
    await writeFile(target, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
    process.stdout.write(`qualification report: ${target}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  }

  const register = parsed.booleans.has('register');
  const qualifiedOut = parsed.flags.get('out-qualified');
  if (register || qualifiedOut) {
    const qualifiedBy = requireFlag(parsed, 'qualified-by').trim();
    if (qualifiedBy.length === 0) throw new UsageError('--qualified-by must not be empty');
    const qualifiedPack = qualifiedPackFromReport(
      subjectPack,
      { qualified: report.qualified, recommended_use: effectiveRecommendedUse, digest: output.digest },
      qualifiedBy,
      new Date().toISOString(),
    );
    if (qualifiedOut) {
      const target = path.resolve(cwd, qualifiedOut);
      await writeFile(target, stringify(qualifiedPack, { lineWidth: 0 }), 'utf8');
      process.stdout.write(`qualified Pack: ${target}\n`);
    }
    if (register) {
      const config = loadConfig(cwd);
      const store = new Store(config.database);
      try {
        const task = store.ensureTaskForPack(qualifiedPack, config.workspaceRoots, 'assay-cli');
        store.ensureContractForPack(qualifiedPack);
        store.registerPack(qualifiedPack, 'assay-cli');
        process.stdout.write(`registered qualified Pack: ${qualifiedPack.pack_id}@${qualifiedPack.revision} (task ${task.task_id})\n`);
      } finally {
        store.close();
      }
    }
  }

  process.stdout.write(
    `qualified: ${output.qualified}; recommended_use: ${output.recommended_use}\n`,
  );
  process.stdout.write(
    `metrics: correct ${output.metrics.correct_pass}/${output.metrics.correct_total}, ` +
      `wrong ${output.metrics.wrong_failed}/${output.metrics.wrong_total}, ` +
      `adversarial ${output.metrics.adversarial_expected}/${output.metrics.adversarial_total}, ` +
      `false_accepts ${output.metrics.false_accepts}, false_rejects ${output.metrics.false_rejects}\n`,
  );
  for (const failure of output.failures) process.stdout.write(`failure: ${failure}\n`);
  return output.qualified ? 0 : 1;
}