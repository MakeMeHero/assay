export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string>;
  booleans: Set<string>;
}

export function parseOptions(
  args: string[],
  options: { boolean?: string[]; allowed?: string[] } = {},
): ParsedArgs {
  const boolean = new Set(options.boolean ?? []);
  const allowed = options.allowed ? new Set(options.allowed) : null;
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const booleans = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === undefined) continue;
    if (item === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (!item.startsWith('--')) {
      positionals.push(item);
      continue;
    }
    const [rawKey, inline] = item.slice(2).split('=', 2);
    const key = rawKey ?? '';
    if (key.length === 0) throw new UsageError('empty option name');
    if (boolean.has(key)) {
      if (inline !== undefined) throw new UsageError(`option --${key} does not take a value`);
      booleans.add(key);
      continue;
    }
    if (allowed && !allowed.has(key)) throw new UsageError(`unknown option: --${key}`);
    const value = inline ?? args[index + 1];
    if (value === undefined || (inline === undefined && value.startsWith('--'))) {
      throw new UsageError(`option --${key} requires a value`);
    }
    if (inline === undefined) index += 1;
    flags.set(key, value);
  }
  return { positionals, flags, booleans };
}

export function requireFlag(parsed: ParsedArgs, name: string): string {
  const value = parsed.flags.get(name);
  if (value === undefined) throw new UsageError(`missing required option --${name}`);
  return value;
}

export function onePositional(parsed: ParsedArgs, what: string): string {
  if (parsed.positionals.length !== 1) throw new UsageError(`expected exactly one ${what}`);
  return parsed.positionals[0] as string;
}
