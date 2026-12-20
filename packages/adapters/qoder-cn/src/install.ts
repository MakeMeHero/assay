import os from 'node:os';
import path from 'node:path';
import {
  mergeHookSettingsCommand,
  resolvePackBinding,
  writeHookAdapterConfigIfChanged,
  type HookAdapterConfig,
} from '@assay/adapter-hook-host';
import { QODER_CN_ADAPTER_CONFIG_RELATIVE_PATH } from './types.js';

export interface QoderCnInstallOptions {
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
}

export interface QoderCnInstallResult {
  configFile: string;
  hookFile: string;
  configChanged: boolean;
  hooksChanged: boolean;
  backup: string | null;
}

export function qoderCnHooksFile(projectRoot: string, options: { global?: boolean; home?: string } = {}): string {
  if (options.global) {
    return path.join(options.home ?? os.homedir(), '.qoder-cn', 'settings.json');
  }
  return path.join(projectRoot, '.qoder', 'settings.json');
}

export function installQoderCnHost(options: QoderCnInstallOptions): QoderCnInstallResult {
  const projectRoot = path.resolve(options.projectRoot);
  const binding = resolvePackBinding(projectRoot, options.packPath, 'qoder-cn-task');
  const config: HookAdapterConfig = {
    spec_version: '0.1.0',
    task_id: options.taskId ?? binding.taskId,
    pack: binding.pack,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    ...(options.hostVersion ? { host_version: options.hostVersion } : {}),
  };
  const configFile = path.join(projectRoot, QODER_CN_ADAPTER_CONFIG_RELATIVE_PATH);
  const configChanged = writeHookAdapterConfigIfChanged(configFile, config);
  const hookFile = options.hooksFile ?? qoderCnHooksFile(projectRoot, options);
  const merged = mergeHookSettingsCommand(hookFile, options.cliCommand);
  return {
    configFile,
    hookFile: merged.file,
    configChanged,
    hooksChanged: merged.changed,
    backup: merged.backup,
  };
}
