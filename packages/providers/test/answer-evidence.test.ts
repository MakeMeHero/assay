import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectAnswerEvidence, detectAnswerClaimDomains, summarizeClaimDomains } from '../src/index.js';

async function makeWorkspace(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-evidence-'));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(dir, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function gitAvailable(): boolean {
  return spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0;
}

test('longer extension prefixes win over js/ts when extracting citations', async () => {
  const dir = await makeWorkspace({
    'package.json': '{"name":"demo"}\n',
    'src/app.jsx': 'export default 1;\nsecond;\nthird;\n',
    'src/main.tsx': 'export const main = 1;\n',
    'src/index.ts': 'export {};\n',
  });
  try {
    const result = await collectAnswerEvidence(
      dir,
      '入口在 `src/app.jsx` 与 `src/main.tsx`，配置见 package.json:1。',
    );
    const paths = result.citations.map((citation) => citation.path);
    assert.deepEqual(paths, ['src/app.jsx', 'src/main.tsx', 'package.json']);
    assert.equal(result.citations[2]?.line, 1);
    assert.deepEqual(result.missing_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('root-level files and dotfiles with explicit lines are citable', async () => {
  const dir = await makeWorkspace({
    'README.md': '# Demo\n\nbody\n',
    '.gitignore': '.assay-evidence/\n',
  });
  try {
    const result = await collectAnswerEvidence(dir, '说明见 README.md:1，忽略规则见 .gitignore:1。');
    const byPath = new Map(result.citations.map((citation) => [citation.path, citation]));
    assert.equal(byPath.get('README.md')?.line, 1);
    assert.equal(byPath.get('.gitignore')?.line, 1);
    assert.deepEqual(result.missing_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('chinese directory and file names are citable', async () => {
  const dir = await makeWorkspace({ '文档/设计.md': '# 标题\n\n正文\n' });
  try {
    const result = await collectAnswerEvidence(dir, '见 文档/设计.md:2。');
    assert.equal(result.citations.length, 1);
    assert.equal(result.citations[0]?.path, '文档/设计.md');
    assert.equal(result.citations[0]?.line, 2);
    assert.deepEqual(result.missing_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bare prose filenames that do not resolve are ignored silently', async () => {
  const dir = await makeWorkspace();
  try {
    const result = await collectAnswerEvidence(dir, '技术栈为 Node.js 与 Vue.js，无需额外运行时文件。');
    assert.deepEqual(result.citations, []);
    assert.deepEqual(result.missing_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('root-level missing file with an explicit line still fails', async () => {
  const dir = await makeWorkspace();
  try {
    const result = await collectAnswerEvidence(dir, '见 Missing.md:3。');
    assert.deepEqual(result.missing_files, ['Missing.md']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('windows drive-letter citations resolve inside the workspace', { skip: process.platform !== 'win32' }, async () => {
  const dir = await makeWorkspace({ 'README.md': '# Demo\n' });
  try {
    const absolute = path.resolve(dir, 'README.md');
    const result = await collectAnswerEvidence(dir, `见 ${absolute}:1。`);
    assert.equal(result.citations.length, 1);
    assert.equal(result.citations[0]?.path, absolute.replaceAll('\\', '/'));
    assert.deepEqual(result.missing_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('8.3-style alias workspaces and non-canonical absolute citations stay inside the real workspace', async () => {
  const dir = await makeWorkspace({ 'README.md': '# Demo\n' });
  const alias = path.join(path.dirname(dir), `RUNNER~1-${path.basename(dir)}`);
  await symlink(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const absolute = path.resolve(alias, 'README.md');
    const result = await collectAnswerEvidence(alias, `见 ${absolute}:1，也提到 Node.js。另见 Missing.md:3。`);
    assert.equal(result.citations.some((item) => item.path === absolute.replaceAll('\\', '/')), true);
    assert.deepEqual(result.missing_files, ['Missing.md']);
    assert.equal(result.snippets.length, 1);
  } finally {
    await unlink(alias);
    await rm(dir, { recursive: true, force: true });
  }
});

test('bare filenames with explicit lines resolve through a unique workspace suffix', async () => {
  const dir = await makeWorkspace({
    'packages/cli/src/hosts.ts': Array.from({ length: 20 }, (_, index) => `hosts line ${index + 1}`).join('\n') + '\n',
    'doc/guide.md': Array.from({ length: 30 }, (_, index) => `guide line ${index + 1}`).join('\n') + '\n',
  });
  try {
    const result = await collectAnswerEvidence(dir, '见 hosts.ts:5-7，另见 guide.md:2。');
    assert.deepEqual(result.missing_files, []);
    assert.deepEqual(result.out_of_range_lines, []);
    assert.equal(result.citations.find((item) => item.path === 'hosts.ts')?.line, 5);
    assert.equal(result.snippets.some((snippet) => snippet.file === 'packages/cli/src/hosts.ts'), true);
    assert.equal(result.snippets.some((snippet) => snippet.file === 'doc/guide.md'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('relative citations resolve through a unique suffix and validate lines against the matched file', async () => {
  const dir = await makeWorkspace({
    'packages/app/locale/en.json': '{\n  "ok": true\n}\n',
  });
  try {
    const result = await collectAnswerEvidence(dir, '文案在 locale/en.json:2。');
    assert.deepEqual(result.missing_files, []);
    assert.deepEqual(result.out_of_range_lines, []);
    assert.equal(result.snippets[0]?.file, 'packages/app/locale/en.json');
    const outOfRange = await collectAnswerEvidence(dir, '文案在 locale/en.json:99。');
    assert.deepEqual(outOfRange.missing_files, []);
    assert.equal(outOfRange.out_of_range_lines.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ambiguous shorthand citations are accepted when a candidate covers the line and skipped otherwise', async () => {
  const dir = await makeWorkspace({
    'a/index.ts': 'a1\na2\na3\n',
    'b/index.ts': Array.from({ length: 12 }, (_, index) => `b${index + 1}`).join('\n') + '\n',
  });
  try {
    const covered = await collectAnswerEvidence(dir, '见 index.ts:8。');
    assert.deepEqual(covered.missing_files, []);
    assert.deepEqual(covered.out_of_range_lines, []);
    assert.equal(covered.snippets[0]?.file, 'b/index.ts');
    const ambiguous = await collectAnswerEvidence(dir, '见 index.ts:99。');
    assert.deepEqual(ambiguous.missing_files, []);
    assert.deepEqual(ambiguous.out_of_range_lines, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('outside-workspace citations are recorded but do not fail references by default', async () => {
  const dir = await makeWorkspace({ 'src/app.ts': 'export const app = 1;\n' });
  const other = await makeWorkspace({ 'external.ts': 'export const external = 1;\n' });
  try {
    const external = path.resolve(other, 'external.ts').replaceAll('\\', '/');
    const answer = `外部配置见 ${external}，应用入口是 src/app.ts。`;
    const result = await collectAnswerEvidence(dir, answer);
    assert.deepEqual(result.missing_files, []);
    assert.deepEqual(result.outside_workspace_files, [external]);
    assert.equal(result.citations.some((item) => item.path === 'src/app.ts'), true);
    assert.equal(result.citations.some((item) => item.path === external), false);
    const strict = await collectAnswerEvidence(dir, answer, { strict_outside_workspace: true });
    assert.deepEqual(strict.missing_files, [`${external} (outside workspace)`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test('absolute external citations cannot be swallowed by suffix matching, while quoted errors stay diagnostic', async () => {
  const dir = await makeWorkspace({ 'notes.md': 'local notes\n' });
  const fabricated = path.resolve(dir, '..', 'definitely-missing-notes.md').replaceAll('\\', '/');
  try {
    const fake = await collectAnswerEvidence(dir, `详细笔记见 \`${fabricated}\`。`);
    assert.equal(fake.missing_files.length, 1);
    assert.match(fake.missing_files[0] ?? '', /outside workspace, does not exist/);

    const stack = await collectAnswerEvidence(dir, `报错是 \`Error at ${fabricated}:1:1\`，重新构建即可。`);
    assert.deepEqual(stack.missing_files, []);
    assert.deepEqual(stack.outside_workspace_files, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('slash-prefixed code spans are route claims only when they look like multi-segment routes', async () => {
  const dir = await makeWorkspace({ 'src/server.ts': "app.get('/api/users', handler);\n" });
  try {
    const result = await collectAnswerEvidence(
      dir,
      '使用 `/egm-review` 命令，临时目录 `/tmp/assay`，空设备 `/dev/null`，接口是 `GET /api/users`，另一个路由是 `/api/orders/{id}`。',
    );
    const tokens = result.route_claims.map((claim) => claim.token).sort();
    assert.deepEqual(tokens, ['/api/orders/{id}', '/api/users']);
    assert.deepEqual(result.missing_routes, ['/api/orders/{id}']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detectAnswerClaimDomains finds git claims, ignore paths and run ids', () => {
  const answer =
    '已提交 abc1234，`.assay-evidence/` 已加入忽略，验证记录为 run_0123456789abcdef0123456789abcdef。';
  const domains = detectAnswerClaimDomains(answer);
  assert.equal(domains.git_operation, true);
  assert.deepEqual(domains.commit_hashes, ['abc1234']);
  assert.deepEqual(domains.ignore_paths, ['.assay-evidence/']);
  assert.deepEqual(domains.run_ids, ['run_0123456789abcdef0123456789abcdef']);
  const summary = summarizeClaimDomains(domains).join('；');
  assert.match(summary, /git 提交哈希 abc1234/);
  assert.match(summary, /路径忽略或跟踪状态 \.assay-evidence/);
  assert.match(summary, /Assay run 记录 run_0123456789abcdef0123456789abcdef/);
});

test('detectAnswerClaimDomains ignores unrelated hex tokens and plain answers', () => {
  const domains = detectAnswerClaimDomains('函数返回 deadbeef 常量，见 src/index.ts。');
  assert.equal(domains.git_operation, false);
  assert.deepEqual(domains.commit_hashes, []);
  assert.deepEqual(summarizeClaimDomains(domains), []);
});

test('detectAnswerClaimDomains excludes file citations from ignore-path claims', () => {
  const domains = detectAnswerClaimDomains('接口是 GET /api/users，见 `src/users.ts:1`。');
  assert.equal(domains.git_operation, false);
  assert.deepEqual(domains.ignore_paths, []);
});

test('collectAnswerEvidence observes git state for commit and ignore claims', async (t) => {
  if (!gitAvailable()) {
    t.skip('git is not available');
    return;
  }
  const dir = await makeWorkspace();
  try {
    git(dir, ['init']);
    git(dir, ['config', 'user.name', 'assay-test']);
    git(dir, ['config', 'user.email', 'assay@example.com']);
    await writeFile(path.join(dir, '.gitignore'), '.assay-evidence/\n', 'utf8');
    await writeFile(path.join(dir, 'README.md'), '# demo\n', 'utf8');
    git(dir, ['add', '.gitignore', 'README.md']);
    git(dir, ['commit', '-m', 'init']);
    const hash = git(dir, ['rev-parse', '--short', 'HEAD']);
    const result = await collectAnswerEvidence(dir, `已提交 ${hash}，\`.assay-evidence/\` 已被忽略。`);
    const snippet = result.snippets.find((item) => item.file === 'git:observed');
    assert.ok(snippet, 'git observation snippet should be present');
    assert.match(snippet.text, /\$ git log -1 --format=%h %s/);
    assert.match(snippet.text, new RegExp(`\\$ git cat-file -t ${hash}`));
    assert.match(snippet.text, /\$ git status --porcelain/);
    assert.match(snippet.text, /\(clean\)/);
    assert.match(snippet.text, /\$ git status -sb/);
    assert.match(snippet.text, /: ## /);
    assert.match(snippet.text, /\$ git rev-list --count @\{u\}\.\.HEAD/);
    assert.match(snippet.text, /\(no upstream configured\)/);
    assert.match(snippet.text, /\$ git check-ignore -v -- \.assay-evidence/);
    assert.match(snippet.text, /\.gitignore:1:\.assay-evidence\//);
    assert.match(snippet.text, /\$ git ls-files -- \.assay-evidence/);
    assert.match(snippet.text, /\(no tracked files\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collectAnswerEvidence reports non-repository workspaces without failing', async (t) => {
  if (!gitAvailable()) {
    t.skip('git is not available');
    return;
  }
  const dir = await makeWorkspace();
  try {
    const result = await collectAnswerEvidence(dir, '已提交 abc1234。');
    const snippet = result.snippets.find((item) => item.file === 'git:observed');
    assert.ok(snippet, 'git observation snippet should be present');
    assert.match(snippet.text, /工作区不在 git 仓库内/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('route claims ignore pure comments, enforce HTTP method and match segment boundaries', async (t) => {
  const dir = await makeWorkspace({
    'src/server.ts': [
      '// removed: /api/commented',
      'app.post(\'/api/admin/users\', createUser);',
      'app.get(\'/api/users-old\', listOld);',
      'app.delete(\'/api/admin/roles/:id\', removeRole);',
      '',
    ].join('\n'),
  });
  try {
    const bad = await collectAnswerEvidence(
      dir,
      '已实现 `DELETE /api/commented`，还有 `DELETE /api/admin/users` 以及 `DELETE /api/users`。',
    );
    assert.deepEqual(bad.missing_routes.sort(), ['/api/admin/users', '/api/commented', '/api/users']);

    const ok = await collectAnswerEvidence(dir, '角色删除接口是 `DELETE /api/admin/roles/:id`。');
    assert.deepEqual(ok.missing_routes, []);

    // Boundary: /api/users should match parameterized or exact route, but not /api/users-old above
    const boundaryDir = await makeWorkspace({ 'src/server.ts': "app.get('/api/users-old', h);\n" });
    try {
      const partial = await collectAnswerEvidence(boundaryDir, '接口 `GET /api/users` 已存在。');
      assert.deepEqual(partial.missing_routes, ['/api/users']);
    } finally {
      await rm(boundaryDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a sentence that proposes a file or route does not claim it exists', async () => {
  const dir = await makeWorkspace({ 'src/server.ts': "app.get('/api/users/:id', h);\n" });
  try {
    const proposed = await collectAnswerEvidence(
      dir,
      '建议新增 `src/auth/middleware.ts`，在其中实现鉴权中间件。建议新增接口 `POST /api/roles` 用于角色管理。',
    );
    assert.deepEqual(proposed.missing_files, []);
    assert.deepEqual(proposed.missing_routes, []);
    assert.deepEqual(proposed.proposed_paths.sort(), ['/api/roles', 'src/auth/middleware.ts']);
    assert.deepEqual(proposed.route_claims, []);

    const stated = await collectAnswerEvidence(dir, '鉴权逻辑在 `src/auth/middleware.ts` 里，角色接口是 `POST /api/roles`。');
    assert.deepEqual(stated.missing_files, ['src/auth/middleware.ts']);
    assert.deepEqual(stated.missing_routes, ['/api/roles']);

    // Assertive wording wins over proposal wording in the same sentence.
    const mixed = await collectAnswerEvidence(dir, '鉴权逻辑在 `src/auth/middleware.ts` 里，建议新增日志。');
    assert.deepEqual(mixed.missing_files, ['src/auth/middleware.ts']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('route claims match whole paths, ignore UI paths and resolve mounted and file-based routers', async () => {
  const dir = await makeWorkspace({
    'server.js': "app.get('/api/users/:id', handler);\napp.use('/api', ordersRouter);\n",
    'routes/orders.js': "router.get('/orders', list);\nrouter.post('/orders', create);\n",
    'app/api/orders/[id]/route.ts': 'export async function GET() {}\n',
    'pages/api/health.ts': 'export default function handler() {}\n',
  });
  try {
    // A deeper path under an existing route is a hallucination, not the same route.
    const deep = await collectAnswerEvidence(dir, '权限审计接口是 `GET /api/users/:id/permissions/audit-log`。');
    assert.deepEqual(deep.missing_routes, ['/api/users/:id/permissions/audit-log']);

    // UI pages are not API routes the backend sources could confirm.
    const ui = await collectAnswerEvidence(dir, '登录后会跳转到 `/admin/users` 页面。');
    assert.deepEqual(ui.route_claims, []);
    assert.deepEqual(ui.missing_routes, []);

    // Mounted router: app.use('/api') + router.get('/orders').
    const mounted = await collectAnswerEvidence(dir, '订单列表是 `GET /api/orders`，健康检查是 `/api/health`。');
    assert.deepEqual(mounted.missing_routes, []);
    assert.deepEqual(mounted.unverified_routes, []);
    assert.ok(mounted.snippets.some((snippet) => snippet.file === 'routes/orders.js'));
    assert.ok(mounted.snippets.some((snippet) => snippet.file === 'server.js'));

    // File routers: app/api/orders/[id]/route.ts exports GET only; pages/api maps under /api.
    const files = await collectAnswerEvidence(dir, '订单详情 `GET /api/orders/:id`，健康检查 `GET /api/health`。');
    assert.deepEqual(files.missing_routes, []);
    const wrongMethod = await collectAnswerEvidence(dir, '订单详情 `POST /api/orders/:id`。');
    assert.deepEqual(wrongMethod.missing_routes, ['/api/orders/:id']);

    // Under a mount the scanner cannot follow, an unknown route is unresolved rather than contradicted.
    const unresolved = await collectAnswerEvidence(dir, '未知接口 `GET /api/nope/deep`。');
    assert.deepEqual(unresolved.missing_routes, []);
    assert.deepEqual(unresolved.unverified_routes, ['/api/nope/deep']);
    // A method that the mounted router does define is grounded even when the mount is ambiguous.
    const trailingSlash = await collectAnswerEvidence(dir, '订单列表是 `GET /api/orders/`。');
    assert.deepEqual(trailingSlash.missing_routes, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('line claims count real lines, ports are not lines, and prose around paths is tolerated', async () => {
  const dir = await makeWorkspace({
    'packages/gate/src/decide.ts': `${Array.from({ length: 300 }, (_, index) => `// line ${index + 1}`).join('\n')}\n`,
    'src/dev.ts': 'export const port = 8080;\n',
    'package-lock.json': `${Array.from({ length: 5000 }, (_, index) => `  "k${index}": ${index},`).join('\n')}\n`,
  });
  try {
    const offByOne = await collectAnswerEvidence(dir, '见 `packages/gate/src/decide.ts:301`。');
    assert.deepEqual(offByOne.out_of_range_lines, ['packages/gate/src/decide.ts:301 (file has 300 lines)']);
    const lastLine = await collectAnswerEvidence(dir, '见 `packages/gate/src/decide.ts:300`。');
    assert.deepEqual(lastLine.out_of_range_lines, []);
    const big = await collectAnswerEvidence(dir, '依赖锁定见 `package-lock.json:5000`。');
    assert.deepEqual(big.out_of_range_lines, []);

    // ":8080" is a port when the file is far too short to hold that line.
    const port = await collectAnswerEvidence(dir, '开发服务器在 `src/dev.ts:8080`。');
    assert.deepEqual(port.out_of_range_lines, []);
    assert.equal(port.citations.find((item) => item.path === 'src/dev.ts')?.line, undefined);

    // CJK prose glued to a path without a space.
    const glued = await collectAnswerEvidence(dir, '判定在packages/gate/src/decide.ts中，见第 3 行。');
    assert.deepEqual(glued.missing_files, []);
    assert.ok(glued.citations.some((item) => item.path === 'packages/gate/src/decide.ts'));

    // Scheme-less URLs and home locations are not workspace files; more extensions are citable.
    const skipped = await collectAnswerEvidence(
      dir,
      '参考 github.com/org/repo/src/foo.ts，密钥放 `~/.assay/judge.secret.json`，架构定义在 `docs/architecture.xml` 里。',
    );
    assert.deepEqual(skipped.missing_files, ['docs/architecture.xml']);
    assert.deepEqual(skipped.outside_workspace_files, ['~/.assay/judge.secret.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
