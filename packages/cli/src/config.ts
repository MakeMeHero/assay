import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface ResolvedConfig {
  path: string;
  directory: string;
  database: string;
  evidenceDir: string;
  workspaceRoots: string[];
}

interface ConfigDocument {
  spec_version: string;
  database: string;
  evidence_dir: string;
  workspace_roots: string[];
}

export function findConfigPath(start: string): string | null {
  if (process.env.ASSAY_CONFIG) {
    const explicit = path.resolve(process.env.ASSAY_CONFIG);
    return existsSync(explicit) ? explicit : null;
  }
  let current = path.resolve(start);
  while (true) {
    const candidate = path.join(current, 'assay.config.json');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function loadConfig(start: string): ResolvedConfig {
  const configPath = findConfigPath(start);
  if (!configPath) {
    throw new ConfigError(`assay.config.json not found from ${path.resolve(start)}; run "assay init" first`);
  }
  let document: ConfigDocument;
  try {
    document = JSON.parse(readFileSync(configPath, 'utf8')) as ConfigDocument;
  } catch (error) {
    throw new ConfigError(`cannot read ${configPath}: ${(error as Error).message}`);
  }
  if (document.spec_version !== '0.1.0') {
    throw new ConfigError(`unsupported config spec_version: ${String(document.spec_version)}`);
  }
  if (typeof document.database !== 'string' || document.database.length === 0) {
    throw new ConfigError('config.database must be a non-empty string');
  }
  if (typeof document.evidence_dir !== 'string' || document.evidence_dir.length === 0) {
    throw new ConfigError('config.evidence_dir must be a non-empty string');
  }
  if (!Array.isArray(document.workspace_roots) || document.workspace_roots.length === 0) {
    throw new ConfigError('config.workspace_roots must be a non-empty array');
  }
  const directory = path.dirname(configPath);
  return {
    path: configPath,
    directory,
    database: path.resolve(directory, document.database),
    evidenceDir: path.resolve(directory, document.evidence_dir),
    workspaceRoots: document.workspace_roots.map((root) => path.resolve(directory, root)),
  };
}

export function writeDefaultConfig(cwd: string): ResolvedConfig {
  const configPath = path.join(cwd, 'assay.config.json');
  if (existsSync(configPath)) {
    throw new ConfigError(`${configPath} already exists`);
  }
  const evidenceDir = path.join(cwd, '.assay', 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  const document: ConfigDocument = {
    spec_version: '0.1.0',
    database: '.assay/assay.db',
    evidence_dir: '.assay/evidence',
    workspace_roots: ['.'],
  };
  writeFileSync(configPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return loadConfig(cwd);
}
