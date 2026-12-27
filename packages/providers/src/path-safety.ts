import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { ProviderPermissionError } from '@assay/runtime';

function normalizeForCompare(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(normalizeForCompare(root), normalizeForCompare(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Canonicalize a path even when the leaf does not exist yet. Resolving the nearest
 * existing ancestor first prevents short-path/symlink aliases (for example
 * `RUNNER~1`) from diverging from `realpath(workspace)` on missing files.
 */
export async function realpathOrResolve(value: string): Promise<string> {
  const lexical = path.resolve(value);
  const tail: string[] = [];
  let current = lexical;
  while (true) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if (parent === current || (code !== 'ENOENT' && code !== 'ENOTDIR')) {
        return lexical;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export interface ResolveOptions {
  mustExist?: boolean;
  followSymlink?: boolean;
}

export async function resolveWorkspacePath(
  workspace: string,
  allowedRoots: string[],
  requested: string,
  options: ResolveOptions = {},
): Promise<string> {
  if (requested.includes('\u0000')) {
    throw new ProviderPermissionError('Path contains a NUL byte');
  }
  if (!requested || requested.trim().length === 0) {
    throw new ProviderPermissionError('Path must not be empty');
  }

  const realWorkspace = await realpathOrResolve(workspace);
  const rootChecks = await Promise.all(
    allowedRoots.map(async (root) => ({ requested: path.resolve(root), real: await realpathOrResolve(root) })),
  );
  if (!rootChecks.some((root) => isInside(root.real, realWorkspace) || isInside(root.requested, realWorkspace))) {
    throw new ProviderPermissionError(`Workspace ${workspace} is outside allowed_roots`);
  }

  const lexical = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(workspace, requested);

  const mustExist = options.mustExist ?? true;
  let target: string;
  if (mustExist) {
    target = await realpath(lexical);
  } else {
    const parent = await realpathOrResolve(path.dirname(lexical));
    target = path.join(parent, path.basename(lexical));
  }

  if (!rootChecks.some((root) => isInside(root.real, target) || isInside(root.requested, target))) {
    throw new ProviderPermissionError(`Path escapes allowed_roots: ${requested}`);
  }
  return target;
}

export function relativeSubject(workspace: string, target: string): string {
  const relative = path.relative(workspace, target);
  return relative.length > 0 ? relative.split(path.sep).join('/') : '.';
}

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pgpass',
  'credentials',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);
// .env holds secrets; .env.example / .env.sample only document their shape.
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|tmpl|dist|defaults?)$/;
// secrets.json / secrets.yaml hold secrets; secrets.test.ts and secrets.md talk about them.
const SECRET_CONFIG_EXTENSIONS = new Set([
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'properties',
  'conf',
  'cfg',
  'txt',
  'key',
  'pem',
  'p12',
  'pfx',
  'xml',
]);

export function isSensitivePath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.') && !ENV_TEMPLATE.test(base)) return true;
  if (/\.(?:pem|key|pfx|p12)$/.test(base)) return true;
  const secrets = /^secrets?\.([^.]+)$/.exec(base);
  return secrets !== null && SECRET_CONFIG_EXTENSIONS.has(secrets[1] as string);
}
