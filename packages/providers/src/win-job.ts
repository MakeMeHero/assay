import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessCommand, ProcessResult } from './process-runner.js';

const HELPER_SOURCE = fileURLToPath(new URL('../src/win-job-helper.cs', import.meta.url));
const HELPER_CACHE_DIR = path.join(os.tmpdir(), 'assay-job-helper');
let cachedHelper: string | null = null;

function cscPath(): string {
  const windir = process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      'Windows Job Object helper requires the .NET Framework C# compiler (csc.exe); ' +
        `checked ${candidates.join(', ')}`,
    );
  }
  return found;
}

export function ensureJobHelper(): string {
  if (cachedHelper && existsSync(cachedHelper)) return cachedHelper;
  const source = readFileSync(HELPER_SOURCE);
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const target = path.join(HELPER_CACHE_DIR, `${hash}.exe`);
  if (existsSync(target)) {
    cachedHelper = target;
    return target;
  }

  mkdirSync(HELPER_CACHE_DIR, { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp.exe`;
  const compiler = cscPath();
  const compiled = spawnSync(
    compiler,
    ['/nologo', '/target:exe', `/out:${temporary}`, '/r:System.dll', HELPER_SOURCE],
    { windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  if (compiled.status !== 0 || !existsSync(temporary)) {
    rmSync(temporary, { force: true });
    const detail = (compiled.stderr || compiled.stdout || '').trim();
    throw new Error(`failed to build Windows Job Object helper: ${detail || `csc exited ${String(compiled.status)}`}`);
  }

  try {
    if (existsSync(target)) rmSync(temporary, { force: true });
    else renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    if (!existsSync(target)) throw error;
  }
  cachedHelper = target;
  return target;
}

function encodeLine(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function killTreeFallback(pid: number | undefined): void {
  if (!pid) return;
  try {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    killer.on('error', () => undefined);
  } catch {
    // Best-effort fallback only; the Job Object is the primary containment path.
  }
}

export async function runInJobObject(spec: ProcessCommand): Promise<ProcessResult> {
  const helper = ensureJobHelper();
  const jobName = `assay-job-${process.pid}-${randomUUID().replaceAll('-', '')}`;
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const maxOutput = spec.maxOutputBytes ?? 131072;

  return await new Promise<ProcessResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputTruncated = false;
    let stdout = '';
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    let hardStop: NodeJS.Timeout | undefined;
    let killRequested = false;

    const finish = (result: Partial<ProcessResult> & Pick<ProcessResult, 'exitCode' | 'exitSignal'>): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hardStop) clearTimeout(hardStop);
      spec.signal?.removeEventListener('abort', onAbort);
      const finished = Date.now();
      resolve({
        exitCode: result.exitCode,
        exitSignal: result.exitSignal,
        stdout,
        stderr,
        outputTruncated,
        startedAt,
        finishedAt: new Date(finished).toISOString(),
        durationMs: finished - started,
        timedOut,
        aborted,
        spawnError: result.spawnError ?? null,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(helper, ['--job', jobName], {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: 'JOB_HELPER_SPAWN_ERROR', message: (error as Error).message },
      });
      return;
    }

    const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      const current = target === 'stdout' ? stdout : stderr;
      if (Buffer.byteLength(current, 'utf8') >= maxOutput) {
        outputTruncated = true;
        return;
      }
      const remaining = maxOutput - Buffer.byteLength(current, 'utf8');
      const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (piece.length < chunk.length) outputTruncated = true;
      if (target === 'stdout') stdout += piece.toString('utf8');
      else stderr += piece.toString('utf8');
    };
    child.stdout?.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => append('stderr', chunk));
    child.stdin?.on('error', () => undefined);

    const requestKill = (): void => {
      if (killRequested) return;
      killRequested = true;
      try {
        child.stdin?.write('KILL\n');
      } catch {
        // Fall through to the terminator and hard stop.
      }
      try {
        const terminator = spawn(helper, ['--terminate', jobName], {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        });
        terminator.on('error', () => undefined);
      } catch {
        // The hard stop below remains the last resort.
      }
      hardStop = setTimeout(() => {
        killTreeFallback(child.pid);
        finish({ exitCode: null, exitSignal: null });
      }, 5000);
      hardStop.unref?.();
    };

    function onAbort(): void {
      aborted = true;
      requestKill();
    }

    if (spec.signal) {
      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      requestKill();
    }, spec.timeoutMs);
    timer.unref?.();

    child.once('error', (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: error.code ?? 'JOB_HELPER_SPAWN_ERROR', message: error.message },
      });
    });
    child.once('close', (code, signal) => {
      const helperFailure = code === 70 && stderr.startsWith('assay-job-helper:');
      finish({
        exitCode: code,
        exitSignal: signal,
        ...(helperFailure
          ? {
              spawnError: {
                code: 'JOB_OBJECT_UNAVAILABLE',
                message: stderr.split(/\r?\n/, 1)[0] ?? 'Windows Job Object helper failed',
              },
            }
          : {}),
      });
    });

    const payload = [
      encodeLine(spec.command),
      encodeLine(String(spec.args.length)),
      ...spec.args.map(encodeLine),
    ].join('\n');
    try {
      child.stdin?.write(`${payload}\n`);
    } catch (error) {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: 'JOB_HELPER_SPEC_ERROR', message: (error as Error).message },
      });
    }
  });
}