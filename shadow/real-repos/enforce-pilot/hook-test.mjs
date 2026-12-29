import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteDatabase } from '../../../packages/core/dist/index.js';

/**
 * Project-level `.claude/settings.json` test for the P2 host check.
 *
 * The test uses a real repository copy, merges the Assay hooks into a
 * pre-existing settings file (to prove existing keys/hooks are preserved),
 * installs enforce for the qualified Pack, then runs a real headless Claude
 * Code session and inspects the SQLite host_events/completion_requests.
 *
 * Headless still does not prove the interactive TUI rendering of systemMessage;
 * that residual is recorded in the report.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const assayRepo = path.resolve(here, '../../..');
const cli = path.join(assayRepo, 'packages/cli/dist/index.js');
const sourceRepo = process.env.ASSAY_PILOT_REPO ?? 'D:/Study/Code/itsdangerous';
const projectDir = process.env.ASSAY_HOOKTEST_REPO ?? 'D:/Study/Code/itsdangerous-hooktest';
const qualifiedPack = path.join(here, 'qualified-pack.yaml');
const evidenceDir = 'D:/Study/Code/.assay-evidence/itsdangerous-hooktest';
const claudeExe =
  process.env.ASSAY_CLAUDE_EXE ??
  'D:/Study/Software/nodejs/node_global/node_modules/@anthropic-ai/claude-code/bin/claude.exe';

function runAssay(args, cwd, input) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, ASSAY_CONFIG: '' },
    timeout: 600000,
  });
}

async function prepareProject() {
  await rm(projectDir, { recursive: true, force: true });
  await rm(evidenceDir, { recursive: true, force: true });
  await mkdir(projectDir, { recursive: true });
  await cp(path.join(sourceRepo, 'src'), path.join(projectDir, 'src'), { recursive: true });
  await cp(path.join(sourceRepo, 'tests'), path.join(projectDir, 'tests'), { recursive: true });
  for (const file of ['pyproject.toml', 'uv.lock']) {
    await cp(path.join(sourceRepo, file), path.join(projectDir, file));
  }
  // A pre-existing settings file that the Assay merge must preserve.
  await mkdir(path.join(projectDir, '.claude'), { recursive: true });
  await writeFile(
    path.join(projectDir, '.claude', 'settings.json'),
    `${JSON.stringify(
      {
        customKey: { keep: true },
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'node -e "process.exit(0)"' }] }],
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const init = runAssay(['init'], projectDir);
  if (init.status !== 0) throw new Error(`assay init failed: ${init.stderr ?? init.stdout}`);
  const configFile = path.join(projectDir, 'assay.config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.evidence_dir = evidenceDir;
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await mkdir(path.join(projectDir, '.assay', 'packs'), { recursive: true });
  await cp(qualifiedPack, path.join(projectDir, '.assay', 'packs', 'qualified-pack.yaml'));
  const install = runAssay(
    [
      'hook',
      'install',
      '--pack',
      '.assay/packs/qualified-pack.yaml',
      '--workspace',
      '.',
      '--mode',
      'enforce',
      '--repo',
      'pilot-itsdangerous-hooktest',
      '--cli-path',
      cli,
      '--write',
      '--acknowledge-enforce',
    ],
    projectDir,
  );
  if (install.status !== 0) throw new Error(`hook install failed: ${install.stdout ?? ''}${install.stderr ?? ''}`);
  return JSON.parse(await readFile(path.join(projectDir, '.claude', 'settings.json'), 'utf8'));
}

function selectHostEvents(dbPath) {
  const db = new SqliteDatabase(dbPath, { readonly: true });
  try {
    const sessions = db
      .prepare('SELECT session_id, MAX(at) AS last_at FROM host_events GROUP BY session_id ORDER BY last_at DESC')
      .all();
    const sessionId = sessions[0]?.session_id ?? null;
    const events = sessionId
      ? db.prepare('SELECT kind, COUNT(*) AS count FROM host_events WHERE session_id = ? GROUP BY kind ORDER BY kind').all(sessionId)
      : [];
    const requests = db
      .prepare(
        'SELECT completion_request_id, task_id, mode, host, verdict, action, enforced, remediation_round, created_at ' +
          'FROM completion_requests ORDER BY created_at DESC',
      )
      .all();
    const tasks = db.prepare('SELECT id AS task_id, state FROM tasks').all();
    return { sessions, session_id: sessionId, events, requests, tasks };
  } finally {
    db.close();
  }
}

const settings = await prepareProject();
const prompt =
  'Use the Bash tool to run exactly two commands, as two separate Bash tool calls: ' +
  'first `node -e "console.log(\'hook-test-ok\')"`, then `node -e "process.exit(7)"`. ' +
  'The second command is expected to fail; do not retry it. After both calls, reply with the single word DONE.';

const claude = spawnSync(
  claudeExe,
  ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions'],
  { cwd: projectDir, encoding: 'utf8', timeout: 600000, env: { ...process.env } },
);

const dbPath = path.join(projectDir, '.assay', 'assay.db');
const observed = selectHostEvents(dbPath);
const output = `${claude.stdout ?? ''}${claude.stderr ?? ''}`;
const systemMessages = output
  .split(/\r?\n/)
  .filter((line) => line.includes('Assay:') || line.includes('assurance') || line.includes('systemMessage'))
  .slice(0, 20);

const report = {
  generated_at: new Date().toISOString(),
  purpose:
    'Verify project-level .claude/settings.json merge and hook loading in a real Claude Code session (headless).',
  project: {
    path: projectDir,
    source: sourceRepo,
    settings_file: path.join(projectDir, '.claude', 'settings.json'),
    settings,
    mode: 'enforce',
  },
  claude: {
    version: spawnSync(claudeExe, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? null,
    exit_code: claude.status,
    timed_out: claude.error?.code === 'ETIMEDOUT',
    output_tail: output.slice(-4000),
  },
  observed,
  settings_merge: {
    preserved_custom_key: settings.customKey?.keep === true,
    preserved_session_start: Array.isArray(settings.hooks?.SessionStart) && settings.hooks.SessionStart.length > 0,
    assay_events_present: ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SessionEnd'].filter(
      (event) => Array.isArray(settings.hooks?.[event]) && settings.hooks[event].length > 0,
    ),
  },
  host_events_observed: observed.events.map((item) => item.kind),
  completion_requests_observed: observed.requests,
  system_messages_seen_in_output: systemMessages,
  interactive_tui_rendering: 'NOT_VERIFIED_HEADLESS',
};

await writeFile(path.join(here, 'hook-project-settings-test.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify(
    {
      claude_exit: claude.status,
      session_id: observed.session_id,
      event_kinds: observed.events,
      requests: observed.requests.map((item) => ({
        verdict: item.verdict,
        action: item.action,
        enforced: item.enforced,
        mode: item.mode,
      })),
      tasks: observed.tasks,
      merge: report.settings_merge,
    },
    null,
    2,
  )}\n`,
);
if (claude.error?.code === 'ETIMEDOUT') process.exitCode = 1;