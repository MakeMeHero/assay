import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

function runWithInput(cwd: string, args: string[], home: string, input: string) {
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
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env, input, timeout: 60000 });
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
  assert.match(result.stdout, /adapter config:.*qoder-cn\.json/);
  assert.match(result.stdout, /hook config:.*\.qoder[\\/]settings\.json/);
  assert.match(result.stdout, /trae-cn[\s\S]*can_block_stop: 否/);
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

test('host setup continues with remaining hosts after one host fails MCP verification', async (t) => {
  const { home, project } = await sandbox(t);
  const fakeCli = path.join(project, 'fake-cli.js');
  await writeFile(fakeCli, 'process.exit(0);\n', 'utf8');
  const result = run(project, ['host', 'setup', '--host', 'qoder-cn,trae-cn', '--write', '--cli-path', fakeCli], home);
  assert.equal(result.status, 3);
  assert.ok(existsSync(path.join(home, '.qoder-cn/mcp.json')));
  assert.ok(existsSync(path.join(home, 'AppData/Roaming/Trae CN/User/mcp.json')), 'second host was skipped after the first failed');
  assert.match(result.stderr, /qoder-cn MCP failed/);
  assert.match(result.stderr, /trae-cn MCP failed/);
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
  assert.match(skill, /何时验证（分级触发）/);
  assert.match(skill, /不需要验证/);
  assert.match(skill, /--check --json/);
  assert.match(skill, /立即跳过验证/);
  assert.match(skill, /普通问答、天气\/检索、非 Assay 工作区不要使用本技能/);
  assert.doesNotMatch(skill, /每轮必做/);
});

test('assay skill copies stay in sync with the source template', async () => {
  const source = await readFile(path.join(repo, 'skills/assay/SKILL.md'), 'utf8');
  for (const relative of [
    '.agents/skills/assay/SKILL.md',
    '.qoder/skills/assay/SKILL.md',
    'packages/cli/skills/assay/SKILL.md',
  ]) {
    assert.equal(await readFile(path.join(repo, relative), 'utf8'), source, `${relative} is out of sync`);
  }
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

test('doctor reports Qoder CN as unverified L2', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['doctor', '--host', 'qoder-cn'], home);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /status:\s+unverified/);
  assert.match(result.stdout, /L2（unverified）/);
  assert.match(result.stdout, /待核实/);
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

test('host setup --host all --write installs every supported host', async (t) => {
  const { home, project } = await sandbox(t);
  const result = run(project, ['host', 'setup', '--host', 'all', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  for (const relative of [
    '.claude/skills/assay/SKILL.md',
    '.qoder/skills/assay/SKILL.md',
    '.trae/skills/assay/SKILL.md',
    '.dsh/skills/assay/SKILL.md',
    '.cursor/skills/assay/SKILL.md',
    '.workbuddy/skills/assay/SKILL.md',
    '.agents/skills/assay/SKILL.md',
    '.mcp.json',
    '.assay/hermes.json',
    '.assay/deepseek-harness.json',
    '.assay/deepseek-harness.patch.yml',
    '.assay/qoder-cn.json',
    '.assay/cursor.json',
    '.assay/codex.json',
    '.assay/workbuddy.json',
    '.qoder/settings.json',
    '.cursor/hooks.json',
    '.cursor/mcp.json',
  ]) {
    assert.ok(existsSync(path.join(project, relative)), `missing ${relative}`);
  }
  for (const relative of ['~/.codex/hooks.json', '~/.codex/config.toml', '~/.workbuddy/settings.json', '~/.workbuddy/mcp.json']) {
    const file = path.join(home, relative.slice(2));
    assert.ok(existsSync(file), `missing ${relative}`);
  }
  const claudeMcp = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers.assay.command, 'node');
  assert.equal(claudeMcp.mcpServers.assay.args[0], path.resolve(cli));
  const qoderMcp = JSON.parse(await readFile(path.join(home, '.qoder-cn/mcp.json'), 'utf8'));
  assert.equal(qoderMcp.mcpServers.assay.command, 'node');
  assert.equal(qoderMcp.mcpServers.assay.args[0], path.resolve(cli));
  const cursorMcp = JSON.parse(await readFile(path.join(project, '.cursor/mcp.json'), 'utf8'));
  assert.equal(cursorMcp.mcpServers.assay.args[0], path.resolve(cli));
  const workbuddyMcp = JSON.parse(await readFile(path.join(home, '.workbuddy/mcp.json'), 'utf8'));
  assert.equal(workbuddyMcp.mcpServers.assay.args[0], path.resolve(cli));
  const codexConfig = await readFile(path.join(home, '.codex/config.toml'), 'utf8');
  assert.match(codexConfig, /\[mcp_servers\.assay\]/);
  assert.ok(codexConfig.includes(JSON.stringify(path.resolve(project))));
  const qoderSettings = JSON.parse(await readFile(path.join(project, '.qoder/settings.json'), 'utf8'));
  assert.ok(qoderSettings.hooks.Stop[0].hooks[0].command.includes('hook qoder-cn'));
  const cursorHooks = JSON.parse(await readFile(path.join(project, '.cursor/hooks.json'), 'utf8'));
  assert.ok(cursorHooks.hooks.stop[0].command.includes('hook cursor stop'));
  const codexHooks = JSON.parse(await readFile(path.join(home, '.codex/hooks.json'), 'utf8'));
  assert.ok(codexHooks.hooks.Stop[0].hooks[0].command.includes('hook codex Stop'));
  const workbuddySettings = JSON.parse(await readFile(path.join(home, '.workbuddy/settings.json'), 'utf8'));
  assert.ok(workbuddySettings.hooks.Stop[0].hooks[0].command.includes('hook workbuddy'));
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
  assert.match(result.stdout, /verify:\s+cursor mcp ok \(8 tools\)/);
  assert.match(result.stdout, /verify:\s+codex mcp ok \(8 tools\)/);
  assert.match(result.stdout, /verify:\s+workbuddy mcp ok \(8 tools\)/);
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
  for (const relative of [
    'index.js',
    'client.js',
    'icon.svg',
    'package.json',
    'cordis.patch.yml',
    'locale/zh.json',
    'locale/en.json',
  ]) {
    assert.ok(existsSync(path.join(home, '.dsh/plugins/assay', relative)), `missing plugin ${relative}`);
  }
  const pluginLocaleZh = JSON.parse(await readFile(path.join(home, '.dsh/plugins/assay/locale/zh.json'), 'utf8'));
  assert.equal(pluginLocaleZh.meta.title, '符验工作台');
  assert.equal(typeof pluginLocaleZh.meta.description, 'string');
  assert.ok(pluginLocaleZh.meta.description.length > 0);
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
  assert.doesNotMatch(pluginJs, /from ['"]@assay\/adapter-runtime['"]/);
  const pluginClient = await readFile(path.join(home, '.dsh/plugins/assay/client.js'), 'utf8');
  assert.match(pluginClient, /__ModuleLoader__\.load/);
  assert.match(pluginClient, /id:\s*"dsh-assay-plugin"/);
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
  // An installed unverified host is informational (exit 0); a missing host stays a tool error (3).
  assert.ok(result.status === 0 || result.status === 3, `unexpected status ${String(result.status)}: ${result.stderr}`);
  assert.match(result.stdout, /DeepSeek Harness/);
  assert.match(result.stdout, /unverified/);
  assert.match(result.stdout, /未发布/);
  assert.match(result.stdout, /deepseek-harness/);
});

test('host setup --host deepseek-harness keeps skills project-scoped and migrates the legacy global skill', async (t) => {
  const { home, project } = await sandbox(t);
  const localCli = path.join(repo, 'packages/cli/dist/index.js');
  const legacyDir = path.join(home, '.dsh/skills/assay');
  await mkdir(legacyDir, { recursive: true });
  const legacyContent = '---\nname: assay\ndescription: 每次回答用户请求前使用\n---\n\n调用 assay_answer_verify。\n';
  await writeFile(path.join(legacyDir, 'SKILL.md'), legacyContent);

  const result = run(project, ['host', 'setup', '--host', 'deepseek-harness', '--write', '--cli-path', localCli], home);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /project-scoped; --global does not write DSH global skills/);
  assert.match(result.stdout, /removed legacy global .*SKILL\.md \(backup /);
  assert.ok(!existsSync(path.join(home, '.dsh/skills/assay/SKILL.md')));
  const backups = await readdir(legacyDir).catch(() => [] as string[]);
  const backup = backups.find((name) => name.startsWith('SKILL.md.assay-bak-'));
  assert.ok(backup, `missing backup in ${legacyDir}`);
  assert.equal(await readFile(path.join(legacyDir, backup as string), 'utf8'), legacyContent);
  assert.ok(existsSync(path.join(project, '.dsh/skills/assay/SKILL.md')));

  const global = run(
    project,
    ['host', 'setup', '--host', 'deepseek-harness', '--write', '--global', '--cli-path', localCli],
    home,
  );
  assert.equal(global.status, 0, global.stderr);
  assert.match(global.stdout, /project-scoped; --global does not write DSH global skills/);
  assert.ok(!existsSync(path.join(home, '.dsh/skills/assay/SKILL.md')));
  assert.ok(existsSync(path.join(project, '.dsh/skills/assay/SKILL.md')));
});

test('doctor --host deepseek-harness warns about a legacy global assay skill', async (t) => {
  const { home, project } = await sandbox(t);
  await writeFile(
    path.join(project, 'assay.config.json'),
    `${JSON.stringify({ spec_version: '0.1.0', database: '.assay/assay.db', evidence_dir: '.assay/evidence', workspace_roots: ['.'] }, null, 2)}\n`,
  );
  await mkdir(path.join(home, '.dsh/skills/assay'), { recursive: true });
  await writeFile(path.join(home, '.dsh/skills/assay/SKILL.md'), '---\nname: assay\n---\nassay_answer_verify\n');
  const result = run(project, ['doctor', '--host', 'deepseek-harness'], home);
  assert.ok(result.status === 0 || result.status === 3, `unexpected status ${String(result.status)}: ${result.stderr}`);
  assert.match(result.stdout, /FAIL deepseek_harness_global_skill: global skill .* is injected into every DSH session/);
  assert.match(result.stdout, /host setup --host deepseek-harness --write/);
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
  assert.ok(existsSync(path.join(project, '.assay/qoder-cn.json')));
  assert.ok(existsSync(path.join(project, '.qoder/skills/assay/SKILL.md')));
  // Selecting a host must not write Claude Code adapter/hook files implicitly.
  assert.ok(!existsSync(path.join(project, '.assay/claude-code.json')));
  assert.ok(!existsSync(path.join(project, '.claude/settings.json')));
  const status = run(project, ['status'], home);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /hooks:\s+ok \(audit\) qoder-cn/);
  assert.match(status.stdout, /blocking:\s+no/);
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

test('host setup --host claude-code --write installs the adapter and Stop hook once a Pack exists', async (t) => {
  const { home, project } = await sandbox(t);
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'claude-host-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(
    path.join(project, 'test/a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
  );
  const onboard = run(
    project,
    ['onboard', '--host', 'qoder-cn', '--goal', '测试通过', '--skip-run', '--approved-by', 'Test'],
    home,
  );
  assert.equal(onboard.status, 0, `${onboard.stdout}${onboard.stderr}`);
  assert.ok(!existsSync(path.join(project, '.assay/claude-code.json')));

  const setup = run(project, ['host', 'setup', '--host', 'claude-code', '--write'], home);
  assert.equal(setup.status, 0, `${setup.stdout}${setup.stderr}`);
  assert.ok(existsSync(path.join(project, '.assay/claude-code.json')));
  const settings = JSON.parse(await readFile(path.join(project, '.claude/settings.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  assert.ok(
    settings.hooks.Stop?.some((entry) => entry.hooks.some((hook) => hook.command.includes('hook claude'))),
    'missing Stop hook for claude-code',
  );
  const status = run(project, ['status'], home);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /hooks:\s+ok \(audit\)/);
  assert.match(status.stdout, /hosts:\s+.*claude-code hooks ok/);
});

test('host setup --host codex --write merges config.toml and hooks.json while preserving existing entries', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(
    path.join(home, '.codex/config.toml'),
    ['model = "gpt-5"', '', '[mcp_servers.other]', 'command = "other"', ''].join('\n'),
  );
  const existingHooks = {
    hooks: {
      PostToolUse: [
        {
          hooks: [{ type: 'command', command: 'node impeccable.js', commandWindows: 'node impeccable.js', timeout: 5 }],
        },
      ],
    },
  };
  await writeFile(path.join(home, '.codex/hooks.json'), `${JSON.stringify(existingHooks, null, 2)}\n`);

  const first = run(project, ['host', 'setup', '--host', 'codex', '--write'], home);
  assert.equal(first.status, 0, first.stderr);
  const toml = await readFile(path.join(home, '.codex/config.toml'), 'utf8');
  assert.match(toml, /model = "gpt-5"/);
  assert.match(toml, /\[mcp_servers\.other\]/);
  assert.match(toml, /\[mcp_servers\.assay\]/);
  const hooks = JSON.parse(await readFile(path.join(home, '.codex/hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.PostToolUse[0].hooks[0].command, 'node impeccable.js');
  assert.equal(hooks.hooks.PostToolUse[0].hooks[0].commandWindows, 'node impeccable.js');
  assert.ok(hooks.hooks.Stop[0].hooks[0].command.includes('hook codex Stop'));

  const second = run(project, ['host', 'setup', '--host', 'codex', '--write'], home);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(path.join(home, '.codex/config.toml'), 'utf8'), toml);
  assert.match(second.stdout, /codex: hooks .* \(unchanged\)/);

  await writeFile(
    path.join(home, '.codex/config.toml'),
    toml.replace(/\[mcp_servers\.assay\][\s\S]*$/, '[mcp_servers.assay]\ncommand = "stale"\n'),
  );
  const conflict = run(project, ['host', 'setup', '--host', 'codex', '--write'], home);
  assert.equal(conflict.status, 3);
  assert.match(conflict.stderr, /mcp_servers\.assay already exists with different content/);
  const forced = run(project, ['host', 'setup', '--host', 'codex', '--write', '--force'], home);
  assert.equal(forced.status, 0, forced.stderr);
  const replaced = await readFile(path.join(home, '.codex/config.toml'), 'utf8');
  assert.ok(replaced.includes(JSON.stringify(path.resolve(project))));
  assert.match(replaced, /\[mcp_servers\.other\]/);
});

test('host setup --host cursor --write merges existing hooks.json', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(project, '.cursor'), { recursive: true });
  await writeFile(
    path.join(project, '.cursor/hooks.json'),
    `${JSON.stringify({ version: 1, hooks: { postToolUse: [{ command: 'node impeccable.js', timeout: 5 }] } }, null, 2)}\n`,
  );
  const result = run(project, ['host', 'setup', '--host', 'cursor', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  const hooks = JSON.parse(await readFile(path.join(project, '.cursor/hooks.json'), 'utf8'));
  assert.equal(hooks.version, 1);
  assert.equal(hooks.hooks.postToolUse[0].command, 'node impeccable.js');
  assert.ok(hooks.hooks.stop[0].command.includes('hook cursor stop'));
  assert.equal(hooks.hooks.stop[0].loop_limit, 5);
  assert.ok(existsSync(path.join(project, '.cursor/mcp.json')));

  const globalResult = run(project, ['host', 'setup', '--host', 'cursor', '--write', '--global'], home);
  assert.equal(globalResult.status, 0, globalResult.stderr);
  assert.ok(existsSync(path.join(home, '.cursor/hooks.json')));
  assert.ok(existsSync(path.join(home, '.cursor/skills/assay/SKILL.md')));
});

test('host setup --host workbuddy --write preserves unrelated WorkBuddy settings', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(home, '.workbuddy'), { recursive: true });
  const existing = {
    claw: { enabled: true },
    sandbox: { mode: 'workspace-write' },
    enabledPlugins: ['office'],
  };
  await writeFile(path.join(home, '.workbuddy/settings.json'), `${JSON.stringify(existing, null, 2)}\n`);
  const result = run(project, ['host', 'setup', '--host', 'workbuddy', '--write'], home);
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(await readFile(path.join(home, '.workbuddy/settings.json'), 'utf8'));
  assert.deepEqual(settings.claw, existing.claw);
  assert.deepEqual(settings.sandbox, existing.sandbox);
  assert.deepEqual(settings.enabledPlugins, existing.enabledPlugins);
  assert.ok(settings.hooks.Stop[0].hooks[0].command.includes('hook workbuddy'));
  assert.ok(existsSync(path.join(home, '.workbuddy/mcp.json')));
  assert.match(result.stdout, /workbuddy: approve the assay MCP server/);
});

test('host setup --host qoder-cn writes project hooks or global settings', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(project, '.qoder'), { recursive: true });
  await writeFile(
    path.join(project, '.qoder/settings.json'),
    `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'orca stop' }] }] } }, null, 2)}\n`,
  );
  const local = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write'], home);
  assert.equal(local.status, 0, local.stderr);
  const localSettings = JSON.parse(await readFile(path.join(project, '.qoder/settings.json'), 'utf8'));
  assert.ok(localSettings.hooks.Stop.some((group: { hooks: Array<{ command: string }> }) =>
    group.hooks.some((hook) => hook.command === 'orca stop'),
  ));
  assert.ok(localSettings.hooks.Stop.some((group: { hooks: Array<{ command: string }> }) =>
    group.hooks.some((hook) => hook.command.includes('hook qoder-cn')),
  ));

  const global = run(project, ['host', 'setup', '--host', 'qoder-cn', '--write', '--global'], home);
  assert.equal(global.status, 0, global.stderr);
  const globalSettings = JSON.parse(await readFile(path.join(home, '.qoder-cn/settings.json'), 'utf8'));
  assert.ok(globalSettings.hooks.Stop[0].hooks[0].command.includes('hook qoder-cn'));
});

test('doctor --host codex reports CLI and Desktop surfaces as unverified', async (t) => {
  const { home, project } = await sandbox(t);
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(path.join(home, '.codex/.codex-global-state.json'), '{"electron":{}}\n');
  const result = run(project, ['doctor', '--host', 'codex'], home);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /status:\s+unverified/);
  assert.match(result.stdout, /surface cli\s+not installed/);
  assert.match(result.stdout, /surface desktop\s+installed \(version unknown\)/);
  assert.match(result.stdout, /待核实/);
  assert.match(result.stdout, /未发布/);
});

test('assay hook cursor stop dispatches to the shared hook handler', async (t) => {
  const { home, project } = await sandbox(t);
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'cursor-hook-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(
    path.join(project, 'test/a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => assert.equal(1, 2));\n",
  );
  spawnSync('git', ['init'], { cwd: project, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: project });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: project });
  const start = run(project, ['start', '--host', 'cursor', '--yes', '--approved-by', 'Test'], home);
  assert.equal(start.status, 0, `${start.stdout}${start.stderr}`);
  assert.ok(existsSync(path.join(project, '.assay/cursor.json')));
  assert.ok(existsSync(path.join(project, '.cursor/hooks.json')));

  const hook = runWithInput(
    project,
    ['hook', 'cursor', 'stop'],
    home,
    JSON.stringify({ conversation_id: 'cursor-session-1', status: 'completed', loop_count: 0, cwd: project }),
  );
  assert.equal(hook.status, 0, hook.stderr);
  const output = JSON.parse(hook.stdout.trim());
  assert.equal(typeof output.systemMessage, 'string');
  assert.match(output.systemMessage, /Assay:/);
  assert.match(output.systemMessage, /未通过强制验证|未验证/);
});

test('assay hook codex, workbuddy and qoder-cn dispatch Stop events', async (t) => {
  const cases: Array<{ host: string; args: string[]; event: Record<string, unknown> }> = [
    { host: 'codex', args: ['hook', 'codex', 'Stop'], event: { session_id: 'codex-s1' } },
    { host: 'workbuddy', args: ['hook', 'workbuddy'], event: { hook_event_name: 'Stop', session_id: 'wb-s1' } },
    { host: 'qoder-cn', args: ['hook', 'qoder-cn'], event: { hook_event_name: 'Stop', session_id: 'qd-s1' } },
  ];
  for (const item of cases) {
    const { home, project } = await sandbox(t);
    await writeFile(
      path.join(project, 'package.json'),
      `${JSON.stringify({ name: `hook-demo-${item.host}`, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    );
    await mkdir(path.join(project, 'test'), { recursive: true });
    await writeFile(
      path.join(project, 'test/a.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => assert.equal(1, 2));\n",
    );
    spawnSync('git', ['init'], { cwd: project, encoding: 'utf8' });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: project });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: project });
    const start = run(project, ['start', '--host', item.host, '--yes', '--approved-by', 'Test'], home);
    assert.equal(start.status, 0, `${start.stdout}${start.stderr}`);
    const hook = runWithInput(project, item.args, home, JSON.stringify({ ...item.event, cwd: project }));
    assert.equal(hook.status, 0, hook.stderr);
    const output = JSON.parse(hook.stdout.trim());
    assert.equal(typeof output.systemMessage, 'string', `${item.host} hook returned no systemMessage`);
    assert.match(output.systemMessage, /未通过强制验证|未验证/, `${item.host} hook did not run the gate`);
  }
});
test('re-running start on an existing Qoder CN project keeps the configured host', async (t) => {
  const { home, project } = await sandbox(t);
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'host-inherit-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(
    path.join(project, 'test/a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
  );
  const first = run(project, ['start', '--host', 'qoder-cn', '--yes', '--approved-by', 'Test'], home);
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  assert.match(first.stdout, /Restart Qoder CN/);
  assert.match(first.stdout, /assay doctor --host qoder-cn/);

  const second = run(project, ['start', '--yes'], home);
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
  assert.ok(!existsSync(path.join(project, '.claude', 'settings.json')), 're-run must not add Claude Code hooks');
  assert.ok(!existsSync(path.join(project, '.assay', 'claude-code.json')), 're-run must not add a Claude Code adapter');
  assert.ok(!existsSync(path.join(project, '.mcp.json')), 're-run must not add Claude Code MCP config');
  assert.ok(existsSync(path.join(project, '.qoder', 'settings.json')));
  assert.match(second.stdout, /hosts:\s+qoder-cn/);
  assert.match(second.stdout, /Restart Qoder CN/);
});
