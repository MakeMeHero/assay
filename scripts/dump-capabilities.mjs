import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultProviders } from '../packages/providers/dist/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const providers = createDefaultProviders();
const output = {
  spec_version: '0.1.0',
  generated_by: 'scripts/dump-capabilities.mjs',
  providers: {},
};
for (const [name, provider] of providers) {
  output.providers[name] = {
    version: provider.version,
    capabilities: provider.capabilities(),
  };
}
const file = path.join(repo, 'fixtures/p0/provider-capabilities.json');
await writeFile(file, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
process.stdout.write(`Wrote ${file}\n`);
