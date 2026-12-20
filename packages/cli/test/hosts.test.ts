import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const cli = path.join(repo, 'packages/cli/dist/index.js');

function run(cwd: string, args: string[], home: string) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    HERMES_HOME: path.join(home, '.hermes'),
    DSH_HOME: path.join(home, '.dsh'),
    ASSAY_SKIP_HOST_CLI: '1',
    ASSAY_CONFIG: '',
  };
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env, timeout: 60000 });
}

async function sandbox(t: TestContext): Promise<{ home: string; project: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'assay-host-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  t.after(async () => rm(root, { recursive: true, force: true }));
  return { home, project };
}

test('host setup prints Qoder CN and Trae CN targets', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'qoder-cn,trae-cn'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\.qoder[\\/]skills/);
  assert.match(result.stdout, /\.trae[\\/]skills/);
  assert.match(result.stdout, /"serve"/);
  assert.match(result.stdout, /"--workspace"/);
  assert.match(result.stdout, /can_block_stop: 否/);
});

test('host setup --write creates skill files and MCP config', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(project, '.agents/skills/assay/SKILL.md')));
  assert.ok(existsSync(path.join(project, '.qoder/skills/assay/SKILL.md')));
  const mcpFile = path.join(home, '.qoder-cn/mcp.json');
  assert.ok(existsSync(mcpFile));
  const mcp = JSON.parse(await readFile(mcpFile, 'utf8'));
  assert.ok(mcp.mcpServers.assay.args.includes('--workspace'));
  assert.ok(mcp.mcpServers.assay.args.includes(project));
});

test('host setup --write is idempotent and refuses conflicting entry without --force', async (t) => {
  const { home, project } = await sandbox(t);
  const first = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write'], home);
  assert.equal(first.status, 0, first.stderr);
  const mcpFile = path.join(home, '.qoder-cn/mcp.json');
  const before = await readFile(mcpFile, 'utf8');
  const second = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write'], home);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(mcpFile, 'utf8'), before);

  const doc = JSON.parse(before);
  doc.mcpServers.assay.args = ['stale'];
  await writeFile(mcpFile, `${JSON.stringify(doc, null, 2)}\n`);
  const conflict = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write'], home);
  assert.equal(conflict.status, 3);
  assert.match(conflict.stderr, /already exists/);
  const forced = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write', '--force'], home);
  assert.equal(forced.status, 0, forced.stderr);
  const replaced = JSON.parse(await readFile(mcpFile, 'utf8'));
  assert.ok(replaced.mcpServers.assay.args.includes('--workspace'));
});

test('host setup --write targets Trae CN mcp.json under APPDATA', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'trae-cn', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  const mcpFile = path.join(home, 'AppData/Roaming/Trae CN/User/mcp.json');
  assert.ok(existsSync(mcpFile));
  const skillFile = path.join(project, '.trae/skills/assay/SKILL.md');
  assert.ok(existsSync(skillFile));
  const skill = await readFile(skillFile, 'utf8');
  assert.match(skill, /assay_answer_verify/);
  assert.match(skill, /未改动任何文件/);
  assert.match(skill, /任何用户请求的最终答复前/);
});

test('host setup --cli-path points MCP at the local build', async (t) => {
  const { home, project } = await sandbox(t);
  const localCli = path.join(repo, 'packages/cli/dist/index.js');
  const result = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write', '--cli-path', localCli], home);
  assert.equal(result.status, 0, result.stderr);
  const mcp = JSON.parse(await readFile(path.join(home, '.qoder-cn/mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.assay.command, 'node');
  assert.equal(mcp.mcpServers.assay.args[0], localCli);
});

test('doctor reports Qoder CN as unverified L1', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['doctor', '--host', 'qoder-cn'], home);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /L1/);
  assert.match(result.stdout, /否/);
  assert.match(result.stdout, /未发布/);
});

test('mcp serve accepts --workspace', async (t) => {
  const { home, project } = await sandbox(t);
  const result = spawnSync(process.execPath, [cli, 'mcp', 'serve', '--workspace', project], {
    cwd: home,
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1.0.0"}}\n',
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') },
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"serverInfo"/);
  assert.match(result.stdout, /"name":"assay"/);
});

test('host setup --host all --write installs Claude Code, Hermes, Qoder CN, Trae CN and DeepSeek Harness', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'all', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  for (const relative of [
    '.claude/skills/assay/SKILL.md',
    '.qoder/skills/assay/SKILL.md',
    '.trae/skills/assay/SKILL.md',
    '.dsh/skills/assay/SKILL.md',
    '.agents/skills/assay/SKILL.md',
    '.mcp.json',
    '.assay/hermes.json',
    '.assay/deepseek-harness.json',
    '.assay/deepseek-harness.patch.yml',
  ]) {
    assert.ok(existsSync(path.join(project, relative)), `missing ${relative}`);
  }
  const claudeMcp = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers.assay.command, 'node');
  assert.equal(claudeMcp.mcpServers.assay.args[0], path.resolve(cli));
  const qoderMcp = JSON.parse(await readFile(path.join(home, '.qoder-cn/mcp.json'), 'utf8'));
  assert.equal(qoderMcp.mcpServers.assay.command, 'node');
  assert.equal(qoderMcp.mcpServers.assay.args[0], path.resolve(cli));
  const hermesConfig = JSON.parse(await readFile(path.join(project, '.assay/hermes.json'), 'utf8'));
  assert.equal(hermesConfig.project_root, path.resolve(project));
  assert.equal(hermesConfig.assay_cli, path.resolve(cli));
  assert.equal(hermesConfig.mode, 'audit');
  assert.ok(existsSync(path.join(home, '.hermes/plugins/assay/plugin.yaml')));
  assert.ok(existsSync(path.join(home, '.hermes/plugins/assay/__init__.py')));
  for (const relative of ['index.js', 'client.js', 'icon.svg', 'package.json', 'cordis.patch.yml']) {
    assert.ok(existsSync(path.join(home, '.dsh/plugins/assay', relative)), `missing dsh plugin ${relative}`);
  }
  const dshConfig = JSON.parse(await readFile(path.join(project, '.assay/deepseek-harness.json'), 'utf8'));
  assert.equal(dshConfig.project_root, path.resolve(project));
  assert.equal(dshConfig.assay_cli, path.resolve(cli));
  assert.equal(dshConfig.mode, 'audit');
  const dshPatch = await readFile(path.join(project, '.assay/deepseek-harness.patch.yml'), 'utf8');
  assert.match(dshPatch, /id: assay-deepseek-harness/);
  assert.match(dshPatch, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(result.stdout, /verify:\s+claude-code mcp ok \(8 tools\)/);
  assert.match(result.stdout, /verify:\s+qoder-cn mcp ok \(8 tools\)/);
  assert.match(result.stdout, /verify:\s+trae-cn mcp ok \(8 tools\)/);
});

test('host setup --host deepseek-harness prints plugin targets and dry-runs', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'deepseek-harness'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /deepseek-harness \(DeepSeek Harness\)/);
  assert.match(result.stdout, /\.dsh[\\/]skills/);
  assert.match(result.stdout, /deepseek-harness\.patch\.yml/);
  assert.match(result.stdout, /dsh --patch \.assay\/deepseek-harness\.patch\.yml/);
  assert.match(result.stdout, /status:\s+unverified/);
  assert.match(result.stdout, /can_block_stop: 是/);
  assert.ok(!existsSync(path.join(project, '.assay/deepseek-harness.patch.yml')));
  assert.ok(!existsSync(path.join(home, '.dsh/plugins/assay/index.js')));
});

test('host setup --host deepseek-harness --write installs the Cordis plugin, config and patch', async (t) => {
  const { home, project } = await sandbox(t);
  const localCli = path.join(repo, 'packages/cli/dist/index.js');
  const result = run(project, ['host', 'setup', '--host', 'deepseek-harness', '--write', '--cli-path', localCli], home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(project, '.dsh/skills/assay/SKILL.md')));
  assert.ok(existsSync(path.join(project, '.agents/skills/assay/SKILL.md')));
  for (const relative of ['index.js', 'client.js', 'icon.svg', 'package.json', 'cordis.patch.yml']) {
    assert.ok(existsSync(path.join(home, '.dsh/plugins/assay', relative)), `missing plugin ${relative}`);
  }
  const pluginPkg = JSON.parse(await readFile(path.join(home, '.dsh/plugins/assay/package.json'), 'utf8'));
  assert.deepEqual(pluginPkg.dsh?.bundle, { patch: './cordis.patch.yml' });
  assert.equal(pluginPkg.dsh?.client?.platform, 'web');
  assert.equal(pluginPkg.exports?.['./client'], './client.js');
  assert.equal(pluginPkg.main, 'index.js');
  assert.ok(pluginPkg.files.includes('client.js'));
  assert.ok(pluginPkg.files.includes('icon.svg'));
  const pluginJs = await readFile(path.join(home, '.dsh/plugins/assay/index.js'), 'utf8');
  assert.match(pluginJs, /agent\/turn-stopping/);
  assert.match(pluginJs, /steer/);
  const pluginClient = await readFile(path.join(home, '.dsh/plugins/assay/client.js'), 'utf8');
  assert.match(pluginClient, /__ModuleLoader__\.load/);
  assert.match(pluginClient, /id:\s*"assay-dsh-plugin"/);
  assert.match(pluginClient, /sidebar\.panellist/);
  assert.match(pluginClient, /assay-workbench/);
  const pluginIcon = await readFile(path.join(home, '.dsh/plugins/assay/icon.svg'), 'utf8');
  assert.match(pluginIcon, /^<svg[\s\S]*<\/svg>\s*$/);

  const config = JSON.parse(await readFile(path.join(project, '.assay/deepseek-harness.json'), 'utf8'));
  assert.equal(config.project_root, path.resolve(project));
  assert.equal(config.assay_cli, path.resolve(localCli));
  assert.equal(config.mode, 'audit');
  assert.equal(config.task_id, 'deepseek-harness-task');
  assert.equal(config.answer_verify, true);

  const patch = await readFile(path.join(project, '.assay/deepseek-harness.patch.yml'), 'utf8');
  assert.match(patch, /id: assay-deepseek-harness/);
  assert.match(patch, /id: mcp-assay/);
  assert.match(patch, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(patch, /serverName: assay/);
  assert.match(patch, /transport: stdio/);
  assert.match(patch, /--workspace/);
  assert.match(patch, /config_path:/);
  assert.ok(patch.includes(path.resolve(localCli)));
  assert.ok(patch.includes(path.resolve(project)));

  const before = await readFile(path.join(project, '.assay/deepseek-harness.patch.yml'), 'utf8');
  const again = run(project, ['host', 'setup', '--host', 'deepseek-harness', '--write', '--cli-path', localCli], home);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await readFile(path.join(project, '.assay/deepseek-harness.patch.yml'), 'utf8'), before);
  assert.match(again.stdout, /deepseek-harness: plugin .* \(unchanged\)/);
});

test('host setup --host auto detects DeepSeek Harness from DSH home', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(home, '.dsh'), { recursive: true });
  const result = run(project, ['host', 'setup', '--host', 'auto', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(project, '.dsh/skills/assay/SKILL.md')));
  assert.ok(existsSync(path.join(project, '.assay/deepseek-harness.patch.yml')));
  assert.ok(existsSync(path.join(home, '.dsh/plugins/assay/index.js')));
  assert.ok(!existsSync(path.join(project, '.qoder/skills/assay/SKILL.md')));
});

test('doctor reports DeepSeek Harness as an unverified L2 plugin host', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['doctor', '--host', 'deepseek-harness'], home);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /DeepSeek Harness/);
  assert.match(result.stdout, /unverified/);
  assert.match(result.stdout, /未发布/);
  assert.match(result.stdout, /deepseek-harness/);
});

test('host setup --host auto installs only detected hosts', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(home, '.qoder-cn'), { recursive: true });
  const result = run(project, ['host', 'setup', '--host', 'auto', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(project, '.qoder/skills/assay/SKILL.md')));
  assert.ok(!existsSync(path.join(project, '.claude/skills/assay/SKILL.md')));
  assert.ok(!existsSync(path.join(project, '.assay/hermes.json')));
});

test('start --host qoder-cn auto-freezes a Pack, configures MCP and installs the git hook', async (t) => {
  const { home, project } = await sandbox(t);
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'start-host-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(
    path.join(project, 'test/a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
  );
  spawnSync('git', ['init'], { cwd: project, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: project });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: project });
  const result = run(project, ['start', '--host', 'qoder-cn', '--yes', '--approved-by', 'Test'], home);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /onboard: freeze\s+status=frozen/);
  assert.match(result.stdout, /verify qoder-cn: mcp ok \(8 tools\)/);
  assert.ok(existsSync(path.join(project, 'pack.yaml')));
  assert.ok(existsSync(path.join(project, '.assay/claude-code.json')));
  assert.ok(existsSync(path.join(project, '.qoder/skills/assay/SKILL.md')));
  assert.ok(existsSync(path.join(project, '.claude/settings.json')));
  const hook = await readFile(path.join(project, '.git/hooks/pre-push'), 'utf8');
  assert.match(hook, /# assay-managed/);
  const mcp = JSON.parse(await readFile(path.join(home, '.qoder-cn/mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.assay.command, 'node');
  assert.equal(mcp.mcpServers.assay.args[0], path.resolve(cli));
  const config = JSON.parse(await readFile(path.join(project, 'assay.config.json'), 'utf8'));
  assert.ok(!path.resolve(project, config.evidence_dir).startsWith(`${path.resolve(project)}${path.sep}`));

  await mkdir(path.join(project, 'src'), { recursive: true });
  await writeFile(path.join(project, 'src/index.js'), 'export const value = 1;\n');
  const regenerated = run(
    project,
    ['start', '--host', 'qoder-cn', '--yes', '--force', '--approved-by', 'Test'],
    home,
  );
  assert.equal(regenerated.status, 0, `${regenerated.stdout}${regenerated.stderr}`);
  assert.match(regenerated.stdout, /onboard: pack\s+revision 1 -> 2/);
  const secondPack = await readFile(path.join(project, 'pack.yaml'), 'utf8');
  assert.match(secondPack, /revision: 2/);
  assert.match(secondPack, /status: frozen/);

  const changedGoal = run(
    project,
    ['start', '--host', 'qoder-cn', '--yes', '--force', '--goal', '新的完成目标', '--approved-by', 'Test'],
    home,
  );
  assert.equal(changedGoal.status, 0, `${changedGoal.stdout}${changedGoal.stderr}`);
  assert.match(changedGoal.stdout, /onboard: pack\s+revision 2 -> 3/);
  const thirdPack = await readFile(path.join(project, 'pack.yaml'), 'utf8');
  assert.match(thirdPack, /revision: 3/);
  assert.match(thirdPack, /goal_revision: 2/);
});