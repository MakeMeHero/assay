import os from 'node:os';
import path from 'node:path';
import {
  mergeCodexHooksCommand,
  resolvePackBinding,
  writeHookAdapterConfigIfChanged,
  type HookAdapterConfig,
} from '@assay/adapter-hook-host';
import { CODEX_ADAPTER_CONFIG_RELATIVE_PATH } from './types.js';

export interface CodexInstallOptions {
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

export interface CodexInstallResult {
  configFile: string;
  hookFile: string;
  configChanged: boolean;
  hooksChanged: boolean;
  backup: string | null;
}

export function codexHooksFile(home = os.homedir()): string {
  return path.join(home, '.codex', 'hooks.json');
}

/**
 * Register the Assay Stop hook in the shared Codex home
 * (`~/.codex/hooks.json`), which both Codex CLI and Codex Desktop read.
 * Existing hooks (including their `commandWindows` variants) are preserved.
 * Codex still requires the user to trust the new hook via `/hooks`.
 */
export function installCodexHost(options: CodexInstallOptions): CodexInstallResult {
  const projectRoot = path.resolve(options.projectRoot);
  const binding = resolvePackBinding(projectRoot, options.packPath, 'codex-task');
  const config: HookAdapterConfig = {
    spec_version: '0.1.0',
    task_id: options.taskId ?? binding.taskId,
    pack: binding.pack,
    workspace: options.workspace ?? '.',
    mode: options.mode ?? 'audit',
    repo_id: options.repoId ?? 'default',
    ...(options.hostVersion ? { host_version: options.hostVersion } : {}),
  };
  const configFile = path.join(projectRoot, CODEX_ADAPTER_CONFIG_RELATIVE_PATH);
  const configChanged = writeHookAdapterConfigIfChanged(configFile, config);
  const hookFile = options.hooksFile ?? codexHooksFile(options.home);
  const merged = mergeCodexHooksCommand(hookFile, options.cliCommand, { events: { Stop: 120 } });
  return {
    configFile,
    hookFile: merged.file,
    configChanged,
    hooksChanged: merged.changed,
    backup: merged.backup,
  };
}
