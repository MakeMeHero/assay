import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runInJobObject } from './win-job.js';

export interface ProcessCommand {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  trustedPathLookup?: boolean;
  useJobObject?: boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  spawnError: { code: string; message: string } | null;
}

function resolveCommand(command: string, trustedPathLookup: boolean): string {
  if (command === 'node') return process.execPath;
  if (command.includes('\u0000')) throw new Error('Command contains a NUL byte');
  if (!trustedPathLookup) {
    if (!path.isAbsolute(command)) {
      throw new Error(`Test command must be "node" or an absolute path: ${command}`);
    }
    if (/\.(cmd|bat|ps1|sh)$/i.test(command)) {
      throw new Error(`Shell script commands are not allowed: ${command}`);
    }
    if (!existsSync(command)) throw new Error(`Test command does not exist: ${command}`);
  }
  return command;
}

function killTree(pid: number | undefined, childPid: number | undefined): void {
  const target = pid ?? childPid;
  if (!target) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(target), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    killer.on('error', () => undefined);
    return;
  }
  try {
    process.kill(-target, 'SIGTERM');
  } catch {
    try {
      process.kill(target, 'SIGTERM');
    } catch {
      // Process already exited.
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-target, 'SIGKILL');
    } catch {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, 1500);
  timer.unref?.();
}

export function runProcess(spec: ProcessCommand): Promise<ProcessResult> {
  if (process.platform === 'win32' && spec.useJobObject === true) {
    try {
      const command = resolveCommand(spec.command, spec.trustedPathLookup ?? false);
      return runInJobObject({ ...spec, command });
    } catch {
      // Fall through so the direct path reports INVALID_COMMAND consistently.
    }
  }

  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const maxOutput = spec.maxOutputBytes ?? 131072;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputTruncated = false;
    let stdout = '';
    let stderr = '';
    let spawnedPid: number | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: Partial<ProcessResult> & Pick<ProcessResult, 'exitCode' | 'exitSignal'>): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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

    let command: string;
    try {
      command = resolveCommand(spec.command, spec.trustedPathLookup ?? false);
    } catch (error) {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: 'INVALID_COMMAND', message: (error as Error).message },
      });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: (error as NodeJS.ErrnoException).code ?? 'SPAWN_ERROR', message: (error as Error).message },
      });
      return;
    }

    spawnedPid = child.pid;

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

    const terminate = (): void => {
      killTree(child.pid, spawnedPid);
      const hardStop = setTimeout(() => {
        finish({ exitCode: null, exitSignal: null });
      }, 5000);
      hardStop.unref?.();
    };

    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, spec.timeoutMs);
    timer.unref?.();

    function onAbort(): void {
      aborted = true;
      terminate();
    }
    if (spec.signal) {
      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.once('error', (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        exitSignal: null,
        spawnError: { code: error.code ?? 'SPAWN_ERROR', message: error.message },
      });
    });
    child.once('close', (code, signal) => {
      finish({ exitCode: code, exitSignal: signal });
    });
  });
}
