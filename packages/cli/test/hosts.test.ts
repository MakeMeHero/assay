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
  assert.ok(existsSync(path.join(project, '.trae/skills/assay/SKILL.md')));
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