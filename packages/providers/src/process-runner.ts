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

export interface OutputCapture {
  append(target: 'stdout' | 'stderr', chunk: Buffer): void;
  text(target: 'stdout' | 'stderr'): string;
  /** True only when bytes were actually dropped (the head and tail together hold the whole stream otherwise). */
  readonly truncated: boolean;
}

/**
 * Bounded capture that keeps the head and the tail of a stream. Failure diagnostics arrive at
 * the end of a run, so keeping only the first bytes hid exactly the evidence that separates a
 * code crash (FAIL) from an unexplained exit (UNKNOWN).
 */
export function createOutputCapture(maxBytes: number): OutputCapture {
  const tailBudget = Math.max(0, Math.min(32768, Math.floor(maxBytes / 4)));
  const headBudget = Math.max(0, maxBytes - tailBudget);
  const stream = () => ({ head: [] as Buffer[], headBytes: 0, tail: [] as Buffer[], tailBytes: 0, dropped: 0 });
  const state = { stdout: stream(), stderr: stream() };

  const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
    const current = state[target];
    let rest = chunk;
    if (current.headBytes < headBudget) {
      const take = Math.min(rest.length, headBudget - current.headBytes);
      current.head.push(rest.subarray(0, take));
      current.headBytes += take;
      rest = rest.subarray(take);
    }
    while (rest.length > 0) {
      current.tail.push(rest);
      current.tailBytes += rest.length;
      rest = rest.subarray(rest.length);
      while (current.tailBytes > tailBudget && current.tail.length > 0) {
        const first = current.tail[0] as Buffer;
        const overflow = current.tailBytes - tailBudget;
        if (overflow >= first.length) {
          current.tail.shift();
          current.tailBytes -= first.length;
          current.dropped += first.length;
        } else {
          current.tail[0] = first.subarray(overflow);
          current.tailBytes -= overflow;
          current.dropped += overflow;
        }
      }
    }
  };

  const text = (target: 'stdout' | 'stderr'): string => {
    const current = state[target];
    const head = Buffer.concat(current.head, current.headBytes).toString('utf8');
    if (current.tail.length === 0) return head;
    const tail = Buffer.concat(current.tail, current.tailBytes).toString('utf8');
    return `${head}\n…[${String(current.dropped)} bytes truncated]…\n${tail}`;
  };

  return {
    append,
    text,
    get truncated(): boolean {
      return state.stdout.dropped > 0 || state.stderr.dropped > 0;
    },
  };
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
  const capture = createOutputCapture(spec.maxOutputBytes ?? 131072);

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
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
        stdout: capture.text('stdout'),
        stderr: capture.text('stderr'),
        outputTruncated: capture.truncated,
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

    child.stdout?.on('data', (chunk: Buffer) => capture.append('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => capture.append('stderr', chunk));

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
