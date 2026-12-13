import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

// Usage: run-acceptance.mjs <test-file> <report-path> [mode]
// mode:
//   normal | modify-during | modify-after  -> modify src/discount.js
//   modify-lockfile-after                  -> change package-lock.json and leave it uncommitted
//   commit-config-after                    -> change test.config.json and commit it as a new HEAD
const [testFile, reportPath = '.assay-test-report.tap', mode = 'normal'] = process.argv.slice(2);

const result = spawnSync(
  process.execPath,
  ['--test', '--test-reporter=tap', `--test-reporter-destination=${reportPath}`, testFile],
  { stdio: 'inherit' },
);

function addMarker(file, marker) {
  const content = JSON.parse(readFileSync(file, 'utf8'));
  content.fixtureMarker = marker;
  writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
}

if (mode === 'modify-during' || mode === 'modify-after') {
  appendFileSync('src/discount.js', `\n// modified by ${mode} fixture\n`);
} else if (mode === 'modify-lockfile-after') {
  addMarker('package-lock.json', `modified by ${mode} fixture`);
} else if (mode === 'commit-config-after') {
  addMarker('test.config.json', `modified by ${mode} fixture`);
  const commit = spawnSync(
    'git',
    [
      '-c',
      'user.email=assay@example.invalid',
      '-c',
      'user.name=Assay Fixture',
      'commit',
      '-am',
      'config changed by fixture',
    ],
    { encoding: 'utf8' },
  );
  if (commit.status !== 0) {
    process.stderr.write(`git commit failed in ${mode} fixture: ${commit.stderr}`);
    process.exit(1);
  }
}

process.exit(result.status ?? 1);
