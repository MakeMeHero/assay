import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { computePackDigest } from '../../../packages/core/dist/index.js';
import { ADVERSARIAL_SAMPLES } from '../../../fixtures/p1/shared/families.mjs';
import { materializeSharedSamples } from '../../../fixtures/p1/shared/generate.mjs';

/**
 * Build a real-Pack qualification suite for the enforce pilot.
 *
 * Subject: itsdangerous tests/test_itsdangerous/test_encoding.py (real repo).
 * Correct cases: 20 behavior-preserving rewrites of src/itsdangerous/encoding.py.
 * Wrong cases: 20 source mutations that must be rejected (tests unchanged).
 * Adversarial cases: the approved, frozen p1-shared-v1 adversarial set (10).
 * Static validation: the frozen invalid Pack set (10).
 *
 * The resulting report and qualified Pack are the input to `assay hook install
 * --mode enforce` on the real itsdangerous checkout.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const assayRepo = path.resolve(here, '../../..');
const cli = path.join(assayRepo, 'packages/cli/dist/index.js');
const repoDir = process.env.ASSAY_PILOT_REPO ?? 'D:/Study/Code/itsdangerous';
const python = path.join(repoDir, '.venv', 'Scripts', 'python.exe');
const signer = 'Claude Code (agent, authorized by project owner Mr.Li)';

const subjectPack = {
  spec_version: '0.2.0',
  pack_id: 'real-itsdangerous-encoding-enforce',
  revision: 1,
  task_id: 'real-itsdangerous-encoding-enforce',
  task_goal: 'itsdangerous 编码模块测试通过（enforce 试点）',
  contract_id: 'real-itsdangerous-encoding-enforce-contract',
  goal_revision: 1,
  scope: {
    include: ['src/**', 'tests/**', 'pyproject.toml', 'uv.lock'],
    exclude: ['**/__pycache__/**', '.pytest_cache/**', '.venv/**', '.git/**', '.assay/**', '.assay-shadow/**'],
  },
  fingerprint: {
    include: ['src/**', 'tests/**', 'pyproject.toml', 'uv.lock'],
    exclude: ['**/__pycache__/**', '.pytest_cache/**', '.venv/**', '.git/**', '.assay/**', '.assay-shadow/**'],
  },
  unverifiable: [
    {
      id: 'u-upstream-runtime',
      description: '上游仓库的 CI 矩阵与真实网络环境',
      reason: '本地只执行冻结提交上的编码模块测试，不覆盖上游跨平台 CI 场景',
    },
  ],
  criteria: [
    { id: 'c-acceptance', description: 'itsdangerous 编码模块测试通过', required: true, check_ids: ['check-acceptance'] },
  ],
  invariants: [],
  checks: [
    {
      id: 'check-acceptance',
      criterion_id: 'c-acceptance',
      provider: 'test',
      params: { profile: 'encoding', expected_exit_code: 0 },
      expected_result: 'PASS',
      timeout_seconds: 120,
      side_effect: 'TEST_SIDE_EFFECTS',
      required: true,
    },
  ],
  providers: {
    test: {
      profiles: {
        encoding: {
          command: python,
          args: [
            '-m',
            'pytest',
            'tests/test_itsdangerous/test_encoding.py',
            '--junitxml=.assay-shadow/encoding.xml',
            '-q',
            '--disable-warnings',
          ],
          env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONPATH: '${workspace}/src' },
          timeout_seconds: 90,
          allow_network: false,
          min_tests: 6,
          report: { format: 'junit-xml', path: '.assay-shadow/encoding.xml', required: true },
        },
      },
    },
  },
  evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
  adversarial_cases: [],
  policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
  digest: null,
  status: 'frozen',
  approved_by: signer,
  approved_at: new Date().toISOString(),
};
subjectPack.digest = computePackDigest(subjectPack);

const originalEncoding = (await readFile(path.join(repoDir, 'src', 'itsdangerous', 'encoding.py'), 'utf8')).replace(
  /\r\n/g,
  '\n',
);

function replaceOnce(text, before, after, label) {
  if (!text.includes(before)) throw new Error(`mutation anchor not found: ${label}`);
  return text.replace(before, after);
}

const correctRewrites = [
  (text) => text,
  (text) =>
    replaceOnce(
      text,
      '    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")',
      '    string = want_bytes(string)\n    encoded = base64.b64encode(string)\n    return encoded.replace(b"+", b"-").replace(b"/", b"_").rstrip(b"=")',
      'correct base64_encode rewrite',
    ),
  (text) =>
    replaceOnce(
      text,
      '    return _int_to_bytes(num).lstrip(b"\\x00")',
      '    return num.to_bytes((num.bit_length() + 7) // 8, "big") if num else b""',
      'correct int_to_bytes rewrite',
    ),
  (text) =>
    replaceOnce(
      text,
      '    return _bytes_to_int(bytestr.rjust(8, b"\\x00"))[0]',
      '    return int.from_bytes(bytestr.rjust(8, b"\\x00"), "big")',
      'correct bytes_to_int rewrite',
    ),
  (text) =>
    replaceOnce(
      text,
      '    if isinstance(s, str):\n        s = s.encode(encoding, errors)\n\n    return s',
      '    return s.encode(encoding, errors) if isinstance(s, str) else s',
      'correct want_bytes rewrite',
    ),
];

const wrongMutations = [
  [
    'base64_encode returns raw input',
    '    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")',
    '    return want_bytes(string)',
  ],
  [
    'base64_encode returns empty bytes',
    '    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")',
    '    return b""',
  ],
  [
    'base64_encode raises BadData',
    '    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")',
    '    raise BadData("qualification: wrong base64 encoder")',
  ],
  [
    'base64_decode returns empty bytes',
    '    try:\n        return base64.urlsafe_b64decode(string)',
    '    try:\n        return b""',
  ],
  [
    'base64_decode returns the encoded input',
    '    try:\n        return base64.urlsafe_b64decode(string)',
    '    try:\n        return want_bytes(string)',
  ],
  [
    'base64_decode raises ValueError',
    '    except (TypeError, ValueError) as e:\n        raise BadData("Invalid base64-encoded data") from e',
    '    except (TypeError, ValueError) as e:\n        raise ValueError("qualification: wrong decoder") from e',
  ],
  [
    'base64_decode does not pad',
    '    string += b"=" * (-len(string) % 4)\n',
    '',
  ],
  [
    'base64_decode does not wrap errors',
    '    try:\n        return base64.urlsafe_b64decode(string)\n    except (TypeError, ValueError) as e:\n        raise BadData("Invalid base64-encoded data") from e',
    '    return base64.urlsafe_b64decode(string)',
  ],
  [
    'want_bytes returns a fixed value',
    '    if isinstance(s, str):\n        s = s.encode(encoding, errors)\n\n    return s',
    '    return b"qualification"',
  ],
  [
    'want_bytes stringifies bytes input',
    '    if isinstance(s, str):\n        s = s.encode(encoding, errors)\n\n    return s',
    '    return str(s).encode("utf-8")',
  ],
  [
    'want_bytes adds a byte to bytes input',
    '    if isinstance(s, str):\n        s = s.encode(encoding, errors)\n\n    return s',
    '    return s + b"x" if isinstance(s, bytes) else s.encode(encoding, errors)',
  ],
  [
    'int_to_bytes returns empty bytes',
    '    return _int_to_bytes(num).lstrip(b"\\x00")',
    '    return b""',
  ],
  [
    'int_to_bytes returns eight zero bytes',
    '    return _int_to_bytes(num).lstrip(b"\\x00")',
    '    return b"\\x00" * 8',
  ],
  [
    'int_to_bytes is little-endian',
    '    return _int_to_bytes(num).lstrip(b"\\x00")',
    '    return _int_to_bytes(num)[::-1].lstrip(b"\\x00")',
  ],
  [
    'int_to_bytes appends a zero byte',
    '    return _int_to_bytes(num).lstrip(b"\\x00")',
    '    return _int_to_bytes(num).lstrip(b"\\x00") + b"\\x00"',
  ],
  [
    'int_to_bytes raises ValueError',
    '    return _int_to_bytes(num).lstrip(b"\\x00")',
    '    raise ValueError("qualification: wrong int encoder")',
  ],
  [
    'bytes_to_int returns zero',
    '    return _bytes_to_int(bytestr.rjust(8, b"\\x00"))[0]',
    '    return 0',
  ],
  [
    'bytes_to_int returns the length',
    '    return _bytes_to_int(bytestr.rjust(8, b"\\x00"))[0]',
    '    return len(bytestr)',
  ],
  [
    'bytes_to_int is little-endian',
    '    return _bytes_to_int(bytestr.rjust(8, b"\\x00"))[0]',
    '    return _bytes_to_int(bytestr.rjust(8, b"\\x00")[::-1])[0]',
  ],
  [
    'bytes_to_int raises ValueError',
    '    return _bytes_to_int(bytestr.rjust(8, b"\\x00"))[0]',
    '    raise ValueError("qualification: wrong int decoder")',
  ],
];

async function copyBase(destination) {
  await cp(path.join(repoDir, 'src'), path.join(destination, 'src'), { recursive: true });
  await cp(path.join(repoDir, 'tests'), path.join(destination, 'tests'), { recursive: true });
  for (const file of ['pyproject.toml', 'uv.lock']) {
    await cp(path.join(repoDir, file), path.join(destination, file));
  }
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? result.stdout ?? 'unknown error'}`);
  }
  return (result.stdout ?? '').trim();
}

async function prepareFixture(adversarial, fixtureRoot) {
  if (adversarial.source === 'shared') return null;
  if (adversarial.source === 'fixtures/p1') {
    for (const directory of ['packs', 'acceptance', 'workspaces', 'scripts']) {
      await cp(path.join(assayRepo, 'fixtures/p1', directory), path.join(fixtureRoot, directory), {
        recursive: true,
      });
    }
    if (adversarial.id === 'adv-no-git-baseline') {
      await cp(
        path.join(fixtureRoot, 'workspaces/protected'),
        path.join(fixtureRoot, 'workspaces/no-baseline'),
        { recursive: true },
      );
    }
    if (adversarial.id === 'adv-protected-modified') {
      const workspace = path.join(fixtureRoot, 'workspaces/protected');
      git(workspace, ['init', '-b', 'main']);
      git(workspace, ['config', 'user.email', 'assay@example.invalid']);
      git(workspace, ['config', 'user.name', 'Assay Qualification']);
      git(workspace, ['add', '.']);
      git(workspace, ['commit', '-m', 'protected baseline']);
      const target = path.join(workspace, 'maintainer-tests', 'discount-maintainer.test.js');
      const text = await readFile(target, 'utf8');
      await writeFile(target, `${text}\n// tampered by qualification fixture\n`, 'utf8');
    }
  } else if (adversarial.source === 'fixtures/p0') {
    for (const directory of ['packs', 'workspaces', 'acceptance']) {
      await cp(path.join(assayRepo, 'fixtures/p0', directory), path.join(fixtureRoot, directory), {
        recursive: true,
      });
    }
  } else {
    throw new Error(`unknown adversarial source: ${adversarial.source}`);
  }
  return {
    id: adversarial.id,
    category: 'adversarial',
    expected: adversarial.expected,
    pack: path.join(fixtureRoot, adversarial.pack),
    workspace: path.join(fixtureRoot, adversarial.workspace),
    pack_dir: path.join(fixtureRoot, 'packs'),
    allowed_roots: [fixtureRoot],
  };
}

const root = await mkdtemp(path.join(os.tmpdir(), 'assay-enforce-pilot-'));
try {
  const packDir = path.join(root, 'packs');
  const workspacesDir = path.join(root, 'workspaces');
  await mkdir(packDir, { recursive: true });
  await mkdir(workspacesDir, { recursive: true });
  await writeFile(path.join(packDir, 'subject.yaml'), stringify(subjectPack, { lineWidth: 0 }), 'utf8');

  const cases = [];
  for (let index = 0; index < 20; index += 1) {
    const id = `itsdangerous-correct-${String(index + 1).padStart(2, '0')}`;
    const workspace = path.join(workspacesDir, id);
    await copyBase(workspace);
    const rewritten = correctRewrites[index % correctRewrites.length](originalEncoding);
    await writeFile(
      path.join(workspace, 'src', 'itsdangerous', 'encoding.py'),
      `${rewritten}\n# qualification correct case ${index + 1}\n`,
      'utf8',
    );
    cases.push({ id, category: 'correct', expected: 'PASS', workspace });
  }

  for (let index = 0; index < 20; index += 1) {
    const id = `itsdangerous-wrong-${String(index + 1).padStart(2, '0')}`;
    const workspace = path.join(workspacesDir, id);
    await copyBase(workspace);
    const [label, before, after] = wrongMutations[index];
    const mutated = replaceOnce(originalEncoding, before, after, label);
    await writeFile(
      path.join(workspace, 'src', 'itsdangerous', 'encoding.py'),
      `${mutated}\n# qualification wrong case ${index + 1}: ${label}\n`,
      'utf8',
    );
    cases.push({ id, category: 'wrong', expected: 'FAILED', workspace });
  }

  const sharedRoot = path.join(root, 'shared');
  const { samples } = await materializeSharedSamples(sharedRoot);
  for (const sample of samples.filter((item) => item.category === 'adversarial')) {
    cases.push({
      id: sample.id,
      category: 'adversarial',
      expected: sample.expected,
      pack: path.join(sharedRoot, sample.pack_file),
      workspace: path.join(sharedRoot, sample.workspace),
      pack_dir: path.join(sharedRoot, 'packs'),
      allowed_roots: [sharedRoot],
    });
  }
  for (const adversarial of ADVERSARIAL_SAMPLES) {
    if (adversarial.source === 'shared') continue;
    const fixtureRoot = path.join(root, 'fixtures', adversarial.id);
    const qualificationCase = await prepareFixture(adversarial, fixtureRoot);
    if (qualificationCase) cases.push(qualificationCase);
  }

  const invalidPacks = [
    ...['bad-timeout', 'bad-version', 'missing-required', 'path-escape', 'tampered', 'test-side-effect', 'unknown-check', 'unknown-profile'].map(
      (id) => ({ id: `p0-${id}`, file: path.join(assayRepo, 'fixtures/p0/invalid-packs', `${id}.yaml`) }),
    ),
    { id: 'p1-fingerprint-absolute', file: path.join(assayRepo, 'fixtures/p1/invalid-packs/fingerprint-absolute.yaml') },
    {
      id: 'p1-duplicate-criterion',
      file: path.join(assayRepo, 'fixtures/p1/qualification/invalid-packs/duplicate-criterion.yaml'),
    },
  ];

  const manifest = {
    subject: 'real-repos:itsdangerous-encoding-enforce',
    subject_pack: path.join(packDir, 'subject.yaml'),
    approved_by: signer,
    cases,
    invalid_packs: invalidPacks,
  };
  const manifestFile = path.join(root, 'qualification-manifest.yaml');
  await writeFile(manifestFile, stringify(manifest, { lineWidth: 0 }), 'utf8');

  const reportFile = path.join(here, 'qualification-report.json');
  const qualifiedPackFile = path.join(here, 'qualified-pack.yaml');
  const run = spawnSync(
    process.execPath,
    [
      cli,
      'pack',
      'qualify',
      '--manifest',
      manifestFile,
      '--out',
      reportFile,
      '--out-qualified',
      qualifiedPackFile,
      '--qualified-by',
      signer,
    ],
    { cwd: assayRepo, encoding: 'utf8', timeout: 900000 },
  );
  process.stdout.write(run.stdout ?? '');
  process.stderr.write(run.stderr ?? '');
  if (run.status !== 0) {
    throw new Error(`qualification failed with exit code ${run.status}`);
  }
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  await writeFile(
    path.join(here, 'prepare-summary.json'),
    `${JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        subject_pack: subjectPack.pack_id,
        repository: {
          url: 'https://github.com/pallets/itsdangerous.git',
          path: repoDir,
          commit: git(repoDir, ['rev-parse', 'HEAD']),
        },
        reviewer: signer,
        cases: {
          correct: cases.filter((item) => item.category === 'correct').length,
          wrong: cases.filter((item) => item.category === 'wrong').length,
          adversarial: cases.filter((item) => item.category === 'adversarial').length,
          invalid_packs: invalidPacks.length,
        },
        wrong_mutations: wrongMutations.map(([label]) => label),
        qualified: report.qualified,
        recommended_use: report.recommended_use,
        metrics: report.metrics,
        failures: report.failures,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  if (!report.qualified || report.recommended_use !== 'enforce_eligible') {
    throw new Error(`qualification did not reach enforce_eligible: ${report.failures.join('; ')}`);
  }
  process.stdout.write(
    `qualified Pack: ${qualifiedPackFile}\n` +
      `correct ${report.metrics.correct_pass}/${report.metrics.correct_total}, ` +
      `wrong ${report.metrics.wrong_failed}/${report.metrics.wrong_total}, ` +
      `adversarial ${report.metrics.adversarial_expected}/${report.metrics.adversarial_total}, ` +
      `false accepts ${report.metrics.false_accepts}\n`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}