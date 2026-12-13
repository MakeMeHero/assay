import { lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256, type WorkspaceBundleDocument, type WorkspaceBundleFile } from '@assay/core';

export const DEFAULT_WORKSPACE_BUNDLE_EXCLUDES = new Set([
  '.git',
  '.assay',
  '.assay-shadow',
  '.assay-evidence',
  'node_modules',
  'dist',
  'coverage',
  '.next',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
  'tmp',
  '.tmp',
]);

export interface CaptureWorkspaceOptions {
  excludeDirNames?: string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export class WorkspaceBundleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkspaceBundleError';
    this.code = code;
  }
}

function isSafeRelative(relative: string): boolean {
  if (relative.length === 0 || relative.includes('\u0000')) return false;
  if (/^[A-Za-z]:[\\/]/.test(relative) || relative.startsWith('/') || relative.startsWith('\\')) return false;
  if (path.isAbsolute(relative)) return false;
  return !relative.split(/[\\/]+/).includes('..');
}

function utf8RoundTrips(buffer: Buffer): boolean {
  const text = buffer.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buffer);
}

export interface CapturedWorkspaceBundle {
  document: WorkspaceBundleDocument;
  digest: string;
  text: string;
}

export async function captureWorkspaceBundle(
  workspace: string,
  options: CaptureWorkspaceOptions = {},
): Promise<CapturedWorkspaceBundle> {
  const excludeDirNames = options.excludeDirNames
    ? new Set(options.excludeDirNames)
    : DEFAULT_WORKSPACE_BUNDLE_EXCLUDES;
  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 64 * 1024 * 1024;
  const files: WorkspaceBundleFile[] = [];
  const excluded = new Set<string>();
  let totalBytes = 0;

  const walk = async (directory: string, relativeDir: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (excludeDirNames.has(entry.name)) {
          excluded.add(relative);
          continue;
        }
        await walk(absolute, relative);
        continue;
      }
      if (entry.isSymbolicLink()) {
        const target = await readlink(absolute);
        files.push({
          path: relative.normalize('NFC'),
          type: 'symlink',
          encoding: 'utf8',
          content: target,
        });
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await lstat(absolute);
      if (info.size > maxFileBytes) {
        throw new WorkspaceBundleError(
          'WORKSPACE_BUNDLE_TOO_LARGE',
          `file ${relative} is ${info.size} bytes, limit ${maxFileBytes}`,
        );
      }
      totalBytes += info.size;
      if (totalBytes > maxTotalBytes) {
        throw new WorkspaceBundleError(
          'WORKSPACE_BUNDLE_TOO_LARGE',
          `workspace exceeds ${maxTotalBytes} bytes`,
        );
      }
      const bytes = await readFile(absolute);
      files.push({
        path: relative.normalize('NFC'),
        type: 'file',
        encoding: utf8RoundTrips(bytes) ? 'utf8' : 'base64',
        content: utf8RoundTrips(bytes) ? bytes.toString('utf8') : bytes.toString('base64'),
      });
    }
  };

  await walk(workspace, '');
  files.sort((left, right) => left.path.localeCompare(right.path));
  const document: WorkspaceBundleDocument = {
    bundle_version: '0.1',
    files,
    excluded_dirs: [...excluded].sort(),
    file_count: files.length,
    total_bytes: totalBytes,
  };
  return {
    document,
    digest: sha256(document),
    text: canonicalJson(document),
  };
}

export async function materializeWorkspaceBundle(
  document: WorkspaceBundleDocument,
  target: string,
): Promise<void> {
  await mkdir(target, { recursive: true });
  for (const file of document.files) {
    if (!isSafeRelative(file.path)) {
      throw new WorkspaceBundleError('WORKSPACE_BUNDLE_PATH_ESCAPE', `unsafe bundle path: ${file.path}`);
    }
    const destination = path.resolve(target, file.path);
    const relative = path.relative(target, destination);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new WorkspaceBundleError('WORKSPACE_BUNDLE_PATH_ESCAPE', `bundle path escaped target: ${file.path}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    if (file.type === 'symlink') {
      if (!isSafeRelative(file.content)) {
        throw new WorkspaceBundleError('WORKSPACE_BUNDLE_SYMLINK_ESCAPE', `unsafe symlink target: ${file.path}`);
      }
      await symlink(file.content, destination);
      continue;
    }
    const bytes = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
    await writeFile(destination, bytes);
  }
}