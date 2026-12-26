import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computePackDigest, type VerificationPack } from '@assay/core';

export const DEFAULT_PYTEST_VERSION = '8.3.5';

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; timeoutMs: number },
) => CommandResult;

const defaultRunner: CommandRunner = (command, args, options) => {
  const result = spawnSync(command, args, {
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    shell: false,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    return { status: null, stdout: '', stderr: result.error.message };
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

function hostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function venvPython(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
}

export interface PythonEnvironmentOptions {
  cacheDir?: string;
  basePython?: string;
  pytestVersion?: string;
  runner?: CommandRunner;
}

export interface PythonEnvironment {
  command: string;
  base_python: string;
  python_version: string;
  pytest_version: string;
  venv_dir: string;
  reused: boolean;
  env: Record<string, string>;
}

export function findBasePython(
  requested?: string,
  runner: CommandRunner = defaultRunner,
  env: Record<string, string> = hostEnv(),
): { command: string; version: string } {
  const candidates = [...new Set([requested, process.env.PYTHON, 'python3', 'python'].filter((item): item is string => Boolean(item)))];
  for (const candidate of candidates) {
    const result = runner(candidate, ['-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")'], {
      env,
      timeoutMs: 15000,
    });
    if (result.status === 0 && /^\d+\.\d+$/.test(result.stdout.trim())) {
      return { command: candidate, version: result.stdout.trim() };
    }
  }
  throw new Error(`No usable base Python found; tried: ${candidates.join(', ')}`);
}

export function ensurePytestEnvironment(options: PythonEnvironmentOptions = {}): PythonEnvironment {
  const runner = options.runner ?? defaultRunner;
  const pytestVersion = options.pytestVersion ?? DEFAULT_PYTEST_VERSION;
  const base = findBasePython(options.basePython, runner);
  const safeTag = `${base.version.replace('.', '_')}-pytest-${pytestVersion.replaceAll('.', '_')}`;
  const venvDir = path.resolve(options.cacheDir ?? path.join(os.tmpdir(), 'assay-portable-python'), `venv-${safeTag}`);
  const command = venvPython(venvDir);
  mkdirSync(venvDir, { recursive: true });
  const env = hostEnv();
  let reused = existsSync(command);

  if (!reused) {
    const created = runner(base.command, ['-m', 'venv', venvDir], { env, timeoutMs: 120000 });
    if (created.status !== 0 || !existsSync(command)) {
      throw new Error(`Python venv creation failed: ${(created.stderr || created.stdout).slice(0, 1000)}`);
    }
    reused = false;
  }

  const probe = runner(command, ['-c', `import pytest; print(pytest.__version__)`], { env, timeoutMs: 15000 });
  if (probe.status !== 0 || probe.stdout.trim() !== pytestVersion) {
    const installed = runner(
      command,
      ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', `pytest==${pytestVersion}`],
      { env, timeoutMs: 240000 },
    );
    if (installed.status !== 0) {
      throw new Error(`pytest installation failed: ${(installed.stderr || installed.stdout).slice(0, 1200)}`);
    }
  }
  const verified = runner(command, ['--version'], { env, timeoutMs: 15000 });
  if (verified.status !== 0) throw new Error(`Managed Python is not runnable: ${verified.stderr}`);
  const runtimeEnv: Record<string, string> = {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  };
  if (env.HOME) runtimeEnv.HOME = env.HOME;
  if (env.USERPROFILE) runtimeEnv.USERPROFILE = env.USERPROFILE;
  if (env.LANG) runtimeEnv.LANG = env.LANG;

  return {
    command,
    base_python: base.command,
    python_version: base.version,
    pytest_version: pytestVersion,
    venv_dir: venvDir,
    reused,
    env: runtimeEnv,
  };
}

export interface AdaptPackOptions {
  profile?: string;
  idSuffix?: string;
  actor?: string;
  approvedAt?: string;
}

export function adaptPackForPython(
  sourcePack: VerificationPack,
  pythonCommand: string,
  extraEnv: Record<string, string> = {},
  options: AdaptPackOptions = {},
): VerificationPack {
  const profileName = options.profile ?? 'acceptance';
  const clone = structuredClone(sourcePack);
  const profile = clone.providers.test?.profiles[profileName];
  if (!profile) throw new Error(`Pack ${sourcePack.pack_id} has no test profile ${profileName}`);
  profile.command = pythonCommand;
  profile.env = { ...profile.env, ...extraEnv };
  clone.pack_id = `${sourcePack.pack_id}-${options.idSuffix ?? 'portable'}`;
  clone.contract_id = `${sourcePack.contract_id}-${options.idSuffix ?? 'portable'}`;
  clone.revision = 1;
  clone.status = 'frozen';
  clone.approved_by = options.actor ?? 'Assay portable environment adapter (user-authorized)';
  clone.approved_at = options.approvedAt ?? new Date().toISOString();
  delete clone.qualification;
  clone.digest = computePackDigest(clone);
  return clone;
}
