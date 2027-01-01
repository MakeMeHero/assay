import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { JudgeConfig } from '@assay/core';
import { normalizeAnswerCriteria } from '@assay/providers';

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
  judge?: JudgeConfig;
  /** Standing acceptance points merged into every `answer verify` run of this project (request criteria come after them). */
  answerCriteria?: string[];
}

interface ConfigDocument {
  spec_version: string;
  database: string;
  evidence_dir: string;
  workspace_roots: string[];
  judge?: unknown;
  answer_criteria?: unknown;
}

export function parseJudgeConfig(raw: unknown): JudgeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config.judge must be an object');
  }
  const input = raw as Record<string, unknown>;
  if (input.provider !== 'openai-compatible') {
    throw new ConfigError(`config.judge.provider must be "openai-compatible", got: ${String(input.provider)}`);
  }
  if (typeof input.base_url !== 'string' || input.base_url.trim().length === 0) {
    throw new ConfigError('config.judge.base_url must be a non-empty string');
  }
  try {
    const url = new URL(input.base_url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
    if (url.username || url.password) throw new Error('url must not contain credentials');
  } catch (error) {
    throw new ConfigError(`config.judge.base_url must be a valid http(s) URL: ${(error as Error).message}`);
  }
  if (typeof input.model !== 'string' || input.model.trim().length === 0) {
    throw new ConfigError('config.judge.model must be a non-empty string');
  }
  const judge: JudgeConfig = {
    provider: 'openai-compatible',
    base_url: input.base_url.trim().replace(/\/+$/, ''),
    model: input.model.trim(),
  };
  const optionalString = (key: 'api_key_env' | 'api_key_file' | 'prompt_version'): void => {
    const value = input[key];
    if (value === undefined) return;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ConfigError(`config.judge.${key} must be a non-empty string when provided`);
    }
    judge[key] = value.trim();
  };
  optionalString('api_key_env');
  optionalString('api_key_file');
  optionalString('prompt_version');
  if (input.temperature !== undefined) {
    if (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 2) {
      throw new ConfigError('config.judge.temperature must be a number between 0 and 2');
    }
    judge.temperature = input.temperature;
  }
  const positiveInteger = (key: 'timeout_ms' | 'max_tokens' | 'max_evidence_chars', max: number): void => {
    const value = input[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
      throw new ConfigError(`config.judge.${key} must be a positive integer <= ${max}`);
    }
    judge[key] = value;
  };
  positiveInteger('timeout_ms', 300000);
  positiveInteger('max_tokens', 32000);
  positiveInteger('max_evidence_chars', 200000);
  if (input.independence !== undefined) {
    if (input.independence !== 'same_model_isolated' && input.independence !== 'independent_model') {
      throw new ConfigError('config.judge.independence must be "same_model_isolated" or "independent_model"');
    }
    judge.independence = input.independence;
  }
  return judge;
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

/**
 * Resolve symlinks and Windows 8.3 short-name aliases through the nearest
 * existing ancestor so containment and relative-path math never mix lexical and
 * canonical path forms.
 */
export function canonicalPath(value: string): string {
  const lexical = path.resolve(value);
  const tail: string[] = [];
  let current = lexical;
  while (true) {
    try {
      const real = (realpathSync.native ?? realpathSync)(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return lexical;
      tail.push(path.basename(current));
      current = parent;
    }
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
  const directory = canonicalPath(path.dirname(configPath));
  const judge = parseJudgeConfig(document.judge);
  let answerCriteria: string[] | undefined;
  if (document.answer_criteria !== undefined) {
    try {
      answerCriteria = normalizeAnswerCriteria(document.answer_criteria);
    } catch (error) {
      throw new ConfigError(`config.answer_criteria: ${(error as Error).message}`);
    }
  }
  return {
    path: path.resolve(configPath),
    directory,
    database: canonicalPath(path.resolve(directory, document.database)),
    evidenceDir: canonicalPath(path.resolve(directory, document.evidence_dir)),
    workspaceRoots: document.workspace_roots.map((root) => canonicalPath(path.resolve(directory, root))),
    ...(judge ? { judge } : {}),
    ...(answerCriteria ? { answerCriteria } : {}),
  };
}

export function writeDefaultConfig(cwd: string): ResolvedConfig {
  const rootDir = canonicalPath(cwd);
  const configPath = path.join(rootDir, 'assay.config.json');
  if (existsSync(configPath)) {
    throw new ConfigError(`${configPath} already exists`);
  }
  // Evidence stores are rejected inside a verified workspace. Keep the default
  // store as a sibling so plain `assay init` followed by `assay pack run` works.
  const external = path.resolve(rootDir, '..', '.assay-evidence', path.basename(rootDir) || 'project');
  const relativeEvidence = path.relative(rootDir, external).split(path.sep).join('/');
  if (relativeEvidence === '' || (!relativeEvidence.startsWith('..') && !path.isAbsolute(relativeEvidence))) {
    throw new ConfigError(`cannot place default evidence directory outside project root: ${rootDir}`);
  }
  mkdirSync(external, { recursive: true });
  const document: ConfigDocument = {
    spec_version: '0.1.0',
    database: '.assay/assay.db',
    evidence_dir: relativeEvidence,
    workspace_roots: ['.'],
  };
  writeFileSync(configPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return loadConfig(rootDir);
}
