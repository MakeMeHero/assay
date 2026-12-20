import os from 'node:os';
import path from 'node:path';
import {
  mergeHookSettingsCommand,
  resolvePackBinding,
  writeHookAdapterConfigIfChanged,
  type HookAdapterConfig,
} from '@assay/adapter-hook-host';
import { WORKBUDDY_ADAPTER_CONFIG_RELATIVE_PATH } from './types.js';

export interface WorkBuddyInstallOptions {
  projectRoot: string;
  packPath?: string | null;
  taskId?: string;
  workspace?: string;
  mode?: 'audit' | 'enforce';
  repoId?: string;
  cliCommand: string;
  hooksFile?: string;
  home?: string;
  hostVersion?: string;
}

export interface WorkBuddyInstallResult {
  configFile: string;
  hookFile: string;
  configChanged: boolean;
  hooksChanged: boolean;
  backup: string | null;
}

export function workbuddySettingsFile(home = os.homedir()): string {
  return path.join(home, '.workbuddy', 'settings.json');
}

/**
 * WorkBuddy hooks are configured in the user-level `~/.workbuddy/settings.json`
 * (Claude-Code-shaped `hooks` object). Existing settings and hooks are kept.
 */
export function installWorkBuddyHost(options: WorkBuddyInstallOptions): WorkBuddyInstallResult {
  const projectRoot = path.resolve(options.projectRoot);
  const binding = resolvePackBinding(projectRoot, options.packPath, 'workbuddy-task');
  const config: HookAdapterConfig = {
    spec_version: '0.1.0',
    task_id: options.taskId ?? binding.taskId,
    pack: binding.pack,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    ...(options.hostVersion ? { host_version: options.hostVersion } : {}),
  };
  const configFile = path.join(projectRoot, WORKBUDDY_ADAPTER_CONFIG_RELATIVE_PATH);
  const configChanged = writeHookAdapterConfigIfChanged(configFile, config);
  const hookFile = options.hooksFile ?? workbuddySettingsFile(options.home);
  const merged = mergeHookSettingsCommand(hookFile, options.cliCommand);
  return {
    configFile,
    hookFile: merged.file,
    configChanged,
    hooksChanged: merged.changed,
    backup: merged.backup,
  };
}
