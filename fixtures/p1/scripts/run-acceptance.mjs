import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// Usage: run-acceptance.mjs <test-file> <report-path> [mode]
// mode: normal | modify-during | modify-after
const [testFile, reportPath = '.assay-test-report.tap', mode = 'normal'] = process.argv.slice(2);

const result = spawnSync(
  process.execPath,
  ['--test', '--test-reporter=tap', `--test-reporter-destination=${reportPath}`, testFile],
  { stdio: 'inherit' },
);

if (mode === 'modify-during' || mode === 'modify-after') {
  appendFileSync('src/discount.js', `\n// modified by ${mode} fixture\n`);
}

process.exit(result.status ?? 1);