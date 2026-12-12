import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function collect(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collect(absolute));
    else if (entry.isFile() && entry.name.endsWith('.test.ts')) files.push(absolute);
  }
  return files;
}

const tests = (await collect(path.resolve('packages'))).sort();
if (!tests.length) throw new Error('No tests found');
const child = spawn(
  process.execPath,
  ['--import', 'tsx', '--test', ...tests],
  { shell: false, stdio: 'inherit' },
);
child.once('error', (error) => { throw error; });
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
