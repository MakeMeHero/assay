import os from 'node:os';
import path from 'node:path';
import {
  mergeCursorHooksCommand,
  resolvePackBinding,
  writeHookAdapterConfigIfChanged,
  type HookAdapterConfig,
} from '@assay/adapter-hook-host';
import { CURSOR_ADAPTER_CONFIG_RELATIVE_PATH } from './types.js';

export interface CursorInstallOptions {
  projectRoot: string;
  packPath?: string | null;
  taskId?: string;
  workspace?: string;
  mode?: 'audit' | 'enforce';
  repoId?: string;
  cliCommand: string;
  global?: boolean;
  hooksFile?: string;
  home?: string;
  hostVersion?: string;
  loopLimit?: number;
  timeout?: number;
}

export interface CursorInstallResult {
  configFile: string;
  hookFile: string;
  configChanged: boolean;
  hooksChanged: boolean;
  backup: string | null;
}

export function cursorHooksFile(projectRoot: string, options: { global?: boolean; home?: string } = {}): string {
  if (options.global) return path.join(options.home ?? os.homedir(), '.cursor', 'hooks.json');
  return path.join(projectRoot, '.cursor', 'hooks.json');
}

export function installCursorHost(options: CursorInstallOptions): CursorInstallResult {
  const projectRoot = path.resolve(options.projectRoot);
  const binding = resolvePackBinding(projectRoot, options.packPath, 'cursor-task');
  const config: HookAdapterConfig = {
    spec_version: '0.1.0',
    task_id: options.taskId ?? binding.taskId,
    pack: binding.pack,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    ...(options.hostVersion ? { host_version: options.hostVersion } : {}),
  };
  const configFile = path.join(projectRoot, CURSOR_ADAPTER_CONFIG_RELATIVE_PATH);
  const configChanged = writeHookAdapterConfigIfChanged(configFile, config);
  const hookFile = options.hooksFile ?? cursorHooksFile(projectRoot, options);
  const merged = mergeCursorHooksCommand(hookFile, options.cliCommand, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.loopLimit === undefined ? {} : { loopLimit: options.loopLimit }),
  });
  return {
    configFile,
    hookFile: merged.file,
    configChanged,
    hooksChanged: merged.changed,
    backup: merged.backup,
  };
}
