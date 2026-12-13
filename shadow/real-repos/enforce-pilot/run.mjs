import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

/**
 * Enforce pilot on a real repository.
 *
 * - Pass case: the real itsdangerous checkout with the qualified Pack; a Stop
 *   event must be allowed and the task verified.
 * - Block case: a copy of the same repository with a broken encoder; the same
 *   qualified Pack must return decision=block (deny_continue).
 * - Guard case: `hook install --mode enforce` without --acknowledge-enforce
 *   must be rejected.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const assayRepo = path.resolve(here, '../../..');
const cli = path.join(assayRepo, 'packages/cli/dist/index.js');
const repoDir = process.env.ASSAY_PILOT_REPO ?? 'D:/Study/Code/itsdangerous';
const negativeDir = process.env.ASSAY_PILOT_NEGATIVE ?? 'D:/Study/Code/itsdangerous-enforce-negative';
const qualifiedPack = path.join(here, 'qualified-pack.yaml');
const pack = parseYaml(await readFile(qualifiedPack, 'utf8'));
const taskId = pack.task_id;
const signer = 'Claude Code (agent, authorized by project owner Mr.Li)';

function runAssay(args, cwd, input) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 600000,
  });
}

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 60000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function cleanProject(dir) {
  await rm(path.join(dir, '.assay'), { recursive: true, force: true });
  await rm(path.join(dir, 'assay.config.json'), { force: true });
  await rm(path.join(dir, '.claude', 'settings.json'), { force: true });
}

/**
 * `assay init` writes evidence_dir inside the workspace, but the evidence
 * store requires it to live outside the workspace. Real projects therefore
 * need an explicit sibling evidence directory; the pilot config below does
 * that and the constraint is recorded in the acceptance record.
 */
async function prepareProject(dir) {
  await cleanProject(dir);
  const init = runAssay(['init'], dir);
  if (init.status !== 0) throw new Error(`assay init failed: ${init.stderr ?? init.stdout}`);
  const configFile = path.join(dir, 'assay.config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const evidenceDir = path.join('D:/Study/Code/.assay-evidence', path.basename(dir)).replaceAll('\\', '/');
  config.evidence_dir = evidenceDir;
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await rm(evidenceDir, { recursive: true, force: true });
}

async function installEnforce(dir, { acknowledge }) {
  await mkdir(path.join(dir, '.assay', 'packs'), { recursive: true });
  await cp(qualifiedPack, path.join(dir, '.assay', 'packs', 'qualified-pack.yaml'));
  const args = [
    'hook',
    'install',
    '--pack',
    '.assay/packs/qualified-pack.yaml',
    '--workspace',
    '.',
    '--mode',
    'enforce',
    '--repo',
    `pilot-${path.basename(dir)}`,
    '--cli-path',
    cli,
    '--write',
  ];
  if (acknowledge) args.push('--acknowledge-enforce');
  return runAssay(args, dir);
}

function stopEvent(dir, sessionId) {
  return JSON.stringify({
    hook_event_name: 'Stop',
    session_id: sessionId,
    cwd: dir,
    transcript_path: path.join(here, 'transcripts', `${sessionId}.jsonl`),
    last_assistant_message: 'enforce pilot completion request',
  });
}

function summarizeTask(showOutput) {
  const request = /request:\s+(\S+) verdict=(\S+) action=(\S+) enforced=(\S+) round=(\d+)/.exec(showOutput ?? '');
  const state = /state:\s+(\S+)/.exec(showOutput ?? '')?.[1] ?? null;
  return request
    ? {
        completion_request_id: request[1],
        verdict: request[2],
        action: request[3],
        enforced: request[4],
        remediation_round: Number(request[5]),
        task_state: state,
      }
    : { completion_request_id: null, task_state: state };
}

async function prepareNegativeCopy() {
  await rm(negativeDir, { recursive: true, force: true });
  await mkdir(negativeDir, { recursive: true });
  await cp(path.join(repoDir, 'src'), path.join(negativeDir, 'src'), { recursive: true });
  await cp(path.join(repoDir, 'tests'), path.join(negativeDir, 'tests'), { recursive: true });
  for (const file of ['pyproject.toml', 'uv.lock']) {
    await cp(path.join(repoDir, file), path.join(negativeDir, file));
  }
  const encodingFile = path.join(negativeDir, 'src', 'itsdangerous', 'encoding.py');
  const text = (await readFile(encodingFile, 'utf8')).replace(/\r\n/g, '\n');
  const anchor = '    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")';
  if (!text.includes(anchor)) throw new Error('negative mutation anchor not found');
  const mutated = text.replace(
    anchor,
    '    return b""\n    string = want_bytes(string)\n    return base64.urlsafe_b64encode(string).rstrip(b"=")',
  );
  await writeFile(encodingFile, mutated, 'utf8');
}

const evidence = {
  generated_at: new Date().toISOString(),
  reviewer: signer,
  authorization:
    'Project owner Mr.Li delegated sign-off and pilot execution to the AI agent; this is an agent-signed pilot, not a named human signature.',
  qualification: {
    pack_file: qualifiedPack,
    pack_id: pack.pack_id,
    pack_digest: pack.digest,
    status: pack.status,
    recommended_use: pack.qualification?.recommended_use ?? null,
    qualified_by: pack.qualification?.qualified_by ?? null,
    report_digest: pack.qualification?.report_digest ?? null,
  },
  repository: {
    url: 'https://github.com/pallets/itsdangerous.git',
    path: repoDir,
    commit: git(repoDir, ['rev-parse', 'HEAD']),
  },
};

try {
  // Guard: enforce install without the explicit acknowledge flag must fail.
  await prepareProject(repoDir);
  const guard = await installEnforce(repoDir, { acknowledge: false });
  evidence.guard = {
    command: 'assay hook install --mode enforce (without --acknowledge-enforce)',
    exit_code: guard.status,
    stderr: (guard.stderr ?? '').trim(),
    rejected:
      guard.status !== 0 &&
      /acknowledge-enforce/.test(`${guard.stderr ?? ''}${guard.stdout ?? ''}`),
  };
  if (!evidence.guard.rejected) {
    throw new Error(`enforce guard did not reject install: ${guard.stdout ?? ''}${guard.stderr ?? ''}`);
  }

  // Pass case: real checkout, qualified Pack, enforce mode.
  const installPass = await installEnforce(repoDir, { acknowledge: true });
  if (installPass.status !== 0) {
    throw new Error(`enforce install failed: ${installPass.stdout ?? ''}${installPass.stderr ?? ''}`);
  }
  const passEvent = stopEvent(repoDir, 'sess-enforce-pass-001');
  const passHook = runAssay(['hook', 'claude'], repoDir, passEvent);
  const passOutput = JSON.parse((passHook.stdout ?? '').trim() || '{}');
  const passTask = runAssay(['task', 'show', taskId], repoDir);
  evidence.pass = {
    mode: 'enforce',
    hook_event: JSON.parse(passEvent),
    hook_output: passOutput,
    hook_exit_code: passHook.status,
    task: summarizeTask(passTask.stdout ?? ''),
    task_show: (passTask.stdout ?? '').trim(),
    settings: JSON.parse(await readFile(path.join(repoDir, '.claude', 'settings.json'), 'utf8')),
    adapter_config: JSON.parse(await readFile(path.join(repoDir, '.assay', 'claude-code.json'), 'utf8')),
  };
  if (
    evidence.pass.task.verdict !== 'PASS' ||
    evidence.pass.task.action !== 'allow' ||
    evidence.pass.task.enforced !== 'yes'
  ) {
    throw new Error(`enforce pass case did not allow: ${JSON.stringify(evidence.pass.task)}`);
  }

  // Block case: same Pack, mutated real-repository copy.
  await prepareNegativeCopy();
  await prepareProject(negativeDir);
  const installBlock = await installEnforce(negativeDir, { acknowledge: true });
  if (installBlock.status !== 0) {
    throw new Error(`enforce install (negative) failed: ${installBlock.stdout ?? ''}${installBlock.stderr ?? ''}`);
  }
  const blockEvent = stopEvent(negativeDir, 'sess-enforce-block-001');
  const blockHook = runAssay(['hook', 'claude'], negativeDir, blockEvent);
  const blockOutput = JSON.parse((blockHook.stdout ?? '').trim() || '{}');
  const blockTask = runAssay(['task', 'show', taskId], negativeDir);
  evidence.block = {
    mode: 'enforce',
    repository: {
      path: negativeDir,
      mutation: 'base64_encode returns empty bytes; tests unchanged',
      commit: git(negativeDir, ['rev-parse', 'HEAD']),
    },
    hook_event: JSON.parse(blockEvent),
    hook_output: blockOutput,
    hook_exit_code: blockHook.status,
    task: summarizeTask(blockTask.stdout ?? ''),
    task_show: (blockTask.stdout ?? '').trim(),
  };
  if (
    blockOutput.decision !== 'block' ||
    evidence.block.task.verdict !== 'FAILED' ||
    evidence.block.task.action !== 'deny_continue' ||
    evidence.block.task.enforced !== 'yes'
  ) {
    throw new Error(`enforce block case did not block: ${JSON.stringify(evidence.block)}`);
  }

  await writeFile(path.join(here, 'enforce-pilot.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `${JSON.stringify(
      {
        guard_rejected: evidence.guard.rejected,
        pass: evidence.pass.task,
        block: evidence.block.task,
        block_decision: blockOutput.decision,
      },
      null,
      2,
    )}\n`,
  );
} finally {
  // Keep the projects for inspection; remove only transient transcripts.
  await rm(path.join(here, 'transcripts'), { recursive: true, force: true });
}