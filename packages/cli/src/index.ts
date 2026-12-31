#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ConfigError } from './config.js';
import { onePositional, parseOptions, UsageError } from './args.js';
import {
  commandDoctor,
  commandInit,
  commandPackCompile,
  commandPackLint,
  commandPackRun,
  verdictExit,
} from './commands-manage.js';
import { commandOnboard } from './commands-onboard.js';
import { commandAnswerVerify } from './commands-answer.js';
import { commandHostSetup } from './commands-host.js';
import { cliPackageVersion, isHookHostId } from './hosts.js';
import { protocolEnvelope } from './protocol.js';
import { commandManual, commandStart, commandStatus, renderHome } from './commands-start.js';
import {
  commandEvidenceShow,
  commandReportShow,
  commandVerdictOverride,
  commandVerdictShow,
} from './commands-show.js';
import { commandPackQualify } from './commands-qualify.js';
import { commandEventRecord } from './commands-event.js';
import { commandWorkbenchQuery, commandWorkbenchRecord } from './commands-workbench.js';
import { commandShadowRecord, commandShadowReport, commandShadowReview } from './commands-shadow.js';
import {
  commandCi,
  commandExport,
  commandPackDiff,
  commandSampleApprove,
  commandSampleCandidates,
  commandSampleList,
  commandScenarioExport,
  commandScenarioReplay,
} from './commands-regression.js';
import {
  commandGateReport,
  commandGateReview,
  commandGateRun,
  commandGateShow,
  commandGitHookInstall,
  commandHookClaude,
  commandHookHost,
  commandHookInstall,
  commandMcpServe,
  commandTaskShow,
} from './commands-gate.js';
import {
  commandCredentialAssert,
  commandCredentialContractValidate,
  commandCredentialDerivedAdd,
  commandCredentialDerivedList,
  commandCredentialIssue,
  commandCredentialKeyExport,
  commandCredentialKeyGenerate,
  commandCredentialKeyList,
  commandCredentialKeyRotate,
  commandCredentialRevoke,
  commandCredentialShow,
  commandCredentialSnapshot,
  commandCredentialVerify,
} from './commands-credential.js';
import {
  commandEnterpriseAuditExport,
  commandEnterpriseBootstrap,
  commandEnterpriseServe,
} from './commands-enterprise.js';
import {
  commandProviderCertify,
  commandProviderConformance,
  commandProviderVerifyCertification,
} from './commands-provider.js';
import { EvidenceStoreError } from '@assay/runtime';
import { CredentialError } from '@assay/credential';
import { GateInputError } from '@assay/gate';
import { PackIntegrityError, SchemaValidationError } from '@assay/schemas';
import { StorageError } from '@assay/storage';
import { printIssues } from './support.js';

const HELP = `Assay (符验) - local verification with evidence

Getting started:
  assay start [--goal <text>]   one command: init, compile, freeze, smoke-run and install hooks
  assay status                  show project state and the next actions
  assay manual                  open the illustrated HTML manual (--path prints the file path)

Usage:
  assay init
  assay start [--goal <text>] [--task-id <id>] [--project <dir>] [--workspace <dir>] [--pack <pack.yaml>] [--out <file>] [--approved-by <name>] [--host auto|all|<id[,id]>] [--git-hook|--no-git-hook] [--cli-path <path>] [--skip-run] [--force] [--yes]
  assay status
  assay manual [--path]
  assay onboard [--goal <text>] [--task-id <id>] [--project <dir>] [--workspace <dir>] [--pack <pack.yaml>] [--out <file>] [--approved-by <name>] [--host auto|all|<id[,id]>] [--git-hook|--no-git-hook] [--cli-path <path>] [--skip-run] [--force]
  assay doctor [--verbose] [--host <name>] [--judge]
  assay provider conformance --module <file> [--manifest <file>] [--samples <file>] [--json]
  assay provider certify --module <file> --samples <file> [--out <file>] [--now <iso>] [--json]
  assay provider verify-certification <certification.json> [--samples <file>] [--require-certified] [--json]
  assay pack lint <pack.yaml> [--workspace <dir>]
  assay pack compile --task-id <id> --goal <text> --workspace <dir> [--goal-revision N] [--draft <file>] [--forbid-lockfile-changes] [--out <file>]
  assay pack qualify --manifest <file> [--out <report.json>] [--out-qualified <file>] [--qualified-by <name>] [--register]
  assay pack run [--pack <pack.yaml>] [--workspace <dir>] [--mode audit|enforce]
  assay gate run [--pack <pack.yaml>] [--workspace <dir>] [--mode audit|enforce] [--host claude-code|hermes|deepseek-harness|cli|mcp-only] [--completion-request-id <id>] [--repo <id>] [--json]
  assay answer verify [--workspace <dir>] [--json] [--check] [--optional]   (reads JSON {question,answer,context?,judgment?} from stdin; --check prints READY|SKIPPED without writing, --optional exits 0 with SKIPPED when Assay is unavailable)
  assay gate show <completion_request_id>
  assay gate review <completion_request_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]
  assay gate report [--out <report.json>]
  assay task show <task_id>
  assay event record [--file <event.json>]
  assay workbench record [--file <turn.json>]   (reads stdin when --file is omitted)
  assay workbench query [--range today|7d|30d|all] [--status PASS|FAILED|UNKNOWN] [--project <name|path>] [--search <text>] [--limit <n>] [--now <iso>] [--json]
  assay host setup --host auto|all|<id[,id]> [--write] [--global] [--force] [--cli-path <path>]
  assay hook install --pack <pack.yaml> [--task-id <id>] [--workspace <dir>] [--mode audit|enforce] [--repo <id>] [--write] [--all-events]
  assay hook install --git [--pre-commit] [--force] [--cli-path <path>]
  assay hook claude
  assay hook <qoder-cn|workbuddy|cursor|codex> [event]
  assay mcp serve [--workspace <dir>]
  assay verdict show <run_id>
  assay verdict override <run_id> --human <name> --reason <text>
  assay report show <run_id>
  assay evidence show <evidence_id>
  assay shadow record --pack <pack.yaml> --workspace <dir> --repo <id> --task <id>
  assay shadow review <entry_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]
  assay shadow report [--out <report.json>]
  assay scenario export --run <run_id> --out <dir> [--mode evidence|environment] [--workspace <dir>]
  assay scenario replay <scenario-dir> [--json]
  assay sample candidates [--run <run_id>] [--out <file>]
  assay sample approve --run <run_id> --workspace <dir> --category known_good|known_bad|adversarial --reviewer <name> --basis <text> --out <dir>
  assay sample list [--dir <dir>] [--json]
  assay pack diff <rev_a> <rev_b> [--pack-id <id>] [--json]
  assay ci --pack <pack.yaml> --workspace <dir> [--policy <ci-policy.json>] [--report junit.xml] [--json] [--no-isolate]
  assay export run <run_id> --target langsmith [--out <file>] [--endpoint <url>]
  assay credential key generate [--key-id <id>] [--keys <dir>]
  assay credential key rotate [--key-id <id>] [--keys <dir>]
  assay credential key list [--json] [--keys <dir>]
  assay credential key export <key_id> [--out <file>] [--keys <dir>]
  assay credential issue --run <run_id> [--usage-scope CURRENT_TASK|EXPERIENCE_SOURCE] [--expires-in <seconds>] [--human-attestation <name>] [--out <file>] [--keys <dir>] [--now <iso>]
  assay credential verify <credential.json> [--keys <dir>] [--public-key <file1,file2>] [--snapshot <file>] [--previous-snapshot <file>] [--now <iso>] [--json]
  assay credential assert <credential.json> --dimension <name> --context <json|file> [--snapshot <file>] [--previous-snapshot <file>] [--keys <dir>] [--public-key <file1,file2>] [--now <iso>] [--json]
  assay credential revoke <credential_id> --reason <text> --by <name> [--status revoked|superseded] [--snapshot-out <dir>] [--interval-seconds <n>] [--now <iso>]
  assay credential snapshot [--out <dir>] [--interval-seconds <n>] [--json]
  assay credential derived add <credential_id> --kind <kind> --ref <ref>
  assay credential derived list <credential_id> [--json]
  assay credential show <credential_id> [--json]
  assay credential contract validate <file> [--json]
  assay enterprise bootstrap --name <tenant> [--database <path>] [--json]
  assay enterprise serve [--host 127.0.0.1] [--port 8787] [--database <path>]
  assay enterprise audit export --token-env <ENV> [--database <path>] [--out <file>]

Exit codes:
  0 = PASS
  1 = FAILED
  2 = UNKNOWN
  3 = tool error (never mapped to 0)

Threat model: Assay reduces false completion claims inside a trusted local
development environment. It is NOT a security boundary against a same-user
malicious agent. "Independent process" is not "strong isolation".
`;

function printHelpFor(topic: string): void {
  if (topic === 'provider') {
    process.stdout.write('Usage: assay provider conformance --module <file> [--manifest <file>] [--samples <file>] [--json]\n');
    process.stdout.write('       assay provider certify --module <file> --samples <file> [--out <file>] [--now <iso>] [--json]\n');
    process.stdout.write('       assay provider verify-certification <certification.json> [--samples <file>] [--require-certified] [--json]\n');
  } else if (topic === 'pack') {
    process.stdout.write('Usage: assay pack lint <pack.yaml> [--workspace <dir>]\n');
    process.stdout.write('       assay pack compile --task-id <id> --goal <text> --workspace <dir> [--goal-revision N] [--draft <file>] [--forbid-lockfile-changes] [--out <file>]\n');
    process.stdout.write('       assay pack qualify --manifest <file> [--out <report.json>] [--out-qualified <file>] [--qualified-by <name>] [--register]\n');
    process.stdout.write('       assay pack run [--pack <pack.yaml>] [--workspace <dir>] [--mode audit|enforce]   (defaults come from the project adapter config)\n');
    process.stdout.write('       assay pack diff <rev_a> <rev_b> [--pack-id <id>] [--json]\n');
  } else if (topic === 'scenario') {
    process.stdout.write('Usage: assay scenario export --run <run_id> --out <dir> [--mode evidence|environment] [--workspace <dir>] [--sample-origin real|synthetic|injected]\n');
    process.stdout.write('       assay scenario replay <scenario-dir> [--json]\n');
  } else if (topic === 'sample') {
    process.stdout.write('Usage: assay sample candidates [--run <run_id>] [--out <file>] [--workspace <dir>]\n');
    process.stdout.write('       assay sample approve --run <run_id> --workspace <dir> --category known_good|known_bad|adversarial --reviewer <name> --basis <text> --out <dir> [--origin real|synthetic|injected]\n');
    process.stdout.write('       assay sample list [--dir <dir>] [--json]\n');
  } else if (topic === 'ci') {
    process.stdout.write('Usage: assay ci --pack <pack.yaml> --workspace <dir> [--policy <ci-policy.json>] [--report junit.xml] [--json] [--no-isolate] [--exclude dir1,dir2]\n');
  } else if (topic === 'export') {
    process.stdout.write('Usage: assay export run <run_id> --target langsmith [--out <file>] [--endpoint <url>] [--session <name>] [--json]\n');
  } else if (topic === 'credential') {
    process.stdout.write('Usage: assay credential key generate|rotate|list|export ...\n');
    process.stdout.write('       assay credential issue --run <run_id> [--usage-scope CURRENT_TASK|EXPERIENCE_SOURCE] [--expires-in <seconds>] [--human-attestation <name>] [--out <file>]\n');
    process.stdout.write('       assay credential verify <credential.json> [--keys <dir>] [--public-key <files>] [--snapshot <file>] [--previous-snapshot <file>] [--now <iso>] [--json]\n');
    process.stdout.write('       assay credential assert <credential.json> --dimension <name> --context <json|file> [--snapshot <file>] [--previous-snapshot <file>] [--json]\n');
    process.stdout.write('       assay credential revoke <credential_id> --reason <text> --by <name> [--status revoked|superseded] [--snapshot-out <dir>]\n');
    process.stdout.write('       assay credential snapshot [--out <dir>] [--interval-seconds <n>] [--json]\n');
    process.stdout.write('       assay credential derived add|list <credential_id> ...\n');
    process.stdout.write('       assay credential show <credential_id> [--json]\n');
    process.stdout.write('       assay credential contract validate <file> [--json]\n');
  } else if (topic === 'enterprise') {
    process.stdout.write('Usage: assay enterprise bootstrap --name <tenant> [--database <path>] [--json]\n');
    process.stdout.write('       assay enterprise serve [--host 127.0.0.1] [--port 8787] [--database <path>]\n');
    process.stdout.write('       assay enterprise audit export --token-env <ENV> [--database <path>] [--out <file>]\n');
  } else if (topic === 'verdict') {
    process.stdout.write('Usage: assay verdict show <run_id>\n');
    process.stdout.write('       assay verdict override <run_id> --human <name> --reason <text>\n');
  } else if (topic === 'report' || topic === 'evidence') {
    process.stdout.write(`Usage: assay ${topic} show <id>\n`);
  } else if (topic === 'shadow') {
    process.stdout.write('Usage: assay shadow record --pack <pack.yaml> --workspace <dir> --repo <id> --task <id>\n');
    process.stdout.write('       assay shadow review <entry_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]\n');
    process.stdout.write('       assay shadow report [--out <report.json>]\n');
  } else if (topic === 'gate') {
    process.stdout.write('Usage: assay gate run [--pack <pack.yaml>] [--workspace <dir>] [--mode audit|enforce] [--host claude-code|hermes|deepseek-harness|cli|mcp-only] [--completion-request-id <id>] [--repo <id>] [--json]   (defaults come from the project adapter config)\n');
    process.stdout.write('       assay gate show <completion_request_id>\n');
    process.stdout.write('       assay gate review <completion_request_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]\n');
    process.stdout.write('       assay gate report [--out <report.json>]\n');
  } else if (topic === 'answer') {
    process.stdout.write('Usage: assay answer verify [--workspace <dir>] [--json] [--check] [--optional]   (reads JSON {question,answer,context?,judgment?} from stdin; --check prints READY|SKIPPED without writing, --optional exits 0 with SKIPPED when Assay is unavailable)\n');
  } else if (topic === 'event') {
    process.stdout.write('Usage: assay event record [--file <event.json>]   (reads stdin when --file is omitted)\n');
  } else if (topic === 'workbench') {
    process.stdout.write('Usage: assay workbench record [--file <turn.json>]   (reads JSON turn record from stdin when --file is omitted)\n');
    process.stdout.write('       assay workbench query [--range today|7d|30d|all] [--status PASS|FAILED|UNKNOWN] [--project <name|path>] [--search <text>] [--limit <n>] [--now <iso>] [--json]\n');
  } else if (topic === 'hook') {
    process.stdout.write('Usage: assay hook install --pack <pack.yaml> [--task-id <id>] [--workspace <dir>] [--mode audit|enforce] [--repo <id>] [--write] [--all-events]   (--all-events also registers prompt/tool/session audit hooks; default is Stop only)\n');
    process.stdout.write('       assay hook install --git [--pre-commit] [--force] [--cli-path <path>]\n');
    process.stdout.write('       assay hook claude   (reads a Claude Code hook event from stdin)\n');
    process.stdout.write('       assay hook qoder-cn (reads a Qoder CN hook event from stdin)\n');
    process.stdout.write('       assay hook workbuddy (reads a WorkBuddy hook event from stdin)\n');
    process.stdout.write('       assay hook cursor [stop] (reads a Cursor hook event from stdin; event name optional)\n');
    process.stdout.write('       assay hook codex [Stop] (reads a Codex hook event from stdin; event name optional)\n');
  } else if (topic === 'mcp') {
    process.stdout.write('Usage: assay mcp serve [--workspace <dir>]\n');
  } else if (topic === 'task') {
    process.stdout.write('Usage: assay task show <task_id>\n');
  } else {
    process.stdout.write(HELP);
  }
}

export async function main(argv: string[], cwd: string = process.cwd()): Promise<number> {
  if (argv.length === 0) {
    process.stdout.write(renderHome(cwd));
    return 0;
  }
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === 'version') {
    if (argv.includes('--json')) {
      process.stdout.write(
        `${JSON.stringify({ ...protocolEnvelope(), cli_version: cliPackageVersion() })}\n`,
      );
    } else {
      process.stdout.write(`assay ${cliPackageVersion()}\n`);
    }
    return 0;
  }

  const command = argv[0];
  if (command === 'host') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      process.stdout.write('Usage: assay host setup --host <id[,id]> [--write] [--global] [--force] [--cli-path <path>] [--json]\n');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'setup') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'write', 'global', 'force', 'json'],
        allowed: ['host', 'cli-path'],
      });
      if (parsed.booleans.has('help')) {
        process.stdout.write('Usage: assay host setup --host <id[,id]> [--write] [--global] [--force] [--cli-path <path>] [--json]\n');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('host setup takes options only');
      return await commandHostSetup(cwd, parsed);
    }
    throw new UsageError(`unknown host subcommand: ${subcommand}`);
  }
  if (command === 'start') {
    const parsed = parseOptions(argv.slice(1), {
      boolean: ['help', 'skip-run', 'force', 'yes', 'git-hook', 'no-git-hook'],
      allowed: ['goal', 'task-id', 'project', 'workspace', 'pack', 'out', 'approved-by', 'host', 'cli-path'],
    });
    if (parsed.booleans.has('help')) {
      process.stdout.write(
        'Usage: assay start [--goal <text>] [--task-id <id>] [--project <dir>] [--workspace <dir>] ' +
          '[--pack <pack.yaml>] [--out <file>] [--approved-by <name>] [--host auto|all|<id[,id]>] ' +
          '[--git-hook|--no-git-hook] [--cli-path <path>] [--skip-run] [--force] [--yes]\n',
      );
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay start takes options only');
    return await commandStart(cwd, parsed);
  }

  if (command === 'status') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help'], allowed: [] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay status\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay status takes no arguments');
    return commandStatus(cwd);
  }

  if (command === 'manual') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help', 'path'], allowed: [] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay manual [--path]\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay manual takes no arguments');
    return commandManual(parsed);
  }

  if (command === 'init') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help'], allowed: [] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay init\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay init takes no positional arguments');
    return await commandInit(cwd);
  }

  if (command === 'onboard') {
    const parsed = parseOptions(argv.slice(1), {
      boolean: ['help', 'skip-run', 'force', 'git-hook', 'no-git-hook'],
      allowed: ['goal', 'task-id', 'project', 'workspace', 'pack', 'out', 'approved-by', 'host', 'cli-path'],
    });
    if (parsed.booleans.has('help')) {
      process.stdout.write(
        'Usage: assay onboard [--goal <text>] [--task-id <id>] [--project <dir>] [--workspace <dir>] ' +
          '[--pack <pack.yaml>] [--out <file>] [--approved-by <name>] [--host auto|all|<id[,id]>] ' +
          '[--git-hook|--no-git-hook] [--cli-path <path>] [--skip-run] [--force]\n',
      );
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay onboard takes options only');
    return await commandOnboard(cwd, parsed);
  }

  if (command === 'doctor') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help', 'verbose', 'judge', 'json'], allowed: ['host'] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay doctor [--verbose] [--host <name>] [--judge] [--json]\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay doctor takes no positional arguments');
    return await commandDoctor(cwd, parsed);
  }

  if (command === 'answer') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      process.stdout.write('Usage: assay answer verify [--workspace <dir>] [--json] [--check] [--optional]   (reads JSON {question,answer,context?,judgment?} from stdin; --check prints READY|SKIPPED without writing, --optional exits 0 with SKIPPED when Assay is unavailable)\n');
      return subcommand ? 0 : 3;
    }
    if (subcommand !== 'verify') throw new UsageError(`unknown answer subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), {
      boolean: ['help', 'json', 'check', 'optional'],
      allowed: ['workspace'],
    });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay answer verify [--workspace <dir>] [--json] [--check] [--optional]   (reads JSON {question,answer,context?,judgment?} from stdin; --check prints READY|SKIPPED without writing, --optional exits 0 with SKIPPED when Assay is unavailable)\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay answer verify takes options only');
    return await commandAnswerVerify(cwd, parsed);
  }

  if (command === 'provider') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('provider');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'conformance') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['module', 'manifest', 'samples'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('provider');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay provider conformance takes options only');
      return await commandProviderConformance(cwd, parsed);
    }
    if (subcommand === 'certify') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['module', 'manifest', 'samples', 'out', 'now'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('provider');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay provider certify takes options only');
      return await commandProviderCertify(cwd, parsed);
    }
    if (subcommand === 'verify-certification') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json', 'require-certified'],
        allowed: ['samples'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('provider');
        return 0;
      }
      return await commandProviderVerifyCertification(cwd, parsed);
    }
    throw new UsageError(`unknown provider subcommand: ${subcommand}`);
  }

  if (command === 'pack') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('pack');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'lint') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['workspace'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('pack');
        return 0;
      }
      return await commandPackLint(cwd, parsed);
    }
    if (subcommand === 'compile') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'forbid-lockfile-changes'],
        allowed: ['task-id', 'goal', 'goal-revision', 'workspace', 'draft', 'out'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('pack');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay pack compile takes options only');
      return await commandPackCompile(cwd, parsed);
    }
    if (subcommand === 'qualify') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'register'],
        allowed: ['manifest', 'out', 'out-qualified', 'qualified-by'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('pack');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay pack qualify takes options only');
      return await commandPackQualify(cwd, parsed);
    }
    if (subcommand === 'run') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['pack', 'workspace', 'mode'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('pack');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay pack run takes options only');
      return await commandPackRun(cwd, parsed);
    }
    if (subcommand === 'diff') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['pack-id'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('pack');
        return 0;
      }
      return await commandPackDiff(cwd, parsed);
    }
    throw new UsageError(`unknown pack subcommand: ${subcommand}`);
  }

  if (command === 'gate') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('gate');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'run') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: [
          'pack',
          'workspace',
          'mode',
          'host',
          'completion-request-id',
          'repo',
          'max-rounds',
          'max-elapsed-ms',
          'max-tokens',
          'elapsed-ms',
          'tokens',
        ],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('gate');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay gate run takes options only');
      return await commandGateRun(cwd, parsed);
    }
    if (subcommand === 'show') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: [] });
      if (parsed.booleans.has('help')) {
        printHelpFor('gate');
        return 0;
      }
      onePositional(parsed, 'completion_request_id');
      return await commandGateShow(cwd, parsed);
    }
    if (subcommand === 'review') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['result', 'reviewer', 'notes'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('gate');
        return 0;
      }
      onePositional(parsed, 'completion_request_id');
      return await commandGateReview(cwd, parsed);
    }
    if (subcommand === 'report') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: ['out'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('gate');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay gate report takes options only');
      return await commandGateReport(cwd, parsed);
    }
    throw new UsageError(`unknown gate subcommand: ${subcommand}`);
  }

  if (command === 'task') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('task');
      return subcommand ? 0 : 3;
    }
    if (subcommand !== 'show') throw new UsageError(`unknown task subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: [] });
    if (parsed.booleans.has('help')) {
      printHelpFor('task');
      return 0;
    }
    onePositional(parsed, 'task_id');
    return await commandTaskShow(cwd, parsed);
  }

  if (command === 'event') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('event');
      return subcommand ? 0 : 3;
    }
    if (subcommand !== 'record') throw new UsageError(`unknown event subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: ['file'] });
    if (parsed.booleans.has('help')) {
      printHelpFor('event');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay event record takes options only');
    return await commandEventRecord(cwd, parsed);
  }

  if (command === 'workbench') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('workbench');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'record') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: ['file'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('workbench');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay workbench record takes options only');
      return await commandWorkbenchRecord(cwd, parsed);
    }
    if (subcommand === 'query') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['range', 'status', 'project', 'search', 'limit', 'now'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('workbench');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay workbench query takes options only');
      return await commandWorkbenchQuery(cwd, parsed);
    }
    throw new UsageError(`unknown workbench subcommand: ${subcommand}`);
  }

  if (command === 'hook') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('hook');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'claude') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: [] });
      if (parsed.booleans.has('help')) {
        printHelpFor('hook');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay hook claude takes no arguments');
      return await commandHookClaude(cwd);
    }
    if (isHookHostId(subcommand)) {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: [] });
      if (parsed.booleans.has('help')) {
        printHelpFor('hook');
        return 0;
      }
      if (parsed.positionals.length > 1) {
        throw new UsageError(`assay hook ${subcommand} takes at most one event name`);
      }
      return await commandHookHost(cwd, subcommand, parsed.positionals[0]);
    }
    if (subcommand === 'install') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'write', 'acknowledge-enforce', 'git', 'pre-commit', 'force', 'all-events'],
        allowed: ['task-id', 'goal', 'pack', 'workspace', 'mode', 'repo', 'cli-path', 'max-rounds', 'max-elapsed-ms', 'max-tokens'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('hook');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay hook install takes options only');
      if (parsed.booleans.has('git')) return await commandGitHookInstall(cwd, parsed);
      return await commandHookInstall(cwd, parsed);
    }
    throw new UsageError(`unknown hook subcommand: ${subcommand}`);
  }

  if (command === 'mcp') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('mcp');
      return subcommand ? 0 : 3;
    }
    if (subcommand !== 'serve') throw new UsageError(`unknown mcp subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: ['workspace'] });
    if (parsed.booleans.has('help')) {
      printHelpFor('mcp');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay mcp serve takes no positional arguments');
    return await commandMcpServe(cwd, parsed.flags.get('workspace'));
  }

  if (command === 'shadow') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('shadow');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'record') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['pack', 'workspace', 'repo', 'task'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('shadow');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay shadow record takes options only');
      return await commandShadowRecord(cwd, parsed);
    }
    if (subcommand === 'review') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['result', 'reviewer', 'notes'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('shadow');
        return 0;
      }
      return await commandShadowReview(cwd, parsed);
    }
    if (subcommand === 'report') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['out'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('shadow');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay shadow report takes options only');
      return await commandShadowReport(cwd, parsed);
    }
    throw new UsageError(`unknown shadow subcommand: ${subcommand}`);
  }

  if (command === 'scenario') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('scenario');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'export') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['run', 'out', 'mode', 'sample-origin', 'scenario-id', 'workspace'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('scenario');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay scenario export takes options only');
      return await commandScenarioExport(cwd, parsed);
    }
    if (subcommand === 'replay') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help', 'json'], allowed: [] });
      if (parsed.booleans.has('help')) {
        printHelpFor('scenario');
        return 0;
      }
      return await commandScenarioReplay(cwd, parsed);
    }
    throw new UsageError(`unknown scenario subcommand: ${subcommand}`);
  }

  if (command === 'sample') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('sample');
      return subcommand ? 0 : 3;
    }
    if (subcommand === 'candidates') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['run', 'out', 'workspace', 'sample-origin'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('sample');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay sample candidates takes options only');
      return await commandSampleCandidates(cwd, parsed);
    }
    if (subcommand === 'approve') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['run', 'workspace', 'category', 'origin', 'reviewer', 'basis', 'out', 'sample-id', 'normalization'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('sample');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay sample approve takes options only');
      return await commandSampleApprove(cwd, parsed);
    }
    if (subcommand === 'list') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help', 'json'], allowed: ['dir'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('sample');
        return 0;
      }
      return await commandSampleList(cwd, parsed);
    }
    throw new UsageError(`unknown sample subcommand: ${subcommand}`);
  }

  if (command === 'ci') {
    const parsed = parseOptions(argv.slice(1), {
      boolean: ['help', 'json', 'no-isolate'],
      allowed: ['pack', 'workspace', 'policy', 'report', 'exclude'],
    });
    if (parsed.booleans.has('help')) {
      printHelpFor('ci');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay ci takes options only');
    return await commandCi(cwd, parsed);
  }

  if (command === 'export') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor('export');
      return subcommand ? 0 : 3;
    }
    if (subcommand !== 'run') throw new UsageError(`unknown export subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), {
      boolean: ['help', 'json'],
      allowed: ['run', 'target', 'out', 'endpoint', 'session'],
    });
    if (parsed.booleans.has('help')) {
      printHelpFor('export');
      return 0;
    }
    return await commandExport(cwd, parsed);
  }

  if (command === 'credential') {
    const group = argv[1];
    const action = argv[2];
    if (!group || group === '--help' || group === '-h') {
      printHelpFor('credential');
      return group ? 0 : 3;
    }
    if (group === 'key') {
      if (!action || action === '--help' || action === '-h') {
        printHelpFor('credential');
        return action ? 0 : 3;
      }
      if (action === 'generate') {
        const parsed = parseOptions(argv.slice(3), { boolean: ['help'], allowed: ['key-id', 'keys'] });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        if (parsed.positionals.length > 0) throw new UsageError('assay credential key generate takes options only');
        return await commandCredentialKeyGenerate(cwd, parsed);
      }
      if (action === 'rotate') {
        const parsed = parseOptions(argv.slice(3), { boolean: ['help'], allowed: ['key-id', 'keys'] });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        if (parsed.positionals.length > 0) throw new UsageError('assay credential key rotate takes options only');
        return await commandCredentialKeyRotate(cwd, parsed);
      }
      if (action === 'list') {
        const parsed = parseOptions(argv.slice(3), { boolean: ['help', 'json'], allowed: ['keys'] });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        if (parsed.positionals.length > 0) throw new UsageError('assay credential key list takes options only');
        return await commandCredentialKeyList(cwd, parsed);
      }
      if (action === 'export') {
        const parsed = parseOptions(argv.slice(3), { boolean: ['help'], allowed: ['keys', 'out'] });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        onePositional(parsed, 'key_id');
        return await commandCredentialKeyExport(cwd, parsed);
      }
      throw new UsageError(`unknown credential key action: ${action}`);
    }
    if (group === 'issue') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['run', 'usage-scope', 'expires-in', 'out', 'human-attestation', 'keys', 'now', 'registry'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay credential issue takes options only');
      return await commandCredentialIssue(cwd, parsed);
    }
    if (group === 'verify') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['keys', 'public-key', 'snapshot', 'previous-snapshot', 'now'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      onePositional(parsed, 'credential');
      return await commandCredentialVerify(cwd, parsed);
    }
    if (group === 'assert') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['dimension', 'context', 'snapshot', 'previous-snapshot', 'keys', 'public-key', 'now'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      onePositional(parsed, 'credential');
      return await commandCredentialAssert(cwd, parsed);
    }
    if (group === 'revoke') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['reason', 'by', 'status', 'snapshot-out', 'interval-seconds', 'keys', 'now'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      onePositional(parsed, 'credential_id');
      return await commandCredentialRevoke(cwd, parsed);
    }
    if (group === 'snapshot') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help', 'json'],
        allowed: ['out', 'interval-seconds', 'keys', 'now', 'registry'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay credential snapshot takes options only');
      return await commandCredentialSnapshot(cwd, parsed);
    }
    if (group === 'derived') {
      if (!action || action === '--help' || action === '-h') {
        printHelpFor('credential');
        return action ? 0 : 3;
      }
      if (action === 'add') {
        const parsed = parseOptions(argv.slice(3), {
          boolean: ['help'],
          allowed: ['kind', 'ref'],
        });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        onePositional(parsed, 'credential_id');
        return await commandCredentialDerivedAdd(cwd, parsed);
      }
      if (action === 'list') {
        const parsed = parseOptions(argv.slice(3), { boolean: ['help', 'json'], allowed: [] });
        if (parsed.booleans.has('help')) {
          printHelpFor('credential');
          return 0;
        }
        onePositional(parsed, 'credential_id');
        return await commandCredentialDerivedList(cwd, parsed);
      }
      throw new UsageError(`unknown credential derived action: ${action}`);
    }
    if (group === 'show') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help', 'json'], allowed: ['now'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      onePositional(parsed, 'credential_id');
      return await commandCredentialShow(cwd, parsed);
    }
    if (group === 'contract') {
      if (action !== 'validate') throw new UsageError(`unknown credential contract action: ${action ?? '<missing>'}`);
      const parsed = parseOptions(argv.slice(3), { boolean: ['help', 'json'], allowed: [] });
      if (parsed.booleans.has('help')) {
        printHelpFor('credential');
        return 0;
      }
      onePositional(parsed, 'file');
      return await commandCredentialContractValidate(cwd, parsed);
    }
    throw new UsageError(`unknown credential group: ${group}`);
  }

  if (command === 'enterprise') {
    const group = argv[1];
    if (!group || group === '--help' || group === '-h') {
      printHelpFor('enterprise');
      return group ? 0 : 3;
    }
    if (group === 'bootstrap') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help', 'json'], allowed: ['name', 'database'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('enterprise');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay enterprise bootstrap takes options only');
      return await commandEnterpriseBootstrap(cwd, parsed);
    }
    if (group === 'serve') {
      const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: ['host', 'port', 'database'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('enterprise');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay enterprise serve takes options only');
      return await commandEnterpriseServe(cwd, parsed);
    }
    if (group === 'audit' && argv[2] === 'export') {
      const parsed = parseOptions(argv.slice(3), { boolean: ['help'], allowed: ['token-env', 'database', 'out'] });
      if (parsed.booleans.has('help')) {
        printHelpFor('enterprise');
        return 0;
      }
      if (parsed.positionals.length > 0) throw new UsageError('assay enterprise audit export takes options only');
      return await commandEnterpriseAuditExport(cwd, parsed);
    }
    throw new UsageError(`unknown enterprise group: ${group}`);
  }

  if (command === 'verdict' || command === 'report' || command === 'evidence') {
    const subcommand = argv[1];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      printHelpFor(command);
      return subcommand ? 0 : 3;
    }
    if (command === 'verdict' && subcommand === 'override') {
      const parsed = parseOptions(argv.slice(2), {
        boolean: ['help'],
        allowed: ['human', 'reason'],
      });
      if (parsed.booleans.has('help')) {
        printHelpFor('verdict');
        return 0;
      }
      onePositional(parsed, 'run_id');
      return await commandVerdictOverride(cwd, parsed);
    }
    if (subcommand !== 'show') throw new UsageError(`unknown ${command} subcommand: ${subcommand}`);
    const parsed = parseOptions(argv.slice(2), { boolean: ['help'], allowed: [] });
    if (parsed.booleans.has('help')) {
      printHelpFor(command);
      return 0;
    }
    onePositional(parsed, 'id');
    if (command === 'verdict') return await commandVerdictShow(cwd, parsed);
    if (command === 'report') return await commandReportShow(cwd, parsed);
    return await commandEvidenceShow(cwd, parsed);
  }

  throw new UsageError(`unknown command: ${command}`);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // Global npm bins are symlinks on Unix; import.meta.url is already resolved.
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof SchemaValidationError) {
      process.stderr.write(`assay: ${error.message}\n`);
      printIssues(error.issues);
    } else if (
      error instanceof UsageError ||
      error instanceof ConfigError ||
      error instanceof PackIntegrityError ||
      error instanceof StorageError ||
      error instanceof GateInputError ||
      error instanceof CredentialError ||
      error instanceof EvidenceStoreError
    ) {
      process.stderr.write(`assay: ${error.message}\n`);
    } else {
      process.stderr.write(`assay: ${(error as Error).stack ?? String(error)}\n`);
    }
    process.exitCode = 3;
  }
}
