import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { parse as parseYaml, stringify } from 'yaml';
import { computePackDigest, isHostVersionSupported, type RunMode, type TaskState, type VerdictState } from '@assay/core';
import { findHostCatalogEntry, HOST_CATALOG, probeHost } from '@assay/adapter-contract';
import { compilePackTemplate, compilePackWithDraft, type CompileResult } from '@assay/compiler';
import { CORE_PROVIDER_NAMES, DEFAULT_PROMPT_VERSION, createDefaultProviders, probeJudge, resolveJudgeApiKey } from '@assay/providers';
import { EvidenceStore, Verifier } from '@assay/runtime';
import { loadPackFile, PackIntegrityError, type SchemaIssue } from '@assay/schemas';
import { StorageError, Store } from '@assay/storage';
import { loadConfig, findConfigPath, writeDefaultConfig, ConfigError, type ResolvedConfig } from './config.js';
import { requireFlag, UsageError, type ParsedArgs } from './args.js';
import { describeConfig, printIssues, resolveWorkspace } from './support.js';
import { protocolEnvelope } from './protocol.js';
import {
  cliPackageVersion,
  deepseekHarnessHome,
  expandPathTemplate,
  findHostSetupSpec,
  findProjectPack,
  hermesHomePath,
  hookHostAdapterConfigPath,
  hostHookState,
  isHookHostId,
  readAdapterWorkspace,
} from './hosts.js';
import { codexHooksFile } from '@assay/adapter-codex';
import { cursorHooksFile } from '@assay/adapter-cursor';
import { qoderCnHooksFile } from '@assay/adapter-qoder-cn';
import { workbuddySettingsFile } from '@assay/adapter-workbuddy';

export function verdictExit(verdict: VerdictState): number {
  if (verdict === 'PASS') return 0;
  if (verdict === 'FAILED') return 1;
  return 2;
}

export async function commandInit(cwd: string): Promise<number> {
  const config = writeDefaultConfig(cwd);
  process.stdout.write(`Initialized Assay project.\n${describeConfig(config)}\n`);
  process.stdout.write('\nNext:\n  assay start                          # compile, freeze, smoke-run and install host hooks, skill and MCP\n  assay status\n  assay manual\n');
  return 0;
}

export async function commandDoctor(cwd: string, parsed: ParsedArgs): Promise<number> {
  const json = parsed.booleans.has('json');
  const hostName = parsed.flags.get('host');
  if (hostName) return await commandHostDoctor(cwd, hostName, json);
  if (parsed.booleans.has('judge')) return await commandJudgeDoctor(cwd, json);
  const out = (line: string): void => {
    if (!json) process.stdout.write(line);
  };
  let config: ResolvedConfig | null = null;
  let configError: string | null = null;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    configError = error instanceof ConfigError ? error.message : String(error);
  }

  out(`Assay doctor\n  node:     ${process.version}\n  platform: ${process.platform}/${process.arch}\n`);
  if (config) out(`${describeConfig(config)}\n`);
  else out(`  config:   FAIL (${configError ?? 'not found'})\n`);

  let databaseOk = false;
  let databaseDetail = 'not checked (config unavailable)';
  if (config) {
    try {
      const store = new Store(config.database);
      const integrity = store.db.pragma('integrity_check', { simple: true });
      databaseOk = integrity === 'ok';
      databaseDetail = databaseOk ? 'ok' : String(integrity);
      store.close();
      out(`  database: ${databaseDetail}\n`);
    } catch (error) {
      databaseDetail = `FAIL (${(error as Error).message})`;
      out(`  database: ${databaseDetail}\n`);
    }
  }

  const providers = createDefaultProviders();
  const rows: Array<{ name: string; available: boolean; details: string }> = [];
  for (const [name, provider] of providers) {
    const health = await provider.health();
    rows.push({ name, available: health.available, details: health.details });
  }
  out('\nProviders:\n');
  const core = new Set<string>(CORE_PROVIDER_NAMES);
  for (const row of rows) {
    const label = core.has(row.name) ? '     ' : ' opt ';
    out(`  ${row.available ? 'ok  ' : 'FAIL'}${label}${row.name.padEnd(12)} ${row.details}\n`);
  }

  if (parsed.booleans.has('verbose')) {
    out('\nCapabilities:\n');
    for (const [name, provider] of providers) {
      out(`${name}: ${JSON.stringify(provider.capabilities(), null, 2)}\n`);
    }
  } else {
    out('\nRun "assay doctor --verbose" for provider capabilities.\n');
  }

  const allAvailable = rows.filter((row) => core.has(row.name)).every((row) => row.available);
  const exitCode = config && databaseOk && allAvailable ? 0 : 3;
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        cli_version: cliPackageVersion(),
        ok: exitCode === 0,
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        config: config
          ? { ok: true, path: config.path, directory: config.directory, database: config.database }
          : { ok: false, error: configError ?? 'not found' },
        database: { ok: databaseOk, detail: databaseDetail },
        providers: rows.map((row) => ({ ...row, core: core.has(row.name) })),
        ...(parsed.booleans.has('verbose')
          ? {
              capabilities: Object.fromEntries(
                [...providers].map(([name, provider]) => [name, provider.capabilities()]),
              ),
            }
          : {}),
        exit_code: exitCode,
      })}\n`,
    );
  }
  return exitCode;
}

export async function commandJudgeDoctor(cwd: string, json = false): Promise<number> {
  const out = (line: string): void => {
    if (!json) process.stdout.write(line);
  };
  let config: ResolvedConfig;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    out(`Assay doctor --judge\n  judge: not configured (${(error as Error).message})\n`);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ...protocolEnvelope(),
          cli_version: cliPackageVersion(),
          ok: false,
          configured: false,
          error: (error as Error).message,
          exit_code: 3,
        })}\n`,
      );
    }
    return 3;
  }
  const judge = config.judge;
  if (!judge) {
    // No judge block is the default, valid setup: answer verification uses the
    // host's same-model fresh-conversation judge. This is informational, not an error.
    out(
      'Assay doctor --judge\n  judge: not configured — using the same-model fresh-conversation host judge (valid default); add a "judge" block to assay.config.json for server-side isolated judging\n',
    );
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ...protocolEnvelope(),
          cli_version: cliPackageVersion(),
          ok: true,
          configured: false,
          mode: 'host_judge',
          exit_code: 0,
        })}\n`,
      );
    }
    return 0;
  }
  const key = resolveJudgeApiKey(judge);
  const probe = await probeJudge(judge);
  out('Assay doctor --judge\n');
  out(`  provider:     ${judge.provider}\n`);
  out(`  base_url:     ${judge.base_url}\n`);
  out(`  model:        ${judge.model}\n`);
  out(`  independence: ${judge.independence ?? 'same_model_isolated'}\n`);
  out(`  prompt:       ${judge.prompt_version ?? DEFAULT_PROMPT_VERSION}\n`);
  out(
    `  key:          ${key.key ? `ok (source=${key.source}; env=${key.env_name}; file=${key.file})` : `missing (set ${key.env_name} or create ${key.file})`}\n`,
  );
  out(`  probe:        ${probe.ok ? 'ok' : 'FAIL'} (${probe.detail})\n`);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        cli_version: cliPackageVersion(),
        ok: probe.ok,
        configured: true,
        provider: judge.provider,
        base_url: judge.base_url,
        model: judge.model,
        independence: judge.independence ?? 'same_model_isolated',
        prompt_version: judge.prompt_version ?? DEFAULT_PROMPT_VERSION,
        key: {
          present: key.key,
          source: key.source,
          env_name: key.env_name,
          file: key.file,
        },
        probe: { ok: probe.ok, detail: probe.detail },
        exit_code: probe.ok ? 0 : 3,
      })}\n`,
    );
  }
  return probe.ok ? 0 : 3;
}

const HOST_MATRIX_HEADER =
  '平台 | 推荐等级 | 改源码 | 自动事件采集 | 强制阻止结束 | 失败后继续 | 降级方式 | 维护成本';

interface ReadinessCheck {
  label: string;
  ok: boolean;
  detail: string;
}

function hostReadinessChecks(cwd: string, hostId: string): ReadinessCheck[] {
  const spec = findHostSetupSpec(hostId);
  if (!spec) return [];
  const checks: ReadinessCheck[] = [];
  const configPath = findConfigPath(cwd);
  if (!configPath) {
    checks.push({ label: 'project', ok: false, detail: 'assay.config.json not found; run "assay start"' });
    return checks;
  }
  const projectRoot = path.dirname(configPath);
  const packPath = findProjectPack(projectRoot);
  if (!packPath) {
    checks.push({ label: 'pack', ok: false, detail: 'missing; run "assay start"' });
  } else {
    try {
      const pack = loadPackFile(packPath);
      const frozen = pack.status === 'frozen' || pack.status === 'qualified';
      checks.push({
        label: 'pack',
        ok: frozen,
        detail: `${path.relative(projectRoot, packPath).split(path.sep).join('/')} ${pack.status}`,
      });
    } catch (error) {
      checks.push({ label: 'pack', ok: false, detail: `unreadable: ${(error as Error).message}` });
    }
  }
  const adapterFile = isHookHostId(hostId)
    ? hookHostAdapterConfigPath(projectRoot, hostId)
    : hostId === 'hermes'
      ? path.join(projectRoot, '.assay', 'hermes.json')
      : hostId === 'deepseek-harness'
        ? path.join(projectRoot, '.assay', 'deepseek-harness.json')
        : path.join(projectRoot, '.assay', 'claude-code.json');
  const adapterOk = existsSync(adapterFile);
  checks.push({
    label: 'adapter',
    ok: adapterOk,
    detail: adapterOk ? path.relative(projectRoot, adapterFile).split(path.sep).join('/') : `missing ${path.relative(projectRoot, adapterFile).split(path.sep).join('/')}`,
  });
  const skillFile = path.join(projectRoot, spec.projectSkillsDir, 'assay', 'SKILL.md');
  checks.push({
    label: 'skill',
    ok: existsSync(skillFile),
    detail: path.relative(projectRoot, skillFile).split(path.sep).join('/'),
  });
  const hookFile = path.join(projectRoot, '.git', 'hooks', 'pre-push');
  let hookOk = false;
  try {
    hookOk = readFileSync(hookFile, 'utf8').includes('# assay-managed');
  } catch {
    // missing hook
  }
  checks.push({
    label: 'git_hook',
    ok: hookOk,
    detail: hookOk ? '.git/hooks/pre-push' : 'missing pre-push hook',
  });
  if (spec.mcp) {
    const file =
      spec.mcp.scope === 'project'
        ? path.join(projectRoot, spec.mcp.configPath)
        : expandPathTemplate(spec.mcp.configPath);
    let ok = false;
    if (spec.mcp.format === 'toml') {
      try {
        const text = readFileSync(file, 'utf8');
        const sectionIndex = text.search(/^\s*\[mcp_servers\.assay\]\s*$/m);
        if (sectionIndex !== -1) {
          const rest = text.slice(sectionIndex);
          const nextSection = rest.slice(1).search(/^\s*\[/m);
          const section = nextSection === -1 ? rest : rest.slice(0, nextSection + 1);
          const argsLine = section.match(/^\s*args\s*=\s*(\[.*\])\s*$/m);
          if (argsLine) {
            const args = JSON.parse(argsLine[1] ?? '') as unknown;
            ok =
              Array.isArray(args) &&
              args.includes('mcp') &&
              args.includes('serve') &&
              args.includes('--workspace') &&
              args.map(String).includes(projectRoot);
          }
        }
      } catch {
        // missing or invalid config
      }
    } else {
      try {
        const document = JSON.parse(readFileSync(file, 'utf8')) as {
          mcpServers?: Record<string, { args?: unknown }>;
        };
        const args = document.mcpServers?.assay?.args;
        ok =
          Array.isArray(args) &&
          args.includes('mcp') &&
          args.includes('serve') &&
          args.includes('--workspace') &&
          args.map(String).includes(projectRoot);
      } catch {
        // missing or invalid config
      }
    }
    checks.push({
      label: 'mcp_config',
      ok,
      detail: ok ? file : `missing or invalid assay entry in ${file}`,
    });
  }
  if (hostId === 'claude-code') {
    const claudeHooks = hostHookState('claude-code', projectRoot).configured;
    checks.push({
      label: 'claude_hooks',
      ok: claudeHooks,
      detail: claudeHooks ? '.claude/settings.json' : 'missing hook claude entries',
    });
  }
  if (isHookHostId(hostId)) {
    const candidates =
      hostId === 'qoder-cn'
        ? [qoderCnHooksFile(projectRoot, { global: false }), qoderCnHooksFile(projectRoot, { global: true })]
        : hostId === 'cursor'
          ? [cursorHooksFile(projectRoot, { global: false }), cursorHooksFile(projectRoot, { global: true })]
          : hostId === 'codex'
            ? [codexHooksFile()]
            : [workbuddySettingsFile()];
    const marker = `hook ${hostId}`;
    const found = candidates.find((file) => {
      try {
        return readFileSync(file, 'utf8').includes(marker);
      } catch {
        return false;
      }
    });
    checks.push({
      label: `${hostId.replace(/-/g, '_')}_hooks`,
      ok: Boolean(found),
      detail: found ?? `missing "${marker}" entries in ${candidates.join(' or ')}`,
    });
  }
  if (hostId === 'hermes') {
    const configFile = path.join(projectRoot, '.assay', 'hermes.json');
    let hermesConfig = false;
    try {
      const document = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
      hermesConfig =
        typeof document.project_root === 'string' &&
        (typeof document.assay_cli === 'string' || Array.isArray(document.assay_command));
    } catch {
      // missing or invalid config
    }
    checks.push({
      label: 'hermes_config',
      ok: hermesConfig,
      detail: hermesConfig ? configFile : 'missing or invalid .assay/hermes.json',
    });
    const pluginDir = path.join(hermesHomePath(), 'plugins', 'assay');
    const pluginOk =
      existsSync(path.join(pluginDir, 'plugin.yaml')) && existsSync(path.join(pluginDir, '__init__.py'));
    checks.push({
      label: 'hermes_plugin',
      ok: pluginOk,
      detail: pluginOk ? pluginDir : `missing plugin files in ${pluginDir}`,
    });
  }
  if (hostId === 'deepseek-harness') {
    const configFile = path.join(projectRoot, '.assay', 'deepseek-harness.json');
    let dshConfig = false;
    try {
      const document = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
      const cliFieldOk =
        document.assay_cli === undefined || document.assay_cli === null || typeof document.assay_cli === 'string';
      const commandFieldOk =
        document.assay_command === undefined ||
        document.assay_command === null ||
        (Array.isArray(document.assay_command) &&
          document.assay_command.length > 0 &&
          document.assay_command.every((part) => typeof part === 'string' && part.length > 0));
      dshConfig = typeof document.project_root === 'string' && cliFieldOk && commandFieldOk;
    } catch {
      // missing or invalid config
    }
    checks.push({
      label: 'deepseek_harness_config',
      ok: dshConfig,
      detail: dshConfig
        ? configFile
        : 'missing or invalid .assay/deepseek-harness.json (assay_cli/assay_command are optional overrides; the plugin falls back to its bundled Assay CLI or PATH)',
    });
    const patchFile = path.join(projectRoot, '.assay', 'deepseek-harness.patch.yml');
    let patchOk = false;
    try {
      const patch = readFileSync(patchFile, 'utf8');
      patchOk = patch.includes('assay-deepseek-harness') && patch.includes('@deepseek-ai/dsh-mcp-client');
    } catch {
      // missing patch
    }
    checks.push({
      label: 'deepseek_harness_patch',
      ok: patchOk,
      detail: patchOk ? patchFile : 'missing .assay/deepseek-harness.patch.yml (run "assay host setup --host deepseek-harness --write")',
    });
    const dshPluginDir = path.join(deepseekHarnessHome(), 'plugins', 'assay');
    let dshPluginOk =
      existsSync(path.join(dshPluginDir, 'index.js')) &&
      existsSync(path.join(dshPluginDir, 'client.js')) &&
      existsSync(path.join(dshPluginDir, 'icon.svg')) &&
      existsSync(path.join(dshPluginDir, 'package.json')) &&
      existsSync(path.join(dshPluginDir, 'cordis.patch.yml'));
    let dshPluginDetail = dshPluginOk
      ? dshPluginDir
      : `missing plugin files in ${dshPluginDir} (run "assay host setup --host deepseek-harness --write")`;
    if (dshPluginOk) {
      try {
        const document = JSON.parse(readFileSync(path.join(dshPluginDir, 'package.json'), 'utf8')) as {
          exports?: Record<string, unknown>;
          dsh?: { client?: { platform?: unknown } };
        };
        const clientExportOk = document.exports?.['./client'] === './client.js';
        const clientPlatformOk = document.dsh?.client?.platform === 'web';
        if (!clientExportOk || !clientPlatformOk) {
          dshPluginOk = false;
          dshPluginDetail = `plugin package.json is missing the web workbench client declaration in ${dshPluginDir}`;
        }
      } catch {
        dshPluginOk = false;
        dshPluginDetail = `invalid plugin package.json in ${dshPluginDir}`;
      }
    }
    checks.push({
      label: 'deepseek_harness_plugin',
      ok: dshPluginOk,
      detail: dshPluginDetail,
    });
    const dshSpec = findHostSetupSpec('deepseek-harness');
    if (dshSpec) {
      const globalSkillFile = path.join(expandPathTemplate(dshSpec.globalSkillsDir), 'assay', 'SKILL.md');
      const globalSkillPresent = existsSync(globalSkillFile);
      checks.push({
        label: 'deepseek_harness_global_skill',
        ok: !globalSkillPresent,
        detail: globalSkillPresent
          ? `global skill ${globalSkillFile} is injected into every DSH session; run "assay host setup --host deepseek-harness --write" to back it up and remove it`
          : 'none',
      });
    }
  }
  return checks;
}

/**
 * `assay doctor --host <name>` prints the capability matrix measured on this
 * machine. Unverified hosts keep 待核实 in the capability cells and are never
 * reported as released.
 */
async function commandHostDoctor(cwd: string, hostName: string, json = false): Promise<number> {
  const out = (line: string): void => {
    if (!json) process.stdout.write(line);
  };
  const entry = findHostCatalogEntry(hostName);
  if (!entry) {
    throw new UsageError(`--host must be one of: ${HOST_CATALOG.map((item) => item.host).join(', ')}`);
  }
  const probe = probeHost(entry);
  const range = entry.host_version_range;
  const withinRange =
    range && probe.version && probe.version !== 'builtin'
      ? isHostVersionSupported(probe.version, range)
      : null;
  const hookCapableHost =
    entry.host === 'claude-code' ||
    isHookHostId(entry.host) ||
    entry.host === 'hermes' ||
    entry.host === 'deepseek-harness';
  const projectHook = hookCapableHost ? hostHookState(entry.host, cwd).configured : null;
  const surfaces: Array<{ id: string; installed: boolean; version: string | null; error: string | null }> = [];
  const probeError = probe.error
    ? String(probe.error).replace(/[\u0000-\u001f]/g, ' ').slice(0, 200)
    : null;

  out(`Assay doctor --host ${entry.host}\n`);
  out(`  platform:     ${entry.display_name}\n`);
  out(`  status:       ${entry.status}\n`);
  out(`  probe:        ${
      probe.installed
        ? probe.version
          ? `installed ${probe.version}`
          : 'installed (version unknown)'
        : `not installed${
            probe.error && !probe.error.includes('�')
              ? ` (${String(probe.error).replace(/[\u0000-\u001f]/g, ' ').slice(0, 200)})`
              : ''
          }`
    }\n`);
  if (range) {
    out(`  supported:    >=${range.min} <${range.max_exclusive}\n`);
  }
  if (entry.surfaces && entry.surfaces.length > 0) {
    for (const surface of entry.surfaces) {
      const surfaceProbe = probeHost({ ...entry, probe: surface.probe });
      const surfaceError = surfaceProbe.error
        ? String(surfaceProbe.error).replace(/[\u0000-\u001f]/g, ' ').slice(0, 200)
        : null;
      const label = surfaceProbe.installed
        ? surfaceProbe.version
          ? `installed ${surfaceProbe.version}`
          : 'installed (version unknown)'
        : `not installed${surfaceProbe.error ? ` (${surfaceError})` : ''}`;
      out(`  surface ${surface.id.padEnd(7)} ${label}\n`);
      surfaces.push({
        id: surface.id,
        installed: surfaceProbe.installed,
        version: surfaceProbe.version ?? null,
        error: surfaceError,
      });
    }
  }
  if (entry.verified_at) {
    out(
      `  verified:     ${entry.verified_host_versions.join(', ') || '<none>'} at ${entry.verified_at}\n`,
    );
  }
  if (withinRange !== null) out(`  version_ok:   ${withinRange ? 'yes' : 'no'}\n`);
  if (projectHook !== null) out(`  project_hook: ${projectHook ? 'configured' : 'missing'}\n`);
  const readiness = hostReadinessChecks(cwd, entry.host);
  if (readiness.length > 0) {
    out('\n  readiness:\n');
    for (const item of readiness) {
      out(`    ${item.ok ? 'ok  ' : 'FAIL'} ${item.label}: ${item.detail}\n`);
    }
  }
  out(`\n${HOST_MATRIX_HEADER}\n`);
  out(
    `${entry.display_name} | ${entry.recommended_level} | ${entry.source_changes} | ${entry.auto_event_collection} | ` +
      `${entry.can_block_stop} | ${entry.can_resume_same_context} | ${entry.degradation} | ${entry.maintenance_cost}\n`,
  );
  out(`\n  note:         ${entry.note}\n`);

  // An unreleased host is an informational status: once the host itself is
  // installed and within its declared range, local use is not a tool error.
  // Only missing/incompatible hosts (or an unknown version with a range) fail.
  let resultCode = 'ok';
  let resultMessage = 'ok';
  let exitCode = 0;
  const unreleasedNote = entry.status !== 'released' ? '（未发布：能力未实机核实）' : '';
  if (!probe.installed) {
    resultCode = 'host-not-installed';
    resultMessage = `不可用：宿主未安装${unreleasedNote}`;
    exitCode = 3;
  } else if (range && probe.version === null) {
    resultCode = 'version-unknown';
    resultMessage = `版本未知：无法确认宿主在声明范围内，不视为已核实${unreleasedNote}`;
    exitCode = 3;
  } else if (withinRange === false) {
    resultCode = 'version-refused';
    resultMessage = `拒绝加载：版本 ${probe.version ?? '<unknown>'} 超出声明范围，请升级 Assay 适配器或宿主`;
    exitCode = 3;
  } else if (entry.status !== 'released') {
    resultCode = 'unreleased';
    resultMessage = '未发布：宿主已安装，但能力未实机核实，不进入发布承诺（信息提示，不影响本地使用）';
    exitCode = 0;
  }
  out(`  result:       ${resultMessage}\n`);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        ...protocolEnvelope(),
        cli_version: cliPackageVersion(),
        ok: exitCode === 0,
        host: entry.host,
        display_name: entry.display_name,
        status: entry.status,
        probe: {
          installed: probe.installed,
          version: probe.version ?? null,
          error: probeError,
        },
        supported: range ? { min: range.min, max_exclusive: range.max_exclusive } : null,
        surfaces,
        verified: entry.verified_at
          ? { versions: entry.verified_host_versions, at: entry.verified_at }
          : null,
        version_ok: withinRange,
        project_hook: projectHook,
        readiness,
        result: { code: resultCode, message: resultMessage },
        exit_code: exitCode,
      })}\n`,
    );
  }
  return exitCode;
}

async function lintWorkspace(cwd: string, parsed: ParsedArgs): Promise<{
  config: ResolvedConfig | null;
  workspace: string;
  roots: string[];
}> {
  let config: ResolvedConfig | null = null;
  try {
    config = loadConfig(cwd);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    config = null;
  }
  const roots = config?.workspaceRoots ?? [cwd];
  const workspace = await resolveWorkspace(parsed.flags.get('workspace') ?? '.', cwd, roots);
  return { config, workspace, roots };
}

export async function commandPackLint(cwd: string, parsed: ParsedArgs): Promise<number> {
  const packPath = path.resolve(cwd, parsed.positionals[0] ?? '');
  if (!parsed.positionals[0]) throw new UsageError('usage: assay pack lint <pack.yaml> [--workspace <dir>]');
  const { workspace, roots } = await lintWorkspace(cwd, parsed);
  const pack = loadPackFile(packPath);
  const providers = createDefaultProviders();
  const issues: SchemaIssue[] = [];

  for (const [index, check] of pack.checks.entries()) {
    const provider = providers.get(check.provider);
    if (!provider) {
      issues.push({
        path: `/checks/${index}/provider`,
        message: `unknown provider: ${check.provider}`,
        keyword: 'provider',
      });
      continue;
    }
    const lintContext = {
      workspace,
      allowed_roots: roots,
      pack,
      pack_dir: path.dirname(packPath),
    };
    try {
      await provider.validate(check, lintContext);
    } catch (error) {
      issues.push({
        path: `/checks/${index}/params`,
        message: (error as Error).message,
        keyword: 'providerValidation',
      });
    }
  }

  if (issues.length > 0) {
    process.stderr.write(`Pack lint failed: ${packPath}\n`);
    printIssues(issues);
    return 3;
  }

  const computed = computePackDigest(pack);
  process.stdout.write(`Pack lint OK: ${pack.pack_id}@${pack.revision}\n`);
  process.stdout.write(`  spec_version: ${pack.spec_version}\n`);
  process.stdout.write(`  checks:       ${pack.checks.length} (${pack.checks.filter((check) => check.required).length} required)\n`);
  process.stdout.write(`  status:       ${pack.status}\n`);
  process.stdout.write(`  computed:     ${computed}\n`);
  process.stdout.write(`  declared:     ${pack.digest ?? '<none>'}\n`);
  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    process.stdout.write('  note:         pack is not frozen or qualified and cannot run until approved\n');
  }
  return 0;
}

function prepareTaskState(store: Store, taskId: string, mode: RunMode): void {
  if (mode === 'audit') return;
  let task = store.getTask(taskId);
  if (!task) throw new StorageError('TASK_NOT_FOUND', `Unknown task: ${taskId}`);
  if (task.state === 'DRAFT') task = store.transitionTask(taskId, 'ACTIVE');
  if (task.state === 'ACTIVE' || task.state === 'REMEDIATING' || task.state === 'NEEDS_REVIEW') {
    task = store.transitionTask(taskId, 'COMPLETION_REQUESTED');
  }
  if (task.state !== 'COMPLETION_REQUESTED') {
    throw new StorageError(
      'TASK_NOT_RUNNABLE',
      `Task ${taskId} is ${task.state}; a closed task requires a new goal revision and Pack`,
    );
  }
  store.transitionTask(taskId, 'VERIFYING');
}

function finalTaskState(verdict: VerdictState): TaskState {
  if (verdict === 'PASS') return 'VERIFIED_CLOSED';
  if (verdict === 'FAILED') return 'REMEDIATING';
  return 'NEEDS_REVIEW';
}

export async function commandPackCompile(cwd: string, parsed: ParsedArgs): Promise<number> {
  const taskId = requireFlag(parsed, 'task-id').trim();
  const goal = requireFlag(parsed, 'goal').trim();
  const workspaceArgument = requireFlag(parsed, 'workspace');
  const revisionText = parsed.flags.get('goal-revision') ?? '1';
  const goalRevision = Number(revisionText);
  if (!Number.isInteger(goalRevision) || goalRevision < 1) {
    throw new UsageError(`--goal-revision must be a positive integer, got: ${revisionText}`);
  }
  let roots = [cwd];
  try {
    roots = loadConfig(cwd).workspaceRoots;
  } catch {
    // Compilation is read-only and may run before `assay init`.
  }
  const workspace = await resolveWorkspace(workspaceArgument, cwd, roots);
  const forbidLockfileChanges = parsed.booleans.has('forbid-lockfile-changes');
  const draftPath = parsed.flags.get('draft');
  let result: CompileResult;
  if (draftPath) {
    const draftFile = path.resolve(cwd, draftPath);
    const text = await readFile(draftFile, 'utf8');
    const document = draftFile.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new UsageError('--draft must point to an object with criteria/checks/unverifiable arrays');
    }
    const record = document as Record<string, unknown>;
    for (const key of ['criteria', 'checks', 'unverifiable']) {
      if (record[key] !== undefined && !Array.isArray(record[key])) {
        throw new UsageError(`--draft ${key} must be an array`);
      }
    }
    result = await compilePackWithDraft(
      { task_id: taskId, goal, goal_revision: goalRevision, workspace, forbid_lockfile_changes: forbidLockfileChanges },
      record,
    );
  } else {
    result = compilePackTemplate({
      task_id: taskId,
      goal,
      goal_revision: goalRevision,
      workspace,
      forbid_lockfile_changes: forbidLockfileChanges,
    });
  }
  if (!result.pack) {
    process.stderr.write(`Pack compile failed for workspace: ${workspace}\n`);
    printIssues(result.issues);
    return 3;
  }

  const yaml = stringify(result.pack, { lineWidth: 0 });
  const out = parsed.flags.get('out');
  if (out) {
    const target = path.resolve(cwd, out);
    await writeFile(target, yaml, 'utf8');
    process.stdout.write(`draft Pack written: ${target}\n`);
    process.stdout.write(`criteria: ${result.coverage.criteria.join(', ')}\n`);
    process.stdout.write(`unverifiable: ${result.coverage.unverifiable.join(', ') || '<none>'}\n`);
    process.stdout.write(`fingerprint include: ${result.coverage.fingerprint_includes.join(', ')}\n`);
    process.stdout.write(
      `lockfiles (${result.coverage.lockfile_policy}): ${result.coverage.lockfiles.join(', ') || '<none>'}\n`,
    );
    if (result.coverage.model_assisted) {
      process.stdout.write('warning: model-assisted draft; human confirmation is required before freezing\n');
    }
  } else {
    process.stdout.write(yaml);
    process.stderr.write(`criteria: ${result.coverage.criteria.join(', ')}\n`);
    process.stderr.write(`unverifiable: ${result.coverage.unverifiable.join(', ') || '<none>'}\n`);
    process.stderr.write(
      `lockfiles (${result.coverage.lockfile_policy}): ${result.coverage.lockfiles.join(', ') || '<none>'}\n`,
    );
    if (result.coverage.model_assisted) {
      process.stderr.write('warning: model-assisted draft; human confirmation is required before freezing\n');
    }
  }
  return 0;
}

export async function commandPackRun(cwd: string, parsed: ParsedArgs): Promise<number> {
  const packArgument = parsed.flags.get('pack');
  const config = loadConfig(cwd);
  const packPath = packArgument ? path.resolve(cwd, packArgument) : findProjectPack(config.directory);
  if (!packPath) {
    throw new UsageError('no Pack found in this project; pass --pack <pack.yaml> or run "assay start" first');
  }
  const workspaceArgument = parsed.flags.get('workspace') ?? readAdapterWorkspace(config.directory) ?? '.';
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  const store = new Store(config.database);

  let pack;
  try {
    pack = loadPackFile(packPath, { requireFrozen: true });
  } catch (error) {
    if (error instanceof PackIntegrityError) {
      store.audit('assay-cli', error.code, packPath, { message: error.message });
    }
    store.close();
    throw error;
  }

  try {
    const mode = (parsed.flags.get('mode') ?? pack.policy.mode) as RunMode;
    if (mode !== 'audit' && mode !== 'enforce') {
      throw new UsageError(`--mode must be audit or enforce, got: ${mode}`);
    }

    const task = store.ensureTaskForPack(pack, config.workspaceRoots, 'assay-cli');
    store.ensureContractForPack(pack);
    store.registerPack(pack, 'assay-cli');

    const evidenceStore = new EvidenceStore(config.evidenceDir, [workspace], pack.evidence_policy.max_payload_bytes);
    await evidenceStore.init();
    let runId: string;
    try {
      prepareTaskState(store, task.task_id, mode);
      runId = store.createRun(pack, mode);
    } catch (error) {
      const current = store.getTask(task.task_id);
      if (mode === 'enforce' && current?.state === 'VERIFYING') {
        store.transitionTask(task.task_id, 'NEEDS_REVIEW');
      }
      throw error;
    }
    store.audit('assay-cli', 'RUN_STARTED', runId, {
      pack_id: pack.pack_id,
      pack_revision: pack.revision,
      pack_digest: pack.digest,
      mode,
    });

    const cancelController = new AbortController();
    const onSignal = (): void => cancelController.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const verifier = new Verifier({
      pack,
      workspace,
      allowedRoots: config.workspaceRoots,
      packDir: path.dirname(packPath),
      runId,
      evidenceStore,
      providers: createDefaultProviders(),
      signal: cancelController.signal,
    });

    try {
      const outcome = await verifier.run();
      const persist = store.db.transaction(() => {
        for (const item of outcome.outcomes) {
          for (const evidence of item.evidence) store.insertEvidence(evidence);
          for (const fingerprint of item.fingerprints) store.insertFingerprint(fingerprint);
          store.insertResult(item.record);
          for (const evidence of item.evidence) {
            store.linkResultEvidence(runId, item.check.id, evidence.evidence_id, 'supporting');
          }
        }
        store.saveVerdict(outcome.verdict);
        store.finishRun(runId);
        if (mode === 'enforce') {
          store.transitionTask(task.task_id, finalTaskState(outcome.verdict.verdict));
        }
      });
      persist();
      store.audit('assay-cli', 'RUN_COMPLETED', runId, {
        verdict: outcome.verdict.verdict,
        evidence_count: outcome.verdict.evidence_scope.evidence_ids.length,
      });

      process.stdout.write(`run_id:  ${runId}\n`);
      process.stdout.write(`verdict: ${outcome.verdict.verdict}\n`);
      process.stdout.write(`pack:    ${pack.pack_id}@${pack.revision} (${pack.digest})\n`);
      process.stdout.write(
        `coverage: ${outcome.verdict.coverage.passed} passed, ${outcome.verdict.coverage.failed} failed, ` +
          `${outcome.verdict.coverage.unknown} unknown of ${outcome.verdict.coverage.total_checks} checks\n`,
      );
      if (outcome.verdict.coverage.optional_unknown_checks.length > 0) {
        process.stdout.write(`optional unknown: ${outcome.verdict.coverage.optional_unknown_checks.join(', ')}\n`);
      }
      if (outcome.verdict.coverage.uncovered_criteria.length > 0) {
        process.stdout.write(`uncovered criteria: ${outcome.verdict.coverage.uncovered_criteria.join(', ')}\n`);
      }
      process.stdout.write(`evidence: ${config.evidenceDir}\n`);
      if (cancelController.signal.aborted) {
        process.stdout.write('cancelled: run aborted by SIGINT/SIGTERM; verdict reflects completed checks only\n');
      }
      return verdictExit(outcome.verdict.verdict);
    } catch (error) {
      store.finishRun(runId);
      store.audit('assay-cli', 'RUN_FAILED', runId, { message: (error as Error).message });
      if (mode === 'enforce') {
        const current = store.getTask(task.task_id);
        if (current?.state === 'VERIFYING') {
          store.transitionTask(task.task_id, 'NEEDS_REVIEW');
        }
      }
      throw error;
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  } finally {
    store.close();
  }
}
