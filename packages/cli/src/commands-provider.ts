import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import {
  certifyProvider,
  runProviderConformance,
  type AcceptanceSampleSet,
  type ProviderManifest,
  type SdkProvider,
} from '@assay/sdk';
import { UsageError, requireFlag, type ParsedArgs } from './args.js';

interface LoadedSubject {
  manifest: ProviderManifest;
  provider: SdkProvider;
}

async function loadSubject(cwd: string, parsed: ParsedArgs): Promise<LoadedSubject> {
  const modulePath = path.resolve(cwd, requireFlag(parsed, 'module'));
  const imported = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  const defaultExport = imported.default;
  const moduleRecord =
    defaultExport && typeof defaultExport === 'object' ? (defaultExport as Record<string, unknown>) : {};
  const manifestCandidate = imported.manifest ?? moduleRecord.manifest;
  const providerCandidate =
    imported.provider ??
    moduleRecord.provider ??
    (defaultExport && typeof defaultExport === 'object' && 'name' in defaultExport ? defaultExport : undefined);

  let manifest = manifestCandidate as ProviderManifest | undefined;
  const manifestFlag = parsed.flags.get('manifest');
  if (manifestFlag) {
    const text = await readFile(path.resolve(cwd, manifestFlag), 'utf8');
    manifest = JSON.parse(text) as ProviderManifest;
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new UsageError(
      'provider module must export a manifest (or pass --manifest <file>) with sdk_version/name/version/vendor',
    );
  }
  if (!providerCandidate || typeof providerCandidate !== 'object') {
    throw new UsageError('provider module must export a provider object (named export "provider" or default)');
  }
  const provider = providerCandidate as SdkProvider;
  if (typeof provider.capabilities !== 'function' || typeof provider.collect !== 'function') {
    throw new UsageError('provider object must implement capabilities(), validate(), collect() and health()');
  }
  return { manifest, provider };
}

async function loadSamples(cwd: string, parsed: ParsedArgs): Promise<AcceptanceSampleSet> {
  const file = requireFlag(parsed, 'samples');
  const text = await readFile(path.resolve(cwd, file), 'utf8');
  return JSON.parse(text) as AcceptanceSampleSet;
}

export async function commandProviderConformance(cwd: string, parsed: ParsedArgs): Promise<number> {
  const subject = await loadSubject(cwd, parsed);
  const samples = parsed.flags.has('samples') ? await loadSamples(cwd, parsed) : null;
  const report = await runProviderConformance({ ...subject, samples });
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Provider conformance: ${report.provider.name}@${report.provider.version}\n`);
    for (const check of report.checks) {
      process.stdout.write(`  ${check.ok ? 'ok  ' : 'FAIL'}${check.id.padEnd(36)} ${check.detail}\n`);
    }
    process.stdout.write(`result: ${report.passed}/${report.total} ${report.ok ? 'conformant' : 'not conformant'}\n`);
  }
  return report.ok ? 0 : 1;
}

export async function commandProviderCertify(cwd: string, parsed: ParsedArgs): Promise<number> {
  const subject = await loadSubject(cwd, parsed);
  const samples = await loadSamples(cwd, parsed);
  const certification = await certifyProvider({
    ...subject,
    samples,
    attestation: {
      external_party: false,
      asserted_by: 'Assay SDK conformance harness',
      note: 'Certification covers the submitted acceptance sample set; it is not an external audit.',
    },
  });
  const out = parsed.flags.get('out');
  if (out) {
    await writeFile(path.resolve(cwd, out), `${JSON.stringify(certification, null, 2)}\n`, 'utf8');
  }
  if (parsed.booleans.has('json')) {
    process.stdout.write(`${JSON.stringify(certification, null, 2)}\n`);
  } else {
    process.stdout.write(`Provider certification: ${certification.provider.name}@${certification.provider.version}\n`);
    process.stdout.write(`  certification_id: ${certification.certification_id}\n`);
    process.stdout.write(`  status:           ${certification.status}\n`);
    process.stdout.write(`  recommended_use:  ${certification.recommended_use}\n`);
    process.stdout.write(
      `  false_accepts:    ${certification.metrics.false_accepts} ` +
        `(known_bad=${certification.metrics.known_bad_total}, exception=${certification.metrics.exception_total})\n`,
    );
    process.stdout.write(
      `  false_reject:     ${certification.metrics.false_reject_ratio.toFixed(3)} ` +
        `(known_good=${certification.metrics.known_good_total})\n`,
    );
    for (const failure of certification.failures) process.stdout.write(`  failure:          ${failure}\n`);
    if (out) process.stdout.write(`written: ${path.resolve(cwd, out)}\n`);
  }
  return certification.status === 'certified' ? 0 : 1;
}