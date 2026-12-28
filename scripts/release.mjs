#!/usr/bin/env node
/**
 * Unified Assay release pipeline.
 *
 * Order is fixed because the DeepSeek Harness plugin depends on the exact CLI
 * version it is released with:
 *   1. build (tsc + client + CLI/DSH bundle)
 *   2. tests + packed-CLI verification
 *   3. stage the DSH plugin package (pinned @makemehero008/assay dependency)
 *   4. publish @makemehero008/assay (CLI) first
 *   5. publish dsh-assay-plugin (DSH plugin) second
 *   6. sync the generated artifacts into the dsh-assay release repository
 *
 * Without --publish / --sync-dsh / --commit-dsh / --push-dsh this script only
 * verifies and stages; --dry-run forces that safe mode explicitly.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(root, 'packages', 'cli');
const adapterDir = path.join(root, 'packages', 'adapters', 'deepseek-harness');
const builtDshDir = path.join(cliDir, 'deepseek-harness');
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npmCommand = existsSync(npmCli) ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmPrefix = existsSync(npmCli) ? [npmCli] : [];

function parseArgs(argv) {
  const options = {
    dryRun: false,
    publish: false,
    publishPluginOnly: false,
    syncDsh: false,
    commitDsh: false,
    pushDsh: false,
    skipTests: false,
    skipBuild: false,
    skipPackageVerify: false,
    allowDirty: false,
    pluginVersion: null,
    dshRepo: path.resolve(root, '..', 'dsh-assay'),
    registry: null,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--publish') options.publish = true;
    else if (arg === '--publish-plugin-only') {
      options.publish = true;
      options.publishPluginOnly = true;
    }
    else if (arg === '--sync-dsh') options.syncDsh = true;
    else if (arg === '--commit-dsh') {
      options.commitDsh = true;
      options.syncDsh = true;
    } else if (arg === '--push-dsh') {
      options.pushDsh = true;
      options.commitDsh = true;
      options.syncDsh = true;
    } else if (arg === '--skip-tests') options.skipTests = true;
    else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--skip-package-verify') options.skipPackageVerify = true;
    else if (arg === '--allow-dirty') options.allowDirty = true;
    else if (arg === '--plugin-version') options.pluginVersion = argv[++index] ?? null;
    else if (arg === '--dsh-repo') options.dshRepo = path.resolve(argv[++index] ?? '../dsh-assay');
    else if (arg === '--registry') options.registry = argv[++index] ?? null;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 600000,
    stdio: options.capture ? 'pipe' : 'inherit',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (options.capture) {
      process.stderr.write(result.stdout ?? '');
      process.stderr.write(result.stderr ?? '');
    }
    throw new Error(`${command} ${args.join(' ')} exited with code ${String(result.status)}`);
  }
  return result;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function git(cwd, args, capture = true) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function assertCleanTree(repo, label) {
  const status = git(repo, ['status', '--porcelain']);
  if (status.status !== 0) throw new Error(`git status failed in ${label}: ${status.stderr}`);
  if (status.stdout.trim().length > 0) {
    throw new Error(`${label} working tree is not clean; commit or stash changes (or pass --allow-dirty)`);
  }
}

function usage() {
  process.stdout.write(`Usage: node scripts/release.mjs [options]

Options:
  --dry-run              Stage and verify only; never publish or write another repo
  --publish              Publish @makemehero008/assay first, then dsh-assay-plugin
  --publish-plugin-only  Publish only dsh-assay-plugin (requires the pinned CLI version to be published already)
  --sync-dsh             Copy generated artifacts into the dsh-assay repository
  --commit-dsh           --sync-dsh + git commit + tag v<plugin version> in dsh-assay
  --push-dsh             --commit-dsh + git push dsh-assay
  --plugin-version <v>   Version for dsh-assay-plugin (default: dsh-plugin-package.json)
  --dsh-repo <path>      dsh-assay checkout (default: ../dsh-assay)
  --registry <url>       npm registry passed to npm publish
  --skip-build           Skip npm run build
  --skip-tests           Skip node scripts/test.mjs
  --skip-package-verify  Skip node scripts/verify-cli-package.mjs
  --allow-dirty          Allow publishing from a dirty main working tree
`);
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  usage();
  process.exit(0);
}

const cliManifest = readJson(path.join(cliDir, 'package.json'));
const cliName = cliManifest.name;
const cliVersion = cliManifest.version;
const pluginTemplate = readJson(path.join(adapterDir, 'dsh-plugin-package.json'));
const pluginVersion = options.pluginVersion ?? pluginTemplate.version;
if (typeof pluginVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pluginVersion)) {
  throw new Error(`invalid plugin version: ${String(pluginVersion)}`);
}

const publishing = options.publish && !options.dryRun;
const syncing = options.syncDsh && !options.dryRun;
const committing = options.commitDsh && !options.dryRun;
const pushing = options.pushDsh && !options.dryRun;

process.stdout.write(
  `release: ${cliName}@${cliVersion} -> ${pluginTemplate.name}@${pluginVersion} ` +
    `(mode=${options.dryRun ? 'dry-run' : publishing || syncing ? 'apply' : 'stage-only'})\n`,
);

function fatal(message) {
  process.stderr.write(`release: failed: ${message}\n`);
  process.exit(1);
}

if (publishing) {
  if (!options.allowDirty) {
    try {
      assertCleanTree(root, 'main repository');
    } catch (error) {
      fatal(error instanceof Error ? error.message : String(error));
    }
  }
  const registryArgs = options.registry ? ['--registry', options.registry] : [];
  const whoami = spawnSync(npmCommand, [...npmPrefix, 'whoami', ...registryArgs], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (whoami.status !== 0) {
    fatal(`npm is not authenticated for publishing: ${(whoami.stderr || whoami.stdout || '').trim()}`);
  }
  const publishTargets = options.publishPluginOnly
    ? [[pluginTemplate.name, pluginVersion]]
    : [
        [cliName, cliVersion],
        [pluginTemplate.name, pluginVersion],
      ];
  for (const [name, version] of publishTargets) {
    const existing = spawnSync(
      npmCommand,
      [...npmPrefix, 'view', `${name}@${version}`, 'version', '--json', ...registryArgs],
      { encoding: 'utf8', timeout: 60000 },
    );
    if (existing.status === 0 && existing.stdout.trim().length > 0) {
      fatal(`${name}@${version} is already published; bump the version before publishing`);
    }
  }
  if (options.publishPluginOnly) {
    const cliExisting = spawnSync(
      npmCommand,
      [...npmPrefix, 'view', `${cliName}@${cliVersion}`, 'version', '--json', ...registryArgs],
      { encoding: 'utf8', timeout: 60000 },
    );
    if (cliExisting.status !== 0 || cliExisting.stdout.trim().length === 0) {
      fatal(`${cliName}@${cliVersion} is not published yet; publish the CLI before the plugin`);
    }
  }
}
const releaseEnv = { ...process.env, ASSAY_PLUGIN_VERSION: pluginVersion };
if ((committing || pushing) && !existsSync(options.dshRepo)) {
  throw new Error(`dsh-assay repository not found: ${options.dshRepo}`);
}

// 1. Build
if (!options.skipBuild) {
  process.stdout.write('release: building CLI and DSH plugin artifacts\n');
  run(npmCommand, [...npmPrefix, 'run', 'build'], { env: releaseEnv });
}
for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg']) {
  const file = path.join(builtDshDir, required);
  if (!existsSync(file)) throw new Error(`missing built DSH artifact: ${file} (run npm run build)`);
}

// 2. Tests and packed-CLI verification
if (!options.skipTests) {
  process.stdout.write('release: running full test suite\n');
  run(process.execPath, [path.join(root, 'scripts', 'test.mjs')]);
}
if (!options.skipPackageVerify) {
  process.stdout.write('release: verifying packed CLI package\n');
  run(process.execPath, [path.join(root, 'scripts', 'verify-cli-package.mjs')]);
}

// 3. Stage the DSH plugin package with a pinned CLI dependency
const stageDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-assay-plugin-stage-'));
const cleanupStage = () => {
  try {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // best-effort temp cleanup
  }
};
process.on('exit', cleanupStage);
try {
  for (const name of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg']) {
    copyFileSync(path.join(builtDshDir, name), path.join(stageDir, name));
  }
  copyFileSync(path.join(adapterDir, 'README.md'), path.join(stageDir, 'README.md'));
  copyFileSync(path.join(root, 'LICENSE'), path.join(stageDir, 'LICENSE'));
  cpSync(path.join(adapterDir, 'locale'), path.join(stageDir, 'locale'), { recursive: true });
  const stagedManifest = {
    ...pluginTemplate,
    version: pluginVersion,
    dependencies: {
      ...(pluginTemplate.dependencies ?? {}),
      [cliName]: cliVersion,
    },
  };
  writeFileSync(path.join(stageDir, 'package.json'), `${JSON.stringify(stagedManifest, null, 2)}\n`, 'utf8');

  // Validate staged artifacts without touching any registry.
  const check = spawnSync(process.execPath, ['--check', path.join(stageDir, 'index.js')], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (check.status !== 0) throw new Error(`staged index.js failed syntax check: ${check.stderr}`);
  const pack = spawnSync(
    npmCommand,
    [...npmPrefix, 'pack', '--dry-run', '--json'],
    { cwd: stageDir, encoding: 'utf8', timeout: 120000 },
  );
  if (pack.status !== 0) {
    process.stderr.write(pack.stderr ?? '');
    throw new Error('staged DSH plugin failed npm pack --dry-run');
  }
  const packReport = JSON.parse(pack.stdout)[0];
  const stagedFiles = new Set(packReport.files.map((file) => file.path));
  for (const required of [
    'index.js',
    'client.js',
    'package.json',
    'cordis.patch.yml',
    'icon.svg',
    'locale/zh.json',
    'locale/en.json',
    'README.md',
    'LICENSE',
  ]) {
    if (!stagedFiles.has(required)) throw new Error(`staged DSH plugin is missing ${required}`);
  }
  const packedManifest = JSON.parse(
    readFileSync(path.join(stageDir, 'package.json'), 'utf8'),
  );
  if (packedManifest.dependencies?.[cliName] !== cliVersion) {
    throw new Error('staged DSH plugin does not pin the exact CLI version');
  }
  process.stdout.write(
    `release: staged ${packedManifest.name}@${pluginVersion} (${String(stagedFiles.size)} files, pins ${cliName}@${cliVersion})\n`,
  );

  // 4. Publish CLI first, then the plugin that depends on that exact version.
  if (publishing) {
    if (!options.publishPluginOnly) {
      const publishArgs = [...npmPrefix, 'publish', '--access', 'public'];
      if (options.registry) publishArgs.push('--registry', options.registry);
      process.stdout.write(`release: publishing ${cliName}@${cliVersion}\n`);
      run(npmCommand, [...publishArgs], { cwd: cliDir, env: releaseEnv });
    }
    process.stdout.write(`release: publishing ${packedManifest.name}@${pluginVersion}\n`);
    const pluginPublishArgs = [...npmPrefix, 'publish', '--access', 'public'];
    if (options.registry) pluginPublishArgs.push('--registry', options.registry);
    run(npmCommand, pluginPublishArgs, { cwd: stageDir, env: releaseEnv });
  } else {
    process.stdout.write('release: skipped npm publish (pass --publish to publish CLI then plugin)\n');
  }

  // 5. Sync the generated release artifacts into the dsh-assay repository.
  if (syncing) {
    const repo = options.dshRepo;
    if (!existsSync(repo)) throw new Error(`dsh-assay repository not found: ${repo}`);
    const copied = [];
    for (const name of [
      'index.js',
      'client.js',
      'package.json',
      'cordis.patch.yml',
      'icon.svg',
      'README.md',
      'LICENSE',
    ]) {
      copyFileSync(path.join(stageDir, name), path.join(repo, name));
      copied.push(name);
    }
    cpSync(path.join(stageDir, 'locale'), path.join(repo, 'locale'), { recursive: true, force: true });
    copied.push('locale');
    // Keep the mirrored manifest inside the CLI package aligned with the release too.
    copyFileSync(path.join(stageDir, 'package.json'), path.join(builtDshDir, 'package.json'));
    process.stdout.write(`release: synced ${copied.join(', ')} -> ${repo}\n`);
    const status = git(repo, ['status', '--porcelain']);
    if (status.status === 0 && status.stdout.trim().length > 0) {
      process.stdout.write(`release: dsh-assay changes:\n${status.stdout}`);
    }
    if (committing) {
      const add = git(repo, ['add', ...copied]);
      if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);
      const staged = git(repo, ['diff', '--cached', '--name-only']);
      if (staged.stdout.trim().length > 0) {
        const message = `release: ${packedManifest.name}@${pluginVersion} (${cliName}@${cliVersion})`;
        const commit = git(repo, ['commit', '-m', message]);
        if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
        process.stdout.write(`release: committed dsh-assay: ${message}\n`);
      } else {
        process.stdout.write('release: dsh-assay already up to date; nothing to commit\n');
      }
      const tag = `v${pluginVersion}`;
      const existingTag = git(repo, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
      if (existingTag.status !== 0) {
        const tagResult = git(repo, ['tag', tag]);
        if (tagResult.status !== 0) throw new Error(`git tag failed: ${tagResult.stderr}`);
        process.stdout.write(`release: tagged dsh-assay ${tag}\n`);
      }
    }
    if (pushing) {
      const push = git(repo, ['push', '--follow-tags']);
      if (push.status !== 0) throw new Error(`git push failed: ${push.stderr || push.stdout}`);
      process.stdout.write('release: pushed dsh-assay\n');
    }
  } else {
    process.stdout.write(
      `release: skipped dsh-assay sync (stage dir: ${stageDir}; pass --sync-dsh to write ${options.dshRepo})\n`,
    );
  }

  process.stdout.write(
    `release: done (${packedManifest.name}@${pluginVersion}, ${cliName}@${cliVersion})\n`,
  );
} catch (error) {
  cleanupStage();
  process.stderr.write(`release: failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
