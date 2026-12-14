#!/usr/bin/env node
/**
 * Independently verifies a P7 benchmark report against the frozen manifest and
 * the published thresholds. External reproducers can run their own benchmark
 * and then hand the report to this checker.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const reportFile = path.resolve(flag('report', path.join(here, 'report.json')));
const manifestFile = path.resolve(flag('manifest', path.join(here, 'manifest.json')));

const report = JSON.parse(await readFile(reportFile, 'utf8'));
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
const failures = [];

if (report.sample_set_version !== manifest.sample_set_version) failures.push('sample_set_version mismatch');
if (report.sample_set_digest !== manifest.sha256) failures.push('sample_set_digest does not match frozen manifest');
if (report.counts?.known_good !== 50) failures.push('known_good count is not 50');
if (report.counts?.known_bad !== 50) failures.push('known_bad count is not 50');
if (report.counts?.adversarial !== 30) failures.push('adversarial count is not 30');
if (report.counts?.total !== 130) failures.push('total count is not 130');
const metrics = report.metrics ?? {};
if (metrics.false_allow_rate?.numerator !== 0 || metrics.false_allow_rate?.value !== 0) {
  failures.push('false_allow_rate must be 0');
}
if (!(metrics.false_reject_rate?.value <= 0.05)) failures.push('false_reject_rate exceeds 0.05');
if (!(metrics.unknown_rate_known_good?.value <= 0.2)) failures.push('unknown_rate_known_good exceeds 0.2');
if (metrics.expected_match_rate?.value !== 1) failures.push('expected_match_rate is not 1');
if (metrics.cross_host_consistency?.value !== 1) failures.push('cross_host_consistency is not 1');
if (report.generalization?.public_split_only !== true) failures.push('generalization.public_split_only must be true');
if (!report.environment?.platform || !report.environment?.node) failures.push('environment platform/node is missing');
if (Array.isArray(report.failures) && report.failures.length > 0) failures.push('report contains failures');
if (report.ok !== true) failures.push('report.ok is not true');

const result = {
  report: path.relative(process.cwd(), reportFile),
  sample_set_version: report.sample_set_version,
  sample_set_digest: report.sample_set_digest,
  environment: report.environment,
  ok: failures.length === 0,
  failures,
};
process.stdout.write(`${JSON.stringify(result)}\n`);
if (!result.ok) process.exitCode = 1;