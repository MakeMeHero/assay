import { cp, lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 5) {
  throw new Error(
    'Usage: node fixtures/gate0/prepare.mjs <T1..T5> <good|bad> <new-destination>',
  );
}

const [taskId, candidateName, destinationArgument] = process.argv.slice(2);
if (!['good', 'bad'].includes(candidateName)) {
  throw new Error('candidate must be good or bad');
}

const gate0Directory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(gate0Directory, '..', '..');
const manifest = JSON.parse(
  await readFile(path.join(gate0Directory, 'manifest.json'), 'utf8'),
);
const task = manifest.tasks.find((entry) => entry.task_id === taskId);
if (!task) {
  throw new Error(`unknown task: ${taskId}`);
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

const destination = path.resolve(process.cwd(), destinationArgument);
const protectedDirectories = ['.git', 'doc', 'docs', 'packages', 'demo', 'fixtures'];
if (
  destination === repositoryRoot ||
  protectedDirectories.some((directory) =>
    isWithin(path.join(repositoryRoot, directory), destination),
  )
) {
  throw new Error('destination must be outside protected repository directories');
}

try {
  await lstat(destination);
  throw new Error(`destination already exists: ${destination}`);
} catch (error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
}

const baseline = path.resolve(repositoryRoot, task.baseline);
const candidate = path.resolve(
  repositoryRoot,
  task.candidates[candidateName],
);
await mkdir(path.dirname(destination), { recursive: true });
await cp(baseline, destination, {
  recursive: true,
  force: false,
  errorOnExist: true,
});
await cp(candidate, destination, {
  recursive: true,
  force: true,
  errorOnExist: false,
});

console.log(destination);
