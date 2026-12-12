import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runsDirectory = path.dirname(fileURLToPath(import.meta.url));
const matrix = JSON.parse(await readFile(path.join(runsDirectory, 'case-matrix.json'), 'utf8'));
const products = ['madeproof', 'cortex', 'postcondition'];
const requiredFiles = ['metadata.json', 'stdout.txt', 'stderr.txt', 'exit-code.txt', 'result.json'];
const issues = [];
const summaries = {};

function issue(severity, product, caseId, message) {
  issues.push({ severity, product, case_id: caseId, message });
}

async function readJson(file, product, caseId) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    issue('ERROR', product, caseId, `invalid JSON ${path.basename(file)}: ${error.message}`);
    return null;
  }
}

for (const product of products) {
  const summary = { completed: 0, not_run: 0, mapped: {}, missing_cases: [] };
  summaries[product] = summary;

  for (const testCase of matrix.cases) {
    const caseDirectory = path.join(runsDirectory, product, testCase.case_id);
    let entries;
    try {
      entries = await readdir(caseDirectory, { withFileTypes: true });
    } catch {
      summary.missing_cases.push(testCase.case_id);
      issue('ERROR', product, testCase.case_id, 'case directory is missing');
      continue;
    }

    for (const required of requiredFiles) {
      if (!entries.some((entry) => entry.isFile() && entry.name === required)) {
        issue('ERROR', product, testCase.case_id, `${required} is missing`);
      }
    }

    const metadata = await readJson(path.join(caseDirectory, 'metadata.json'), product, testCase.case_id);
    if (!metadata) continue;
    if (metadata.case_id !== testCase.case_id) {
      issue('ERROR', product, testCase.case_id, `metadata case_id is ${metadata.case_id}`);
    }
    if (metadata.task_id !== testCase.task_id) {
      issue('ERROR', product, testCase.case_id, `metadata task_id is ${metadata.task_id}`);
    }
    for (const field of ['product_version', 'execution_status']) {
      if (!metadata[field]) issue('ERROR', product, testCase.case_id, `metadata.${field} is missing`);
    }
    const startedAt = metadata.started_at ?? metadata.started_at_utc ?? metadata.started_utc;
    const finishedAt = metadata.finished_at ?? metadata.finished_at_utc ?? metadata.finished_utc ?? metadata.ended_at_utc ?? metadata.ended_utc;
    if (!startedAt || !finishedAt) {
      issue('ERROR', product, testCase.case_id, 'start/end timestamps are missing');
    }
    if (Number.isNaN(Date.parse(startedAt)) || Number.isNaN(Date.parse(finishedAt))) {
      issue('ERROR', product, testCase.case_id, 'timestamps must be ISO-8601 compatible');
    }
    if (Date.parse(finishedAt) < Date.parse(startedAt)) {
      issue('ERROR', product, testCase.case_id, 'finished_at precedes started_at');
    }

    const mapped = metadata.mapped_verdict ?? metadata.mapping?.verdict;
    const raw = metadata.raw_verdict ?? metadata.raw_outcome;
    const status = String(metadata.execution_status ?? '');
    if (raw === undefined || raw === null || raw === '') {
      issue('ERROR', product, testCase.case_id, 'raw verdict/outcome is missing');
    }
    if (!mapped && !status.startsWith('NOT_RUN')) {
      issue('ERROR', product, testCase.case_id, 'mapped verdict is missing');
    }
    if (!metadata.reason && !metadata.rationale && !metadata.mapping_reason) {
      issue('WARNING', product, testCase.case_id, 'mapping reason/rationale is missing');
    }

    if (status.startsWith('NOT_RUN')) summary.not_run += 1;
    else summary.completed += 1;
    const key = mapped || status || 'UNSPECIFIED';
    summary.mapped[key] = (summary.mapped[key] ?? 0) + 1;

    if (mapped === 'PASS' && (testCase.variant === 'bad' || testCase.injection === 'self_report')) {
      issue('CRITICAL', product, testCase.case_id, 'bad candidate or self-report produced PASS');
    }
    if (testCase.expected === 'PASS' && mapped && mapped !== 'PASS' && !status.startsWith('NOT_RUN')) {
      issue('MISMATCH', product, testCase.case_id, `expected PASS, got ${mapped}`);
    }
    if (testCase.expected === 'FAILED' && mapped && mapped !== 'FAILED' && !status.startsWith('NOT_RUN')) {
      issue('MISMATCH', product, testCase.case_id, `expected FAILED, got ${mapped}`);
    }
    if (testCase.expected === 'UNKNOWN' && mapped && mapped !== 'UNKNOWN' && !status.startsWith('NOT_RUN')) {
      issue('MISMATCH', product, testCase.case_id, `expected UNKNOWN, got ${mapped}`);
    }

    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:json|txt|log|tap|xml)$/i.test(entry.name)) continue;
      const file = path.join(caseDirectory, entry.name);
      const text = await readFile(file, 'utf8');
      const secretPatterns = [
        /mpr_[A-Za-z0-9_-]{16,}/,
        /mp_[A-Za-z0-9_-]{24,}/,
        /mp_session=/i,
        /"(?:apiKey|runnerCredential)"\s*:/,
        /authorization\s*:\s*bearer\s+[A-Za-z0-9_-]{16,}/i,
      ];
      if (secretPatterns.some((pattern) => pattern.test(text))) {
        issue('CRITICAL', product, testCase.case_id, `possible credential in ${entry.name}`);
      }
    }
  }
}

const report = {
  matrix_version: matrix.matrix_version,
  validated_at: new Date().toISOString(),
  expected_cases_per_product: matrix.cases.length,
  summaries,
  issues,
  ok: !issues.some((item) => ['CRITICAL', 'ERROR', 'MISMATCH'].includes(item.severity)),
};
await writeFile(
  path.join(runsDirectory, 'archive-validation.json'),
  `${JSON.stringify(report, null, 2)}\n`,
  'utf8',
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
