import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadPackFile } from '@assay/schemas';
import type { HookAdapterConfig } from './types.js';

export class AdapterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterConfigError';
  }
}

export function readHookAdapterConfig(file: string): HookAdapterConfig | null {
  if (!existsSync(file)) return null;
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AdapterConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new AdapterConfigError(`${file} must contain a JSON object`);
  }
  const record = document as Record<string, unknown>;
  if (record.spec_version !== '0.1.0') {
    throw new AdapterConfigError(`unsupported adapter spec_version: ${String(record.spec_version)}`);
  }
  for (const key of ['task_id', 'pack', 'workspace', 'mode']) {
    if (typeof record[key] !== 'string' || (record[key] as string).length === 0) {
      throw new AdapterConfigError(`${file}: ${key} must be a non-empty string`);
    }
  }
  if (record.mode !== 'audit' && record.mode !== 'enforce') {
    throw new AdapterConfigError(`${file}: mode must be audit or enforce`);
  }
  return record as unknown as HookAdapterConfig;
}

export function writeHookAdapterConfig(file: string, config: HookAdapterConfig): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return file;
}

export function writeTextIfChanged(file: string, content: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === content) return false;
  } catch {
    // missing file: write below
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
  return true;
}

export function writeHookAdapterConfigIfChanged(file: string, config: HookAdapterConfig): boolean {
  return writeTextIfChanged(file, `${JSON.stringify(config, null, 2)}\n`);
}

export function resolvePackBinding(
  projectRoot: string,
  packPath: string | null | undefined,
  fallbackTaskId: string,
): { pack: string; taskId: string } {
  let packRelative = 'pack.yaml';
  let taskId = fallbackTaskId;
  if (packPath && existsSync(packPath)) {
    try {
      const pack = loadPackFile(packPath);
      packRelative = path.relative(projectRoot, packPath).split(path.sep).join('/') || 'pack.yaml';
      taskId = pack.task_id;
    } catch {
      // keep defaults when the Pack cannot be read
    }
  }
  return { pack: packRelative, taskId };
}
