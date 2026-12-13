#!/usr/bin/env node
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
import {
  commandEvidenceShow,
  commandReportShow,
  commandVerdictOverride,
  commandVerdictShow,
} from './commands-show.js';
import { commandPackQualify } from './commands-qualify.js';
import { commandShadowRecord, commandShadowReport, commandShadowReview } from './commands-shadow.js';
import { EvidenceStoreError } from '@assay/runtime';
import { PackIntegrityError, SchemaValidationError } from '@assay/schemas';
import { StorageError } from '@assay/storage';
import { printIssues } from './support.js';

const HELP = `Assay - local verification kernel (P0)

Usage:
  assay init
  assay doctor [--verbose]
  assay pack lint <pack.yaml> [--workspace <dir>]
  assay pack compile --task-id <id> --goal <text> --workspace <dir> [--goal-revision N] [--draft <file>] [--forbid-lockfile-changes] [--out <file>]
  assay pack qualify --manifest <file> [--out <report.json>] [--out-qualified <file>] [--qualified-by <name>] [--register]
  assay pack run --pack <pack.yaml> --workspace <dir> [--mode audit|enforce]
  assay verdict show <run_id>
  assay verdict override <run_id> --human <name> --reason <text>
  assay report show <run_id>
  assay evidence show <evidence_id>
  assay shadow record --pack <pack.yaml> --workspace <dir> --repo <id> --task <id>
  assay shadow review <entry_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]
  assay shadow report [--out <report.json>]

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
  if (topic === 'pack') {
    process.stdout.write('Usage: assay pack lint <pack.yaml> [--workspace <dir>]\n');
    process.stdout.write('       assay pack compile --task-id <id> --goal <text> --workspace <dir> [--goal-revision N] [--draft <file>] [--forbid-lockfile-changes] [--out <file>]\n');
    process.stdout.write('       assay pack qualify --manifest <file> [--out <report.json>] [--out-qualified <file>] [--qualified-by <name>] [--register]\n');
    process.stdout.write('       assay pack run --pack <pack.yaml> --workspace <dir> [--mode audit|enforce]\n');
  } else if (topic === 'verdict') {
    process.stdout.write('Usage: assay verdict show <run_id>\n');
    process.stdout.write('       assay verdict override <run_id> --human <name> --reason <text>\n');
  } else if (topic === 'report' || topic === 'evidence') {
    process.stdout.write(`Usage: assay ${topic} show <id>\n`);
  } else if (topic === 'shadow') {
    process.stdout.write('Usage: assay shadow record --pack <pack.yaml> --workspace <dir> --repo <id> --task <id>\n');
    process.stdout.write('       assay shadow review <entry_id> --result correct|incorrect|unknown --reviewer <name> [--notes <text>]\n');
    process.stdout.write('       assay shadow report [--out <report.json>]\n');
  } else {
    process.stdout.write(HELP);
  }
}

export async function main(argv: string[], cwd: string = process.cwd()): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === 'version') {
    process.stdout.write('assay 0.1.0\n');
    return 0;
  }

  const command = argv[0];
  if (command === 'init') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help'], allowed: [] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay init\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay init takes no positional arguments');
    return await commandInit(cwd);
  }

  if (command === 'doctor') {
    const parsed = parseOptions(argv.slice(1), { boolean: ['help', 'verbose'], allowed: [] });
    if (parsed.booleans.has('help')) {
      process.stdout.write('Usage: assay doctor [--verbose]\n');
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError('assay doctor takes no positional arguments');
    return await commandDoctor(cwd, parsed);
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
    throw new UsageError(`unknown pack subcommand: ${subcommand}`);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
      error instanceof EvidenceStoreError
    ) {
      process.stderr.write(`assay: ${error.message}\n`);
    } else {
      process.stderr.write(`assay: ${(error as Error).stack ?? String(error)}\n`);
    }
    process.exitCode = 3;
  }
}
