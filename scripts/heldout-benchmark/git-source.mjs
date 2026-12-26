import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const UPSTREAM_REPOSITORIES = [
  { id: 'itsdangerous', url: 'https://github.com/pallets/itsdangerous.git' },
  { id: 'pluggy', url: 'https://github.com/pytest-dev/pluggy.git' },
  { id: 'python-markdown', url: 'https://github.com/Python-Markdown/markdown.git' },
  { id: 'more-itertools', url: 'https://github.com/more-itertools/more-itertools.git' },
  { id: 'packaging', url: 'https://github.com/pypa/packaging.git' },
  { id: 'click', url: 'https://github.com/pallets/click.git' },
];

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: options.encoding ?? 'utf8',
    timeout: options.timeoutMs ?? 120000,
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error && !options.allowError) throw result.error;
  return {
    status: result.status,
    signal: result.signal,
    stdout: options.encoding === 'buffer' ? result.stdout : String(result.stdout ?? ''),
    stderr: options.encoding === 'buffer' ? result.stderr.toString('utf8') : String(result.stderr ?? ''),
    error: result.error ? result.error.message : null,
  };
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LANG: 'C', ...extra };
}

export function runAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const maxOutputBytes = options.maxOutputBytes ?? 131072;
    const append = (target, chunk) => {
      const next = target.value + chunk.toString('utf8');
      return next.length > maxOutputBytes ? next.slice(-maxOutputBytes) : next;
    };
    const outRef = { value: '' };
    const errRef = { value: '' };
    child.stdout.on('data', (chunk) => { outRef.value = append(outRef, chunk); stdout = outRef.value; });
    child.stderr.on('data', (chunk) => { errRef.value = append(errRef, chunk); stderr = errRef.value; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000).unref();
    }, options.timeoutMs ?? 120000);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, timedOut, stdout, stderr });
    });
  });
}

export function git(cwd, args, options = {}) {
  const result = run('git', args, { cwd, env: cleanEnv(), timeoutMs: options.timeoutMs ?? 120000, allowError: true });
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr.slice(0, 500)}`);
  }
  return result;
}

export async function gitAsync(cwd, args, options = {}) {
  const result = await runAsync('git', args, { cwd, env: cleanEnv(), timeoutMs: options.timeoutMs ?? 120000, maxOutputBytes: 32 * 1024 * 1024 });
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr.slice(0, 500)}`);
  }
  return result;
}

export function ensureRepository(cacheDir, spec) {
  mkdirSync(cacheDir, { recursive: true });
  const directory = path.join(cacheDir, spec.id);
  if (!existsSync(path.join(directory, '.git'))) {
    git(cacheDir, ['clone', '--quiet', spec.url, directory], { timeoutMs: 300000 });
  } else {
    const remote = git(directory, ['remote', 'get-url', 'origin']).stdout.trim();
    if (remote !== spec.url) throw new Error(`Repository origin mismatch for ${directory}: ${remote} != ${spec.url}`);
    git(directory, ['fetch', '--quiet', '--tags', 'origin'], { timeoutMs: 300000 });
  }
  git(directory, ['cat-file', '-e', 'HEAD^{commit}']);
  return directory;
}

export function gitDiffNames(repoDir, parent, child, extraArgs = []) {
  return git(repoDir, ['diff', '--name-only', '--diff-filter=AM', parent, child, ...extraArgs])
    .stdout.split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function materializeCommit(repoDir, commit, destination) {
  if (existsSync(destination)) throw new Error(`materialization destination already exists: ${destination}`);
  mkdirSync(destination, { recursive: true });
  const archive = spawnSync('git', ['archive', '--format=tar', commit], {
    cwd: repoDir,
    encoding: 'buffer',
    timeout: 120000,
    maxBuffer: 128 * 1024 * 1024,
    shell: false,
  });
  if (archive.status !== 0) throw new Error(`git archive failed for ${commit}: ${String(archive.stderr ?? '')}`);
  const extracted = spawnSync('tar', ['-xf', '-'], {
    cwd: destination,
    input: archive.stdout,
    encoding: 'utf8',
    timeout: 120000,
    shell: false,
  });
  if (extracted.status !== 0) throw new Error(`tar extraction failed for ${commit}: ${String(extracted.stderr ?? '')}`);
  if (!existsSync(path.join(destination, 'pyproject.toml')) && !existsSync(path.join(destination, 'setup.py')) && !existsSync(path.join(destination, 'setup.cfg'))) {
    throw new Error(`archive has no Python project metadata: ${commit}`);
  }
}

export async function extractTestTargetsAsync(repoDir, parent, child, testFiles) {
  const perFile = await Promise.all(testFiles.map(async (file) => {
    const diff = (await gitAsync(repoDir, ['diff', '--unified=0', parent, child, '--', file])).stdout;
    const content = (await gitAsync(repoDir, ['show', `${child}:${file}`])).stdout.split(/\r?\n/);
    const found = new Set();
    for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      for (let lineNumber = start; lineNumber <= Math.min(start + count - 1, content.length) && count > 0; lineNumber += 1) {
        for (let index = lineNumber - 1; index >= 0; index -= 1) {
          const fn = /^(\s*)(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(content[index]);
          if (!fn) continue;
          let node = `${file}::${fn[2]}`;
          for (let above = index - 1; above >= 0; above -= 1) {
            const cls = /^(\s*)class\s+(\w+)/.exec(content[above]);
            if (cls && cls[1].length < fn[1].length) {
              node = `${file}::${cls[2]}::${fn[2]}`;
              break;
            }
          }
          found.add(node);
          break;
        }
      }
    }
    return [...found];
  }));
  if (perFile.some((items) => items.length === 0)) return [];
  return [...new Set(perFile.flat())].slice(0, 8);
}

export function extractTestTargets(repoDir, parent, child, testFiles) {
  const targets = new Set();
  for (const file of testFiles) {
    const diff = git(repoDir, ['diff', '--unified=0', parent, child, '--', file]).stdout;
    const content = git(repoDir, ['show', `${child}:${file}`]).stdout.split(/\r?\n/);
    const ranges = [];
    for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count > 0) ranges.push([start, start + count - 1]);
    }
    const foundForFile = [];
    for (const [start, end] of ranges) {
      for (let lineNumber = start; lineNumber <= Math.min(end, content.length); lineNumber += 1) {
        for (let index = lineNumber - 1; index >= 0; index -= 1) {
          const fn = /^(\s*)(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(content[index]);
          if (!fn) continue;
          const indent = fn[1].length;
          let node = `${file}::${fn[2]}`;
          for (let above = index - 1; above >= 0; above -= 1) {
            const cls = /^(\s*)class\s+(\w+)/.exec(content[above]);
            if (cls && cls[1].length < indent) {
              node = `${file}::${cls[2]}::${fn[2]}`;
              break;
            }
          }
          targets.add(node);
          foundForFile.push(node);
          break;
        }
      }
    }
    if (foundForFile.length === 0) return [];
  }
  return [...targets].slice(0, 8);
}

export function applyPatch(workspace, patchText) {
  if (!patchText || !patchText.trim()) return true;
  // Anchor git to this workspace's own repository before applying. Without an
  // inner .git, `git apply` inside an enclosing repository exits 0 yet leaves
  // the target directory untouched.
  if (!existsSync(path.join(workspace, '.git'))) {
    const init = spawnSync('git', ['init', '--quiet'], { cwd: workspace, encoding: 'utf8', timeout: 60000, shell: false });
    if (init.status !== 0) return false;
  }
  const targets = [...new Set([...patchText.matchAll(/^diff --git a\/[^\r\n]+ b\/([^\r\n]+)\r?$/gm)].map((match) => match[1]))];
  const readTarget = (rel) => {
    const file = path.join(workspace, rel);
    return existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  };
  const before = new Map(targets.map((rel) => [rel, readTarget(rel)]));
  const result = spawnSync('git', ['apply', '--whitespace=nowarn', '-'], {
    cwd: workspace,
    input: patchText,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
  });
  if (result.status !== 0) return false;
  if (targets.length > 0 && !targets.some((rel) => Buffer.compare(before.get(rel), readTarget(rel)) !== 0)) return false;
  return true;
}

export function safeJoin(workspace, relative) {
  const normalized = relative.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`unsafe relative path: ${relative}`);
  }
  const target = path.resolve(workspace, normalized);
  if (!target.startsWith(`${path.resolve(workspace)}${path.sep}`)) throw new Error(`path escapes workspace: ${relative}`);
  return target;
}

export function initGitBaseline(workspace) {
  git(workspace, ['init', '--quiet']);
  git(workspace, ['config', 'user.name', 'Assay Held-out Baseline']);
  git(workspace, ['config', 'user.email', 'heldout-baseline@localhost']);
  git(workspace, ['add', '-A']);
  git(workspace, ['-c', 'core.hooksPath=.assay-disabled-hooks', 'commit', '--quiet', '--allow-empty', '-m', 'heldout baseline']);
}

export function applySourceMutations(workspace, mutations) {
  const byFile = new Map();
  for (const mutation of mutations) {
    if (!byFile.has(mutation.path)) byFile.set(mutation.path, []);
    byFile.get(mutation.path).push(mutation);
  }
  for (const [relative, items] of byFile) {
    const file = safeJoin(workspace, relative);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (const item of items) {
      if (!Number.isInteger(item.line) || item.line < 1 || item.line > lines.length) throw new Error(`mutation line out of range: ${relative}:${item.line}`);
      if (item.original !== undefined && lines[item.line - 1] !== item.original) throw new Error(`mutation original line mismatch: ${relative}:${item.line}`);
      lines[item.line - 1] = item.replacement;
    }
    writeFileSync(file, lines.join('\n'), 'utf8');
  }
}

export function materializeSample(sample, reposDir, workspace, options = {}) {
  const repoDir = path.join(reposDir, sample.repo);
  materializeCommit(repoDir, sample.materialized_commit, workspace);
  if (sample.test_patch && sample.apply_test_patch !== false) {
    if (!applyPatch(workspace, sample.test_patch)) throw new Error(`test patch failed to apply for ${sample.id}`);
  }
  applySourceMutations(workspace, sample.source_mutations ?? []);
  const sourceFile = safeJoin(workspace, sample.source_path);
  if (!existsSync(sourceFile)) throw new Error(`source proof file missing: ${sample.source_path}`);
  const sourceHash = `sha256:${createHash('sha256').update(readFileSync(sourceFile)).digest('hex')}`;
  if (sourceHash !== sample.source_sha256) throw new Error(`source proof hash mismatch for ${sample.id}`);
  if (options.withGitBaseline !== false) initGitBaseline(workspace);
  if (options.applyPostBaseline !== false) {
    for (const edit of sample.post_baseline_edits ?? []) {
      const target = safeJoin(workspace, edit.path);
      writeFileSync(target, `${readFileSync(target, 'utf8')}${edit.append}`, 'utf8');
    }
  }
  return { source_sha256: sourceHash };
}

export function isTestFilePath(file) {
  const normalized = String(file).replaceAll('\\', '/');
  return /(?:^|\/)(?:tests?|testing)\//.test(normalized) && /(?:^|\/)test[^/]*\.py$/.test(normalized);
}

export function collectPytestNodeIds(pythonEnv, workspace) {
  const result = run(pythonEnv.command, ['-m', 'pytest', '-o', 'addopts=', '--collect-only', '-q'], {
    cwd: workspace,
    env: cleanEnv({ ...pythonEnv.env, PYTHONPATH: [path.join(workspace, 'src'), workspace].join(path.delimiter) }),
    timeoutMs: 120000,
    allowError: true,
  });
  return [...new Set(result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.includes('::') && isTestFilePath(line.split('::')[0])).map((line) => line.replaceAll('\\', '/')))].sort();
}

export function parseJunitCounts(text) {
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const match of text.matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = match[0];
    const value = (name) => {
      const found = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
      return found ? Number(found[1]) : 0;
    };
    totals.tests += value('tests');
    totals.failures += value('failures');
    totals.errors += value('errors');
    totals.skipped += value('skipped');
  }
  return { ...totals, executed: Math.max(0, totals.tests - totals.skipped) };
}

export async function runDirectPytest(pythonEnv, workspace, testFiles, timeoutMs = 25000) {
  const report = path.join(workspace, '.oracle-results.xml');
  if (existsSync(report)) throw new Error(`oracle report path must be fresh per workspace: ${report}`);
  const env = cleanEnv({
    ...pythonEnv.env,
    VIRTUAL_ENV: pythonEnv.venv_dir,
    PYTHONPATH: [path.join(workspace, 'src'), workspace].join(path.delimiter),
  });
  const started = Date.now();
  const result = await runAsync(
    pythonEnv.command,
    ['-m', 'pytest', '-o', 'addopts=', ...testFiles, `--junitxml=${report}`, '-q', '--disable-warnings'],
    { cwd: workspace, env, timeoutMs },
  );
  let counts = null;
  try {
    counts = parseJunitCounts(readFileSync(report, 'utf8'));
  } catch {
    counts = null;
  }
  return {
    exit_code: result.status,
    timed_out: result.timedOut || result.signal !== null,
    duration_ms: Date.now() - started,
    counts,
    stderr_tail: result.stderr.slice(-1000),
    stdout_tail: result.stdout.slice(-1000),
  };
}
