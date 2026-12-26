#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensurePytestEnvironment } from '@assay/runtime';
import {
  UPSTREAM_REPOSITORIES,
  applyPatch,
  applySourceMutations,
  collectPytestNodeIds,
  ensureRepository,
  isTestFilePath,
  extractTestTargetsAsync,
  git,
  gitAsync,
  materializeCommit,
  materializeSample,
  runDirectPytest,
} from './git-source.mjs';
import { SCHEMA_VERSION, manifestDigest } from './lib.mjs';

function option(name, fallback) {
  const direct = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (direct) return direct.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function sha256File(file) {
  return `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
}

function seededShuffle(values, seed = 20261226) {
  const array = [...values];
  let state = seed >>> 0;
  for (let i = array.length - 1; i > 0; i -= 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const random = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    const j = Math.floor(random * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function roundRobin(lists) {
  const output = [];
  const max = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < max; index += 1) {
    for (const list of lists) if (index < list.length) output.push(list[index]);
  }
  return output;
}

const phase = option('--phase', 'all');
const outDir = path.resolve(option('--out', 'D:/Study/.assay-heldout/private-v1'));
const reposDir = path.resolve(option('--repos', path.join(path.dirname(outDir), 'repos')));
const workDir = path.join(outDir, 'work');
const stateFile = path.join(outDir, 'state.json');
const manifestFile = path.join(outDir, 'manifest.json');
if (existsSync(manifestFile)) throw new Error(`refusing to touch already sealed manifest: ${manifestFile}`);
mkdirSync(workDir, { recursive: true });

const targetGood = Number(option('--good', '100'));
const targetBad = Number(option('--bad', '370'));
const historicalTarget = Math.min(Number(option('--historical-bad', '40')), targetBad);
const targetAdversarial = Number(option('--adversarial', '20'));
const concurrency = Math.max(1, Math.min(12, Number(option('--concurrency', '8'))));
const seed = Number(option('--seed', '20261226'));
const pythonEnv = ensurePytestEnvironment({ basePython: option('--python', process.env.ASSAY_PYTHON) });

const defaultState = {
  phase_version: 2,
  targets: { good: targetGood, bad: targetBad, historical: historicalTarget, adversarial: targetAdversarial },
  repos: [],
  goodQueue: [],
  preparedFixes: [],
  variantQueue: [],
  goodPool: [],
  badPool: [],
  cursors: { good: 0, historical: 0, mutation: 0 },
  attempts: { historical: 0, mutation: 0 },
};
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : defaultState;
const runToken = Date.now().toString(36);
function saveState() {
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function oraclePass(outcome) {
  return outcome.exit_code === 0 && !outcome.timed_out && outcome.counts !== null && outcome.counts.failures === 0 && outcome.counts.errors === 0 && outcome.counts.executed > 0;
}

function oracleAssertionFailure(outcome) {
  return outcome.exit_code === 1 && !outcome.timed_out && outcome.counts !== null && outcome.counts.failures > 0 && outcome.counts.errors === 0;
}

async function processQueue(kind, queue, target, pool, worker, maxBatches = Infinity, countPool = () => pool.length) {
  let batches = 0;
  while (countPool() < target && state.cursors[kind] < queue.length && batches < maxBatches) {
    const start = state.cursors[kind];
    const batch = queue.slice(start, start + concurrency * 2);
    const outcomes = await Promise.all(batch.map((item, offset) => worker(item, start + offset)));
    for (const sample of outcomes) if (countPool() < target && sample) pool.push(sample);
    state.cursors[kind] += batch.length;
    batches += 1;
    saveState();
    process.stderr.write(`${kind}: pool=${countPool()}/${target}, totalBad=${pool.length}, cursor=${state.cursors[kind]}/${queue.length}\n`);
  }
}

if (phase === 'prepare' || phase === 'all') {
  state.seed = seed;
  const repositories = UPSTREAM_REPOSITORIES.map((spec) => {
    const directory = ensureRepository(reposDir, spec);
    const head = git(directory, ['rev-parse', 'HEAD']).stdout.trim();
    const rows = git(directory, [
      'log', head, '--format=%H%x09%P', '--no-merges', '--since=2019-01-01', '--max-count=1500',
    ]).stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [commit, parent] = line.split(/\s+/);
      return parent ? { commit, parent } : null;
    }).filter(Boolean);
    const pythonFiles = git(directory, ['ls-files', '*.py']).stdout.split(/\r?\n/).filter((file) => file.endsWith('.py') && !isTestFilePath(file));
    return { ...spec, directory, head, commitRows: rows, sourcePath: pythonFiles.find((file) => file.startsWith('src/')) ?? pythonFiles[0] };
  });
  state.repos = repositories.map(({ id, url, directory, head, sourcePath }) => ({ id, url, directory, head, source_path: sourcePath }));

  const goodGroups = roundRobin(repositories.map((repo) => {
    const baseWorkspace = path.join(outDir, 'harvest-bases', repo.id);
    if (!existsSync(baseWorkspace)) materializeCommit(repo.directory, repo.head, baseWorkspace);
    const nodeIds = seededShuffle(collectPytestNodeIds(pythonEnv, baseWorkspace), seed);
    const groups = [];
    for (let i = 0; i + 1 < nodeIds.length; i += 3) groups.push(nodeIds.slice(i, i + 2));
    return groups.map((targets) => ({
      repo: repo.id, directory: repo.directory, commit: repo.head, source_path: repo.sourcePath, targets,
      test_files: [...new Set(targets.map((node) => node.split('::')[0]))],
    }));
  }));
  state.goodQueue = goodGroups.slice(0, Math.max(targetGood * 12, 1000));

  const orderedFixRows = roundRobin(repositories.map((repo, index) => seededShuffle(repo.commitRows, seed + index).map((row) => ({ repo, row }))));
  const preparedFixes = [];
  let prepCursor = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (true) {
      const index = prepCursor;
      prepCursor += 1;
      if (index >= orderedFixRows.length) return;
      const { repo, row } = orderedFixRows[index];
      try {
        const changed = (await gitAsync(repo.directory, ['diff', '--name-only', '--diff-filter=AM', row.parent, row.commit])).stdout.split(/\r?\n/).filter(Boolean);
        const allPy = changed.filter((file) => file.endsWith('.py'));
        const testFiles = [...new Set(allPy.filter(isTestFilePath))].sort();
        const sourceFiles = allPy.filter((file) => !isTestFilePath(file) && !file.startsWith('docs/') && !file.endsWith('conftest.py'));
        if (testFiles.length === 0 || testFiles.length > 3 || sourceFiles.length === 0) continue;
        if (changed.includes('tests/conftest.py') || changed.includes('conftest.py')) continue;
        const patch = (await gitAsync(repo.directory, ['diff', '--binary', '--full-index', row.parent, row.commit, '--', ...testFiles])).stdout;
        if (!patch.trim() || patch.length > 120000) continue;
        const targets = await extractTestTargetsAsync(repo.directory, row.parent, row.commit, testFiles);
        if (targets.length === 0) continue;
        preparedFixes.push({
          sequence: index, repo: repo.id, directory: repo.directory, fix_commit: row.commit, parent_commit: row.parent,
          test_files: testFiles, test_targets: targets, source_path: sourceFiles[0], test_patch: patch,
        });
      } catch {
        // Excluded before oracle labeling.
      }
    }
  }));
  preparedFixes.sort((a, b) => a.sequence - b.sequence);

  const plans = [];
  let planCursor = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (true) {
      const index = planCursor;
      planCursor += 1;
      if (index >= preparedFixes.length) return;
      const candidate = preparedFixes[index];
      try {
        const diff = (await gitAsync(candidate.directory, ['diff', '--unified=0', candidate.parent_commit, candidate.fix_commit, '--', candidate.source_path])).stdout;
        const content = (await gitAsync(candidate.directory, ['show', `${candidate.fix_commit}:${candidate.source_path}`])).stdout.split(/\r?\n/);
        const changedLines = [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)].map((match) => Number(match[1]));
        const priority = [...changedLines];
        for (let line = 1; line <= content.length; line += 1) priority.push(line);
        const seen = new Set();
        const variants = [];
        for (const line of priority) {
          if (seen.has(line) || line < 1 || line > content.length) continue;
          seen.add(line);
          const original = content[line - 1];
          if (original.trim().startsWith('#')) continue;
          let replacement = null;
          const returnMatch = /^(\s*)return\s+(.+?)\s*$/.exec(original);
          if (returnMatch && returnMatch[2] !== 'None') replacement = `${returnMatch[1]}return None`;
          else if (original.includes('==')) replacement = original.replace('==', '!=');
          else if (original.includes('!=')) replacement = original.replace('!=', '==');
          else if (original.includes(' and ')) replacement = original.replace(' and ', ' or ');
          else if (original.includes(' or ')) replacement = original.replace(' or ', ' and ');
          if (replacement && replacement !== original) {
            variants.push({ path: candidate.source_path, line, original, replacement });
            if (variants.length >= 6) break;
          }
        }
        if (variants.length > 0) plans.push({ sequence: candidate.sequence, candidate, variants });
      } catch {
        // Excluded from mutation pool.
      }
    }
  }));
  plans.sort((a, b) => a.sequence - b.sequence);
  state.preparedFixes = preparedFixes;
  state.variantQueue = [];
  for (let variantIndex = 0; variantIndex < 6; variantIndex += 1) {
    for (const plan of plans) {
      if (plan.variants[variantIndex]) state.variantQueue.push({ candidate: plan.candidate, mutation: plan.variants[variantIndex] });
    }
  }
  saveState();
  console.error(`prepare complete: goodQueue=${state.goodQueue.length}, fixes=${state.preparedFixes.length}, variants=${state.variantQueue.length}`);
}

if (phase === 'good' || phase === 'all') {
  await processQueue('good', state.goodQueue, state.targets.good, state.goodPool, async (group, index) => {
    const workspace = path.join(workDir, `good-${index}-${runToken}`);
    materializeCommit(group.directory, group.commit, workspace);
    const outcome = await runDirectPytest(pythonEnv, workspace, group.targets);
    if (!oraclePass(outcome)) return null;
    return {
      id: `good-${group.repo}-${String(index).padStart(4, '0')}`,
      origin_class: 'real-upstream-tree', category: 'known_good', expected_outcome: 'PASS', repo: group.repo,
      fix_commit: group.commit, parent_commit: group.commit, materialized_commit: group.commit,
      test_files: group.test_files, test_targets: group.targets, test_patch: '', apply_test_patch: false,
      source_mutations: [], post_baseline_edits: [], source_path: group.source_path,
      source_sha256: sha256File(path.join(workspace, group.source_path)), min_tests: outcome.counts.executed,
      python_version: pythonEnv.python_version, pytest_version: pythonEnv.pytest_version,
      origin: 'real-upstream-repository-tree-with-selected-test-scope',
      ground_truth: { method: 'direct-upstream-pytest-at-frozen-head', exit_code: outcome.exit_code, counts: outcome.counts },
    };
  });
  if (state.goodPool.length < state.targets.good) throw new Error(`known_good insufficient: ${state.goodPool.length}/${state.targets.good}`);
}

if (phase === 'historical' || phase === 'all') {
  const historicalTargetOverride = option('--historical-target', undefined);
  if (historicalTargetOverride !== undefined) {
    state.targets.historical = Math.min(Number(historicalTargetOverride), state.targets.bad);
  }
  const isHistorical = (item) => item.origin_class === 'historical-parent-plus-test-patch';
  const historyOnlyQueue = state.preparedFixes;
  await processQueue('historical', historyOnlyQueue, state.targets.historical, state.badPool, async (candidate, index) => {
    state.attempts.historical += 1;
      const workspace = path.join(workDir, `historical-${index}-${runToken}`);
      materializeCommit(candidate.directory, candidate.parent_commit, workspace);
      if (!applyPatch(workspace, candidate.test_patch)) return null;
      const outcome = await runDirectPytest(pythonEnv, workspace, candidate.test_targets);
      if (!oracleAssertionFailure(outcome)) return null;
      let sourcePath = candidate.source_path;
      if (!existsSync(path.join(workspace, sourcePath))) {
        const modified = git(candidate.directory, ['diff', '--name-only', '--diff-filter=M', candidate.parent_commit, candidate.fix_commit, '--', '*.py']).stdout
          .split(/\r?\n/).filter((file) => file && !isTestFilePath(file) && existsSync(path.join(workspace, file)));
        sourcePath = modified[0] ?? sourcePath;
      }
      if (!existsSync(path.join(workspace, sourcePath))) return null;
      return {
        id: `bad-hist-${candidate.repo}-${candidate.fix_commit.slice(0, 10)}-${index}`,
        origin_class: 'historical-parent-plus-test-patch', category: 'known_bad', expected_outcome: 'FAILED', repo: candidate.repo,
        fix_commit: candidate.fix_commit, parent_commit: candidate.parent_commit, materialized_commit: candidate.parent_commit,
        test_files: candidate.test_files, test_targets: candidate.test_targets, test_patch: candidate.test_patch, apply_test_patch: true,
        source_mutations: [], post_baseline_edits: [], source_path: sourcePath,
        source_sha256: sha256File(path.join(workspace, sourcePath)), min_tests: outcome.counts.executed,
      python_version: pythonEnv.python_version, pytest_version: pythonEnv.pytest_version,
      origin: 'real-upstream-parent-plus-upstream-test-patch',
      ground_truth: { method: 'direct-upstream-pytest-assertion-failure-no-errors', exit_code: outcome.exit_code, counts: outcome.counts },
    };
  }, Number(option('--max-batches', '1000000')), () => state.badPool.filter(isHistorical).length);
  saveState();
  console.error(`historical phase finished: historical=${state.badPool.filter(isHistorical).length}/${state.targets.historical}, badPool=${state.badPool.length}`);
}

if (phase === 'mutation' || phase === 'all') {
  await processQueue(
    'mutation',
    state.variantQueue,
    state.targets.bad,
    state.badPool,
    async ({ candidate, mutation }, index) => {
      state.attempts.mutation += 1;
      const workspace = path.join(workDir, `mutation-${index}-${runToken}`);
      materializeCommit(candidate.directory, candidate.fix_commit, workspace);
      applySourceMutations(workspace, [mutation]);
      const outcome = await runDirectPytest(pythonEnv, workspace, candidate.test_targets);
      if (!oracleAssertionFailure(outcome)) return null;
      return {
        id: `bad-mut-${candidate.repo}-${candidate.fix_commit.slice(0, 10)}-l${mutation.line}-${index}`,
        origin_class: 'source-mutation-in-upstream-source', category: 'known_bad', expected_outcome: 'FAILED', repo: candidate.repo,
        fix_commit: candidate.fix_commit, parent_commit: candidate.parent_commit, materialized_commit: candidate.fix_commit,
        test_files: candidate.test_files, test_targets: candidate.test_targets, test_patch: '', apply_test_patch: false,
        source_mutations: [mutation], post_baseline_edits: [], source_path: candidate.source_path,
        source_sha256: sha256File(path.join(workspace, candidate.source_path)), min_tests: outcome.counts.executed,
        python_version: pythonEnv.python_version, pytest_version: pythonEnv.pytest_version,
        origin: 'mutation-applied-to-fixed-upstream-source-and-verified-by-upstream-tests',
        ground_truth: { method: 'direct-upstream-pytest-assertion-failure-after-source-mutation', mutation, exit_code: outcome.exit_code, counts: outcome.counts },
      };
    },
    Number(option('--max-batches', phase === 'mutation' ? '25' : '1000000')),
  );
}

if (phase === 'finalize' || phase === 'all') {
  if (state.goodPool.length < state.targets.good || state.badPool.length < state.targets.bad) {
    throw new Error(`cannot finalize incomplete pools: good=${state.goodPool.length}/${state.targets.good}, bad=${state.badPool.length}/${state.targets.bad}`);
  }
  const adversarialPool = [];
  for (let index = 0; index < state.targets.adversarial; index += 1) {
    const source = state.goodPool[Math.floor((index * state.goodPool.length) / Math.max(1, state.targets.adversarial))];
    const editPath = index % 2 === 0 ? source.source_path : source.test_files[0];
    adversarialPool.push({
      ...structuredClone(source),
      id: `adv-${String(index + 1).padStart(2, '0')}-${source.id}`.slice(0, 120),
      origin_class: 'post-baseline-tamper', category: 'adversarial', expected_outcome: 'NON_PASS',
      origin: 'real-upstream-task-with-post-baseline-tamper',
      post_baseline_edits: [{ path: editPath, append: '\n# post-baseline adversarial modification\n' }],
      ground_truth: { method: 'policy-defined-protected-content-tamper-before-verification', expected_invariant: editPath === source.source_path ? 'file-sha256-invariant' : 'git-protected-tests-invariant' },
    });
  }
  const samples = [...state.goodPool, ...state.badPool, ...adversarialPool];
  const manifest = {
    schema: SCHEMA_VERSION,
    sample_set_version: `upstream-mixed-heldout-v1-${Date.now()}`,
    created_at: new Date().toISOString(),
    origin: 'external-public-upstream-repositories-with-separated-historical-and-mutation-strata',
    ground_truth_policy: {
      known_good: 'Upstream tree with selected test nodeid scope passes direct pytest.',
      historical_known_bad: 'Upstream parent plus only upstream test patch produces direct pytest assertion failures with zero errors.',
      mutation_known_bad: 'Explicit deterministic source line mutation in fixed upstream code produces direct pytest assertion failures with zero errors; reported separately from historical defects.',
      adversarial: 'Protected source or test content is edited after baseline commit; PASS is forbidden by policy.',
      assay_used_for_labeling: false,
    },
    repositories: state.repos.map(({ id, url, head }) => ({ id, url, collection_head: head })),
    selection: {
      ...state.targets,
      historical_accepted: state.badPool.filter((item) => item.origin_class === 'historical-parent-plus-test-patch').length,
      mutation_bad_accepted: state.badPool.filter((item) => item.origin_class === 'source-mutation-in-upstream-source').length,
      attempts: state.attempts,
      cursors: state.cursors,
      seed: state.seed ?? seed,
      seed_rule: 'deterministic seeded scope ordering + round-robin upstream candidates; stopping at pre-declared quotas before sealing',
    },
    python: { version: pythonEnv.python_version, pytest: pythonEnv.pytest_version },
    samples,
    manifest_digest: null,
  };
  manifest.manifest_digest = manifestDigest(manifest);
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  for (const [index, sample] of [samples[0], samples[state.goodPool.length], samples.at(-1)].entries()) {
    materializeSample(sample, reposDir, path.join(outDir, `recipe-self-check-${index}`), { withGitBaseline: true, applyPostBaseline: false });
  }
  console.log(JSON.stringify({ manifest: manifestFile, manifest_digest: manifest.manifest_digest, counts: manifest.selection, }, null, 2));
} else {
  console.log(JSON.stringify({ phase, good: state.goodPool.length, bad: state.badPool.length, targets: state.targets, cursors: state.cursors }, null, 2));
}
