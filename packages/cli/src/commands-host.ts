import path from 'node:path';
import { codexHooksFile } from '@assay/adapter-codex';
import { cursorHooksFile } from '@assay/adapter-cursor';
import { qoderCnHooksFile } from '@assay/adapter-qoder-cn';
import { workbuddySettingsFile } from '@assay/adapter-workbuddy';
import { UsageError, type ParsedArgs } from './args.js';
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

export async function commandHostSetup(cwd: string, parsed: ParsedArgs): Promise<number> {
  const requested = parsed.flags.get('host')?.trim();
  if (!requested) throw new UsageError('host setup requires --host <id[,id]>');
  const hostIds = parseHostSelection(requested);
  if (!hostIds || hostIds.length === 0) throw new UsageError('host setup requires --host <id[,id]>');

  const global = parsed.booleans.has('global');
  const write = parsed.booleans.has('write');
  const force = parsed.booleans.has('force');
  const cliPath = parsed.flags.get('cli-path');

  for (const id of hostIds) {
    const spec = findHostSetupSpec(id)!;
    process.stdout.write(`host:           ${spec.id} (${spec.displayName})\n`);
    process.stdout.write(`level:          ${spec.level}\n`);
    process.stdout.write(`can_block_stop: ${spec.canBlockStop ? '是' : '否'}\n`);
    process.stdout.write(`degradation:    ${spec.degradation}\n`);
    process.stdout.write(`status:         ${spec.status}\n`);
    const globalSkillIgnored = global && spec.id === 'deepseek-harness';
    process.stdout.write(
      `skills dir:     ${global && !globalSkillIgnored ? spec.globalSkillsDir : path.join(cwd, spec.projectSkillsDir)}` +
        `${globalSkillIgnored ? ' (project-scoped; --global does not write DSH global skills)' : ''}\n`,
    );
    if (spec.mcp) {
      process.stdout.write(`mcp config:     ${spec.mcp.configPath}${spec.mcp.verified ? '' : ' (未实测)'}${spec.mcp.format === 'toml' ? ' [toml]' : ''}\n`);
    } else {
      process.stdout.write('mcp config:     <not used; host uses its own plugin>\n');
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
      process.stdout.write(`adapter config: ${path.join(cwd, '.assay', `${spec.id}.json`)}\n`);
      process.stdout.write(`hook config:    ${hookFile}\n`);
    }
    if (spec.id === 'deepseek-harness') {
      process.stdout.write(`plugin dir:     ${path.join(deepseekHarnessHome(), 'plugins', 'assay')}\n`);
      process.stdout.write(`config:         ${path.join(cwd, '.assay', 'deepseek-harness.json')}\n`);
      process.stdout.write(`patch:          ${path.join(cwd, '.assay', 'deepseek-harness.patch.yml')}\n`);
      process.stdout.write('snippet:        dsh --patch .assay/deepseek-harness.patch.yml\n\n');
    } else if (spec.mcp?.format === 'toml') {
      process.stdout.write(`snippet:\n${mcpTomlSnippet(cwd, cliPath)}\n`);
    } else {
      process.stdout.write(`snippet:\n${mcpSnippet(cwd, cliPath)}\n\n`);
    }
  }

  if (!write) {
    process.stdout.write('dry run: rerun with --write to install skill files and MCP config\n');
    return 0;
  }

  const skill = await writeSkillForHosts({ projectRoot: cwd, hostIds, global });
  for (const file of skill.files) {
    process.stdout.write(`skill:          ${file}${skill.changed.includes(file) ? '' : ' (unchanged)'}\n`);
  }
  if (hostIds.includes('deepseek-harness')) {
    try {
      const migration = await migrateLegacyDeepSeekHarnessGlobalSkill();
      if (migration !== null) {
        process.stdout.write(
          `skill:          removed legacy global ${migration.file} (backup ${migration.backup})\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `skill:          failed to remove legacy global DSH skill: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  for (const id of hostIds) {
    const spec = findHostSetupSpec(id)!;
    if (spec.mcp) {
      try {
        const result = await installMcpConfig(spec, cwd, { force, cliPath });
        process.stdout.write(`mcp:            ${result.file} (${result.action})\n`);
        const verify = verifyMcpServerEntry(assayMcpEntry(cwd, cliPath));
        if (!verify.ok) {
          process.stderr.write(`verify:         ${id} MCP failed: ${verify.detail}\n`);
          return 3;
        }
        process.stdout.write(`verify:         ${id} mcp ok (${verify.tools.length} tools)\n`);
      } catch (error) {
        process.stderr.write(`mcp:            ${error instanceof Error ? error.message : String(error)}\n`);
        return 3;
      }
    }
    if (id === 'hermes') {
      try {
        const result = await installHermesPlugin({
          projectRoot: cwd,
          packPath: findProjectPack(cwd),
          cliPath,
        });
        process.stdout.write(`hermes:         plugin ${result.pluginDir} (${result.changed ? 'updated' : 'unchanged'})\n`);
        process.stdout.write(`hermes:         config ${result.configFile}\n`);
      } catch (error) {
        process.stderr.write(`hermes:         ${error instanceof Error ? error.message : String(error)}\n`);
        return 3;
      }
    }
    if (id === 'deepseek-harness') {
      try {
        const result = await installDeepSeekHarnessPlugin({
          projectRoot: cwd,
          packPath: findProjectPack(cwd),
          cliPath,
        });
        process.stdout.write(
          `deepseek-harness: plugin ${result.pluginDir} (${result.changed ? 'updated' : 'unchanged'})\n`,
        );
        process.stdout.write(`deepseek-harness: config ${result.configFile}\n`);
        process.stdout.write(`deepseek-harness: patch  ${result.patchFile}\n`);
        process.stdout.write(
          'deepseek-harness: launch with `dsh --patch .assay/deepseek-harness.patch.yml` (or install the plugin dir as a DSH bundle)\n',
        );
      } catch (error) {
        process.stderr.write(
          `deepseek-harness: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 3;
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
        process.stdout.write(
          `${id}: adapter ${result.configFile} (${result.configChanged ? 'updated' : 'unchanged'})\n`,
        );
        process.stdout.write(
          `${id}: hooks   ${result.hookFile} (${result.hooksChanged ? 'updated' : 'unchanged'})` +
            `${result.backup ? ` backup ${result.backup}` : ''}\n`,
        );
        if (id === 'codex') {
          process.stdout.write('codex: run /hooks inside Codex to review and trust the Assay Stop hook before it runs\n');
        }
        if (id === 'workbuddy') {
          process.stdout.write(
            'workbuddy: approve the assay MCP server in WorkBuddy connectors (自定义连接器) to activate MCP tools\n',
          );
        }
      } catch (error) {
        process.stderr.write(`${id}: ${error instanceof Error ? error.message : String(error)}\n`);
        return 3;
      }
    }
  }
  return 0;
}
