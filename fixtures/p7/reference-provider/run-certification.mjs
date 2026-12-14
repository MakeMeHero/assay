#!/usr/bin/env node
/**
 * Runs the public Provider SDK conformance suite and certification flow for the
 * reference third-party Provider. Writes platform-suffixed evidence files.
 *
 * This is an Assay-authored reference implementation, not evidence that an
 * external team has implemented or certified a Provider.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { certifyProvider, runProviderConformance } from '@assay/sdk';
import { manifest, provider } from './provider.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const suffix = process.platform === 'win32' ? '' : `-${process.platform}`;
const now = '2026-12-14T00:00:00.000Z';

const samples = JSON.parse(await readFile(path.join(here, 'acceptance-samples.json'), 'utf8'));
const conformance = await runProviderConformance({ manifest, provider, samples });
const certification = await certifyProvider({
  manifest,
  provider,
  samples,
  environment: {
    harness: 'fixtures/p7/reference-provider/run-certification.mjs',
    provider_sdk: '1.0.0-rc.1',
  },
  attestation: {
    external_party: false,
    asserted_by: 'Assay reference implementation (authorized AI agent proxy, not an external team)',
    note: 'Conformance and certification cover the submitted synthetic acceptance set only; no external production system was used.',
  },
  now,
});

await writeFile(path.join(here, `conformance-report${suffix}.json`), `${JSON.stringify(conformance, null, 2)}\n`, 'utf8');
await writeFile(path.join(here, `certification${suffix}.json`), `${JSON.stringify(certification, null, 2)}\n`, 'utf8');

process.stdout.write(
  `${JSON.stringify({
    conformance: { passed: conformance.passed, total: conformance.total, ok: conformance.ok },
    certification: {
      status: certification.status,
      recommended_use: certification.recommended_use,
      false_accepts: certification.metrics.false_accepts,
      false_reject_ratio: certification.metrics.false_reject_ratio,
      certification_id: certification.certification_id,
    },
  })}\n`,
);
if (!conformance.ok || certification.status !== 'certified') process.exitCode = 1;