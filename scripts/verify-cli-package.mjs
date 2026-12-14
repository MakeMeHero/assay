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
  for (const required of ['dist/assay.js', 'manual/assay-manual.html', 'src/win-job-helper.cs']) {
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
  const help = run(process.execPath, [bundle, 'help'], { cwd: project });
  if (!help.stdout.includes('Assay')) throw new Error('bundled CLI help did not run');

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

  process.stdout.write(`package ok: ${report.filename} (${String(files.size)} files, bin and assets verified)\n`);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}