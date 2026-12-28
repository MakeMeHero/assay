import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(root, 'packages', 'cli');
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npm = existsSync(npmCli) ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmPrefix = existsSync(npmCli) ? [npmCli] : [];
const workspace = mkdtempSync(path.join(os.tmpdir(), 'assay-package-check-'));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status)}`);
  }
  return result;
}

try {
  const packed = run(npm, [...npmPrefix, 'pack', '--json', '--pack-destination', workspace], { cwd: cliDir });
  const report = JSON.parse(packed.stdout)[0];
  const files = new Set(report.files.map((file) => file.path));
  for (const required of [
    'dist/assay.js',
    'LICENSE',
    'manual/符验使用手册.html',
    'src/win-job-helper.cs',
    'skills/assay/SKILL.md',
    'hermes/plugin.yaml',
    'hermes/__init__.py',
    'deepseek-harness/index.js',
    'deepseek-harness/client.js',
    'deepseek-harness/icon.svg',
    'deepseek-harness/package.json',
    'deepseek-harness/cordis.patch.yml',
    'deepseek-harness/locale/zh.json',
    'deepseek-harness/locale/en.json',
  ]) {
    if (!files.has(required)) throw new Error(`packed package is missing ${required}`);
  }
  if (![...files].some((file) => file.startsWith('schemas/') && file.endsWith('.schema.json'))) {
    throw new Error('packed package is missing schema assets');
  }

  const tarball = path.join(workspace, report.filename);
  const installDir = path.join(workspace, 'install');
  run(npm, [...npmPrefix, 'install', '--prefix', installDir, '--no-save', tarball], { cwd: workspace });

  const installedManifest = JSON.parse(
    readFileSync(path.join(installDir, 'node_modules', report.name, 'package.json'), 'utf8'),
  );
  if (installedManifest.name !== report.name) throw new Error('installed package name does not match');
  const packageDir = path.join(installDir, 'node_modules', ...report.name.split('/'));
  const bundle = path.join(packageDir, 'dist', 'assay.js');
  if (!existsSync(bundle)) throw new Error('installed package is missing dist/assay.js');

  const project = path.join(workspace, 'project');
  mkdirSync(project);
  const home = path.join(workspace, 'home');
  mkdirSync(home, { recursive: true });
  const help = run(process.execPath, [bundle, 'help'], { cwd: project });
  if (!help.stdout.includes('Assay')) throw new Error('bundled CLI help did not run');
  if (!help.stdout.includes('answer verify')) throw new Error('bundled CLI is missing answer verify');

  const preflight = spawnSync(process.execPath, [bundle, 'answer', 'verify', '--check', '--json'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30000,
  });
  let preflightJson = null;
  try {
    preflightJson = JSON.parse((preflight.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? '');
  } catch {
    // reported below
  }
  if (preflight.status !== 0 || preflightJson?.status !== 'SKIPPED' || preflightJson?.code !== 'CONFIG_NOT_FOUND') {
    process.stderr.write(preflight.stdout ?? '');
    process.stderr.write(preflight.stderr ?? '');
    throw new Error('bundled CLI answer verify --check did not fail open outside an Assay project');
  }

  const packagedSkill = readFileSync(path.join(packageDir, 'skills', 'assay', 'SKILL.md'), 'utf8');
  const sourceSkill = readFileSync(path.join(root, 'skills', 'assay', 'SKILL.md'), 'utf8');
  if (packagedSkill !== sourceSkill) throw new Error('packaged skills/assay/SKILL.md is out of sync with skills/assay/SKILL.md');

  run(process.execPath, [bundle, 'status'], { cwd: project });
  const manual = run(process.execPath, [bundle, 'manual', '--path'], { cwd: project });
  const manualPath = manual.stdout.replace(/^manual:\s*/, '').trim();
  if (!existsSync(manualPath)) throw new Error('bundled CLI cannot find its manual');

  const bin = path.join(installDir, 'node_modules', '.bin', process.platform === 'win32' ? 'assay.cmd' : 'assay');
  const viaBin = spawnSync(bin, ['help'], {
    cwd: project,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (viaBin.status !== 0 || !(viaBin.stdout ?? '').includes('Assay')) {
    process.stderr.write(viaBin.stdout ?? '');
    process.stderr.write(viaBin.stderr ?? '');
    throw new Error('installed bin shim did not run the CLI');
  }

  const mcp = spawnSync(process.execPath, [bundle, 'mcp', 'serve', '--workspace', project], {
    cwd: home,
    input: [
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"package-check","version":"0"}}}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
      '',
    ].join('\n'),
    encoding: 'utf8',
    timeout: 30000,
  });
  if (mcp.status !== 0 || !(mcp.stdout ?? '').includes('"assay_verify"')) {
    process.stderr.write(mcp.stdout ?? '');
    process.stderr.write(mcp.stderr ?? '');
    throw new Error('installed MCP server did not complete initialize + tools/list handshake');
  }

  const installProject = path.join(workspace, 'host-install-project');
  mkdirSync(installProject);
  const hostResult = spawnSync(
    process.execPath,
    [
      bundle,
      'host',
      'setup',
      '--host',
      'claude-code,hermes,qoder-cn,trae-cn,deepseek-harness',
      '--write',
      '--cli-path',
      bundle,
    ],
    {
      cwd: installProject,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        HERMES_HOME: path.join(home, '.hermes'),
        ASSAY_SKIP_HOST_CLI: '1',
      },
    },
  );
  if (hostResult.status !== 0) {
    process.stderr.write(hostResult.stdout ?? '');
    process.stderr.write(hostResult.stderr ?? '');
    throw new Error('packed CLI host setup failed');
  }
  for (const relative of [
    '.claude/skills/assay/SKILL.md',
    '.qoder/skills/assay/SKILL.md',
    '.trae/skills/assay/SKILL.md',
    '.dsh/skills/assay/SKILL.md',
    '.agents/skills/assay/SKILL.md',
    '.assay/hermes.json',
    '.assay/deepseek-harness.json',
    '.assay/deepseek-harness.patch.yml',
    '.mcp.json',
  ]) {
    if (!existsSync(path.join(installProject, relative))) {
      throw new Error(`host setup did not create ${relative}`);
    }
  }
  if (!existsSync(path.join(home, '.hermes', 'plugins', 'assay', '__init__.py'))) {
    throw new Error('host setup did not install the Hermes plugin');
  }
  for (const relative of ['index.js', 'client.js', 'icon.svg', 'package.json', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json']) {
    if (!existsSync(path.join(home, '.dsh', 'plugins', 'assay', relative))) {
      throw new Error(`host setup did not install the DeepSeek Harness plugin (${relative})`);
    }
  }

  process.stdout.write(`package ok: ${report.filename} (${String(files.size)} files, bin and assets verified)\n`);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}