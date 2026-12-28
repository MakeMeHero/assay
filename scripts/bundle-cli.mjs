import { build } from 'esbuild';
import { copyFile, cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDshClient } from './build-dsh-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(root, 'packages', 'cli');

async function workspaceAliases() {
  const aliases = {};
  for (const group of ['packages', 'packages/adapters']) {
    const groupDir = path.join(root, group);
    for (const entry of await readdir(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packageDir = path.join(groupDir, entry.name);
      const manifestPath = path.join(packageDir, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const sourceEntry = path.join(packageDir, 'src', 'index.ts');
      if (typeof manifest.name === 'string' && manifest.name.startsWith('@assay/') && existsSync(sourceEntry)) {
        aliases[manifest.name] = sourceEntry;
      }
    }
  }
  return aliases;
}

await build({
  entryPoints: [path.join(cliDir, 'src', 'index.ts')],
  outfile: path.join(cliDir, 'dist', 'assay.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  alias: await workspaceAliases(),
  external: ['better-sqlite3', 'pg'],
  banner: {
    js: "import { createRequire as __assayCreateRequire } from 'node:module'; const require = __assayCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});

// Runtime assets are resolved relative to the bundled file, so mirror them into
// the CLI package layout expected by import.meta.url lookups in a shipped install.
await mkdir(path.join(cliDir, 'manual'), { recursive: true });
await copyFile(path.join(root, '符验使用手册.html'), path.join(cliDir, 'manual', '符验使用手册.html'));
await copyFile(path.join(root, 'LICENSE'), path.join(cliDir, 'LICENSE'));

const schemaSource = path.join(root, 'packages', 'schemas', 'schemas');
const schemaTarget = path.join(cliDir, 'schemas');
await mkdir(schemaTarget, { recursive: true });
for (const name of await readdir(schemaSource)) {
  if (name.endsWith('.schema.json')) {
    await copyFile(path.join(schemaSource, name), path.join(schemaTarget, name));
  }
}

await mkdir(path.join(cliDir, 'src'), { recursive: true });
await copyFile(
  path.join(root, 'packages', 'providers', 'src', 'win-job-helper.cs'),
  path.join(cliDir, 'src', 'win-job-helper.cs'),
);

const skillSource = path.join(root, 'skills', 'assay', 'SKILL.md');
const skillTarget = path.join(cliDir, 'skills', 'assay');
await mkdir(skillTarget, { recursive: true });
await copyFile(skillSource, path.join(skillTarget, 'SKILL.md'));

const hermesTarget = path.join(cliDir, 'hermes');
await mkdir(hermesTarget, { recursive: true });
for (const name of ['plugin.yaml', '__init__.py']) {
  await copyFile(path.join(root, 'packages', 'adapters', 'hermes', name), path.join(hermesTarget, name));
}

// DeepSeek Harness Cordis plugin: bundle the adapter source into one standalone ESM
// module and mirror its bundle manifest next to the shipped CLI.
const dshAdapterDir = path.join(root, 'packages', 'adapters', 'deepseek-harness');
const dshTarget = path.join(cliDir, 'deepseek-harness');
await mkdir(dshTarget, { recursive: true });
await build({
  entryPoints: [path.join(dshAdapterDir, 'src', 'index.ts')],
  outfile: path.join(dshTarget, 'index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  alias: await workspaceAliases(),
  logLevel: 'info',
});
// The shipped plugin manifest pins the exact CLI version it is bundled next to.
const dshManifest = JSON.parse(await readFile(path.join(dshAdapterDir, 'dsh-plugin-package.json'), 'utf8'));
const cliManifest = JSON.parse(await readFile(path.join(cliDir, 'package.json'), 'utf8'));
if (process.env.ASSAY_PLUGIN_VERSION) dshManifest.version = process.env.ASSAY_PLUGIN_VERSION;
dshManifest.dependencies = {
  ...(dshManifest.dependencies ?? {}),
  '@makemehero008/assay': cliManifest.version,
};
await writeFile(path.join(dshTarget, 'package.json'), `${JSON.stringify(dshManifest, null, 2)}\n`, 'utf8');
await copyFile(path.join(dshAdapterDir, 'cordis.patch.yml'), path.join(dshTarget, 'cordis.patch.yml'));
await copyFile(path.join(dshAdapterDir, 'icon.svg'), path.join(dshTarget, 'icon.svg'));
await cp(path.join(dshAdapterDir, 'locale'), path.join(dshTarget, 'locale'), { recursive: true });
await buildDshClient();