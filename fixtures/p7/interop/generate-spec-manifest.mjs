#!/usr/bin/env node
/**
 * Freezes the normative artifact list for the RC.1 interop kit.
 * External implementations can verify they are reading the same bytes.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

function fileEntry(relative) {
  const text = readFileSync(path.join(repo, relative));
  return {
    path: relative,
    sha256: `sha256:${createHash('sha256').update(text).digest('hex')}`,
  };
}

const schemas = readdirSync(path.join(repo, 'packages/schemas/schemas'))
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => fileEntry(`packages/schemas/schemas/${file}`));

const manifest = {
  spec_version: '1.0.0-rc.1',
  sdk_version: '1.0.0-rc.1',
  event_spec_version: '1.0.0',
  spec_document: fileEntry('doc/P7_Pack规范_v1.0.md'),
  schemas,
  interop_suite_version: 'p7-interop-v1',
  generated_by: 'fixtures/p7/interop/generate-spec-manifest.mjs',
  note: 'Any implementation claiming RC.1 conformance must validate these schema bytes and the published interop cases.',
};
writeFileSync(path.join(here, 'spec-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({ spec_version: manifest.spec_version, schemas: schemas.length })}\n`);