import path from 'node:path';
import { UsageError, type ParsedArgs } from './args.js';
import { findHostSetupSpec, installMcpConfig, mcpSnippet, writeSkillForHosts } from './hosts.js';

export async function commandHostSetup(cwd: string, parsed: ParsedArgs): Promise<number> {
  const requested = parsed.flags.get('host')?.trim();
  if (!requested) throw new UsageError('host setup requires --host <id[,id]>');
  const hostIds = requested
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (hostIds.length === 0) throw new UsageError('host setup requires --host <id[,id]>');
  for (const id of hostIds) {
    if (!findHostSetupSpec(id)) throw new UsageError(`unknown host: ${id}`);
  }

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
    process.stdout.write(
      `skills dir:     ${global ? spec.globalSkillsDir : path.join(cwd, spec.projectSkillsDir)}\n`,
    );
    if (spec.mcp) {
      process.stdout.write(`mcp config:     ${spec.mcp.configPath}${spec.mcp.verified ? '' : ' (未实测)'}\n`);
    } else {
      process.stdout.write('mcp config:     <not supported>\n');
    }
    process.stdout.write(`snippet:\n${mcpSnippet(cwd, cliPath)}\n\n`);
  }

  if (!write) {
    process.stdout.write('dry run: rerun with --write to install skill files and MCP config\n');
    return 0;
  }

  const skill = await writeSkillForHosts({ projectRoot: cwd, hostIds, global });
  for (const file of skill.files) {
    process.stdout.write(`skill:          ${file}${skill.changed.includes(file) ? '' : ' (unchanged)'}\n`);
  }
  for (const id of hostIds) {
    const spec = findHostSetupSpec(id)!;
    if (!spec.mcp) continue;
    try {
      const result = await installMcpConfig(spec, cwd, { force, cliPath });
      process.stdout.write(`mcp:            ${result.file} (${result.action})\n`);
    } catch (error) {
      process.stderr.write(`mcp:            ${error instanceof Error ? error.message : String(error)}\n`);
      return 3;
    }
  }
  return 0;
}