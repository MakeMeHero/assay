import path from 'node:path';
import { codexHooksFile } from '@assay/adapter-codex';
import { cursorHooksFile } from '@assay/adapter-cursor';
import { qoderCnHooksFile } from '@assay/adapter-qoder-cn';
import { workbuddySettingsFile } from '@assay/adapter-workbuddy';
import { UsageError, type ParsedArgs } from './args.js';
import { protocolEnvelope } from './protocol.js';
import {
  assayMcpEntry,
  deepseekHarnessHome,
  findHostSetupSpec,
  findProjectPack,
  installDeepSeekHarnessPlugin,
  installHermesPlugin,
  installHookHost,
  installMcpConfig,
  isHookHostId,
  mcpSnippet,
  mcpTomlSnippet,
  migrateLegacyDeepSeekHarnessGlobalSkill,
  parseHostSelection,
  verifyMcpServerEntry,
  writeSkillForHosts,
} from './hosts.js';

interface HostSetupAction {
  host: string;
  kind: string;
  target: string;
  status: string;
  detail?: string;
}

interface HostSetupError {
  host: string | null;
  kind: string;
  message: string;
}

export async function commandHostSetup(cwd: string, parsed: ParsedArgs): Promise<number> {
  const requested = parsed.flags.get('host')?.trim();
  if (!requested) throw new UsageError('host setup requires --host <id[,id]>');
  const hostIds = parseHostSelection(requested);
  if (!hostIds || hostIds.length === 0) throw new UsageError('host setup requires --host <id[,id]>');

  const global = parsed.booleans.has('global');
  const write = parsed.booleans.has('write');
  const force = parsed.booleans.has('force');
  const cliPath = parsed.flags.get('cli-path');
  const json = parsed.booleans.has('json');
  const out = (line: string): void => {
    if (!json) process.stdout.write(line);
  };
  const summaries: Array<Record<string, unknown>> = [];
  const actions: HostSetupAction[] = [];
  const errors: HostSetupError[] = [];
  const fail = (host: string | null, kind: string, message: string): number => {
    if (json) {
      errors.push({ host, kind, message });
      return 3;
    }
    process.stderr.write(`${message}\n`);
    return 3;
  };
  const emit = (code: number, dryRun: boolean): number => {
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ...protocolEnvelope(),
          ok: code === 0 && errors.length === 0,
          dry_run: dryRun,
          hosts: summaries,
          actions,
          errors,
        })}\n`,
      );
    }
    return code;
  };

  for (const id of hostIds) {
    const spec = findHostSetupSpec(id)!;
    const globalSkillIgnored = global && spec.id === 'deepseek-harness';
    const skillsDir = global && !globalSkillIgnored ? spec.globalSkillsDir : path.join(cwd, spec.projectSkillsDir);
    const summary: Record<string, unknown> = {
      host: spec.id,
      display_name: spec.displayName,
      level: spec.level,
      can_block_stop: spec.canBlockStop,
      degradation: spec.degradation,
      status: spec.status,
      skills_dir: skillsDir,
      global_skills_ignored: globalSkillIgnored,
      mcp_config: spec.mcp
        ? { path: spec.mcp.configPath, verified: spec.mcp.verified, format: spec.mcp.format }
        : null,
    };
    out(`host:           ${spec.id} (${spec.displayName})\n`);
    out(`level:          ${spec.level}\n`);
    out(`can_block_stop: ${spec.canBlockStop ? '是' : '否'}\n`);
    out(`degradation:    ${spec.degradation}\n`);
    out(`status:         ${spec.status}\n`);
    out(
      `skills dir:     ${skillsDir}` +
        `${globalSkillIgnored ? ' (project-scoped; --global does not write DSH global skills)' : ''}\n`,
    );
    if (spec.mcp) {
      out(`mcp config:     ${spec.mcp.configPath}${spec.mcp.verified ? '' : ' (未实测)'}${spec.mcp.format === 'toml' ? ' [toml]' : ''}\n`);
    } else {
      out('mcp config:     <not used; host uses its own plugin>\n');
    }
    if (isHookHostId(spec.id)) {
      const hookFile =
        spec.id === 'qoder-cn'
          ? qoderCnHooksFile(cwd, { global, home: undefined })
          : spec.id === 'cursor'
            ? cursorHooksFile(cwd, { global, home: undefined })
            : spec.id === 'codex'
              ? codexHooksFile()
              : workbuddySettingsFile();
      const adapterConfig = path.join(cwd, '.assay', `${spec.id}.json`);
      summary.adapter_config = adapterConfig;
      summary.hook_config = hookFile;
      out(`adapter config: ${adapterConfig}\n`);
      out(`hook config:    ${hookFile}\n`);
    }
    if (spec.id === 'deepseek-harness') {
      const pluginDir = path.join(deepseekHarnessHome(), 'plugins', 'assay');
      const configFile = path.join(cwd, '.assay', 'deepseek-harness.json');
      const patchFile = path.join(cwd, '.assay', 'deepseek-harness.patch.yml');
      summary.plugin_dir = pluginDir;
      summary.config = configFile;
      summary.patch = patchFile;
      summary.snippet = 'dsh --patch .assay/deepseek-harness.patch.yml';
      out(`plugin dir:     ${pluginDir}\n`);
      out(`config:         ${configFile}\n`);
      out(`patch:          ${patchFile}\n`);
      out('snippet:        dsh --patch .assay/deepseek-harness.patch.yml\n\n');
    } else if (spec.mcp?.format === 'toml') {
      const snippet = mcpTomlSnippet(cwd, cliPath);
      summary.snippet = snippet;
      out(`snippet:\n${snippet}\n`);
    } else {
      const snippet = mcpSnippet(cwd, cliPath);
      summary.snippet = snippet;
      out(`snippet:\n${snippet}\n\n`);
    }
    summaries.push(summary);
  }

  if (!write) {
    out('dry run: rerun with --write to install skill files and MCP config\n');
    return emit(0, true);
  }

  const skill = await writeSkillForHosts({ projectRoot: cwd, hostIds, global });
  for (const file of skill.files) {
    const changed = skill.changed.includes(file);
    out(`skill:          ${file}${changed ? '' : ' (unchanged)'}\n`);
    actions.push({ host: 'skills', kind: 'skill', target: file, status: changed ? 'written' : 'unchanged' });
  }
  if (hostIds.includes('deepseek-harness')) {
    try {
      const migration = await migrateLegacyDeepSeekHarnessGlobalSkill();
      if (migration !== null) {
        out(`skill:          removed legacy global ${migration.file} (backup ${migration.backup})\n`);
        actions.push({
          host: 'deepseek-harness',
          kind: 'legacy-skill-removed',
          target: migration.file,
          status: 'removed',
          detail: migration.backup,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (json) {
        actions.push({
          host: 'deepseek-harness',
          kind: 'legacy-skill-removed',
          target: 'global-skill',
          status: 'failed',
          detail: message,
        });
      } else {
        process.stderr.write(`skill:          failed to remove legacy global DSH skill: ${message}\n`);
      }
    }
  }
  for (const id of hostIds) {
    const spec = findHostSetupSpec(id)!;
    if (spec.mcp) {
      try {
        const result = await installMcpConfig(spec, cwd, { force, cliPath });
        out(`mcp:            ${result.file} (${result.action})\n`);
        actions.push({ host: id, kind: 'mcp', target: result.file, status: result.action });
        const verify = verifyMcpServerEntry(assayMcpEntry(cwd, cliPath));
        if (!verify.ok) {
          actions.push({ host: id, kind: 'verify', target: 'mcp', status: 'failed', detail: verify.detail });
          return emit(fail(id, 'verify', `verify:         ${id} MCP failed: ${verify.detail}`), false);
        }
        out(`verify:         ${id} mcp ok (${verify.tools.length} tools)\n`);
        actions.push({ host: id, kind: 'verify', target: 'mcp', status: 'ok', detail: `${verify.tools.length} tools` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return emit(fail(id, 'mcp', `mcp:            ${message}`), false);
      }
    }
    if (id === 'hermes') {
      try {
        const result = await installHermesPlugin({
          projectRoot: cwd,
          packPath: findProjectPack(cwd),
          cliPath,
        });
        out(`hermes:         plugin ${result.pluginDir} (${result.changed ? 'updated' : 'unchanged'})\n`);
        out(`hermes:         config ${result.configFile}\n`);
        actions.push({
          host: id,
          kind: 'plugin',
          target: result.pluginDir,
          status: result.changed ? 'updated' : 'unchanged',
        });
        actions.push({ host: id, kind: 'config', target: result.configFile, status: 'written' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return emit(fail(id, 'hermes', `hermes:         ${message}`), false);
      }
    }
    if (id === 'deepseek-harness') {
      try {
        const result = await installDeepSeekHarnessPlugin({
          projectRoot: cwd,
          packPath: findProjectPack(cwd),
          cliPath,
        });
        out(`deepseek-harness: plugin ${result.pluginDir} (${result.changed ? 'updated' : 'unchanged'})\n`);
        out(`deepseek-harness: config ${result.configFile}\n`);
        out(`deepseek-harness: patch  ${result.patchFile}\n`);
        out(
          'deepseek-harness: launch with `dsh --patch .assay/deepseek-harness.patch.yml` (or install the plugin dir as a DSH bundle)\n',
        );
        actions.push({
          host: id,
          kind: 'plugin',
          target: result.pluginDir,
          status: result.changed ? 'updated' : 'unchanged',
        });
        actions.push({ host: id, kind: 'config', target: result.configFile, status: 'written' });
        actions.push({ host: id, kind: 'patch', target: result.patchFile, status: 'written' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return emit(fail(id, 'deepseek-harness', `deepseek-harness: ${message}`), false);
      }
    }
    if (isHookHostId(id)) {
      try {
        const result = await installHookHost(id, {
          projectRoot: cwd,
          packPath: findProjectPack(cwd),
          cliPath,
          global,
        });
        out(`${id}: adapter ${result.configFile} (${result.configChanged ? 'updated' : 'unchanged'})\n`);
        out(
          `${id}: hooks   ${result.hookFile} (${result.hooksChanged ? 'updated' : 'unchanged'})` +
            `${result.backup ? ` backup ${result.backup}` : ''}\n`,
        );
        actions.push({
          host: id,
          kind: 'adapter-config',
          target: result.configFile,
          status: result.configChanged ? 'updated' : 'unchanged',
        });
        actions.push({
          host: id,
          kind: 'hooks',
          target: result.hookFile,
          status: result.hooksChanged ? 'updated' : 'unchanged',
          ...(result.backup ? { detail: result.backup } : {}),
        });
        if (id === 'codex') {
          out('codex: run /hooks inside Codex to review and trust the Assay Stop hook before it runs\n');
        }
        if (id === 'workbuddy') {
          out(
            'workbuddy: approve the assay MCP server in WorkBuddy connectors (自定义连接器) to activate MCP tools\n',
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return emit(fail(id, 'hook-host', `${id}: ${message}`), false);
      }
    }
  }
  return emit(0, false);
}
