import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';
import {
  assertAssayEvent,
  computePackDigest,
  type AssayEvent,
  type Evidence,
  type VerificationPack,
  type Verdict,
} from '@assay/core';

export interface SchemaIssue {
  path: string;
  message: string;
  keyword: string;
}

export class SchemaValidationError extends Error {
  readonly issues: SchemaIssue[];
  constructor(message: string, issues: SchemaIssue[]) {
    super(message);
    this.name = 'SchemaValidationError';
    this.issues = issues;
  }
}

export class PackIntegrityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PackIntegrityError';
    this.code = code;
  }
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validators = new Map<string, ValidateFunction>();

function schemaFile(name: string): URL {
  return new URL(`../schemas/${name}.schema.json`, import.meta.url);
}

function getValidator(name: 'pack' | 'evidence' | 'verdict' | 'event'): ValidateFunction {
  const existing = validators.get(name);
  if (existing) return existing;
  const schema = JSON.parse(readFileSync(schemaFile(name), 'utf8')) as object;
  const validate = ajv.compile(schema);
  validators.set(name, validate);
  return validate;
}

function toIssues(errors: ErrorObject[] | null | undefined): SchemaIssue[] {
  return (errors ?? []).map((error) => ({
    path: error.instancePath || '/',
    message: error.message ?? 'invalid',
    keyword: error.keyword,
  }));
}

function assertSchema(name: 'pack' | 'evidence' | 'verdict' | 'event', value: unknown): void {
  const validate = getValidator(name);
  if (!validate(value)) {
    throw new SchemaValidationError(
      `${name} schema validation failed`,
      toIssues(validate.errors),
    );
  }
}

function semanticIssues(pack: VerificationPack): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };
  const pointerSegment = (value: string): string => value.replaceAll('~', '~0').replaceAll('/', '~1');

  if (pack.spec_version !== '0.1.0' && pack.spec_version !== '0.2.0') {
    push('/spec_version', `unsupported spec_version: ${String(pack.spec_version)}`);
  }
  if (pack.revision < 1) push('/revision', 'revision must be positive');
  if (pack.evidence_policy.retention !== 'digest_and_payload') {
    push('/evidence_policy/retention', 'digest_only retention is reserved for P1');
  }
  if (pack.spec_version === '0.2.0' && !pack.fingerprint) {
    push('/fingerprint', 'spec_version 0.2.0 requires fingerprint.include and fingerprint.exclude');
  }
  if (pack.fingerprint) {
    const validatePatterns = (base: 'include' | 'exclude', patterns: string[]): void => {
      if (base === 'include' && patterns.length === 0) {
        push('/fingerprint/include', 'fingerprint.include must not be empty');
      }
      for (const [index, pattern] of patterns.entries()) {
        if (pattern.includes('\u0000')) {
          push(`/fingerprint/${base}/${index}`, 'fingerprint pattern contains a NUL byte');
        }
        if (pattern.trim().length === 0) {
          push(`/fingerprint/${base}/${index}`, 'fingerprint pattern must not be empty');
        }
        if (/^[A-Za-z]:[\\/]/.test(pattern) || pattern.startsWith('/') || pattern.startsWith('\\')) {
          push(`/fingerprint/${base}/${index}`, `fingerprint pattern must be workspace-relative: ${pattern}`);
        }
        if (pattern.split(/[\\/]+/).includes('..')) {
          push(`/fingerprint/${base}/${index}`, `fingerprint pattern must not contain '..': ${pattern}`);
        }
      }
    };
    validatePatterns('include', pack.fingerprint.include);
    validatePatterns('exclude', pack.fingerprint.exclude);
  }

  const criteria = new Map<string, { required: boolean; checkIds: string[]; index: number }>();
  for (const [index, criterion] of pack.criteria.entries()) {
    if (criteria.has(criterion.id)) push(`/criteria/${index}/id`, `duplicate criterion id: ${criterion.id}`);
    criteria.set(criterion.id, { required: criterion.required, checkIds: criterion.check_ids, index });
  }
  for (const [index, invariant] of pack.invariants.entries()) {
    if (criteria.has(invariant.id)) push(`/invariants/${index}/id`, `duplicate criterion id: ${invariant.id}`);
    criteria.set(invariant.id, { required: invariant.required, checkIds: invariant.check_ids, index });
  }

  if (![...pack.criteria, ...pack.invariants].some((item) => item.required)) {
    push('/criteria', 'pack requires at least one required criterion or invariant');
  }

  const unverifiableIds = new Set<string>();
  for (const [index, item] of (pack.unverifiable ?? []).entries()) {
    if (criteria.has(item.id) || unverifiableIds.has(item.id)) {
      push(`/unverifiable/${index}/id`, `duplicate requirement id: ${item.id}`);
    }
    unverifiableIds.add(item.id);
  }

  const checks = new Map<string, { criterionId: string; required: boolean; index: number }>();
  for (const [index, check] of pack.checks.entries()) {
    if (checks.has(check.id)) push(`/checks/${index}/id`, `duplicate check id: ${check.id}`);
    checks.set(check.id, { criterionId: check.criterion_id, required: check.required, index });
    const owner = criteria.get(check.criterion_id);
    if (!owner) {
      push(`/checks/${index}/criterion_id`, `unknown criterion: ${check.criterion_id}`);
    } else {
      if (!owner.checkIds.includes(check.id)) {
        push(`/checks/${index}/id`, `check ${check.id} is not listed in criterion ${check.criterion_id}`);
      }
      if (check.required && !owner.required) {
        push(`/checks/${index}/required`, `required check ${check.id} must belong to a required criterion`);
      }
    }
    if (check.provider === 'test') {
      if (check.side_effect !== 'TEST_SIDE_EFFECTS') {
        push(`/checks/${index}/side_effect`, 'test provider must declare TEST_SIDE_EFFECTS');
      }
      const profile = check.params.profile;
      if (typeof profile !== 'string' || !pack.providers.test?.profiles[profile]) {
        push(`/checks/${index}/params/profile`, `unknown or missing test profile: ${String(profile)}`);
      } else {
        const profileConfig = pack.providers.test.profiles[profile];
        if (profileConfig.timeout_seconds > check.timeout_seconds) {
          push(
            `/checks/${index}/timeout_seconds`,
            `check timeout ${check.timeout_seconds}s is shorter than profile timeout ${profileConfig.timeout_seconds}s`,
          );
        }
      }
    } else if (check.side_effect !== 'NONE') {
      push(`/checks/${index}/side_effect`, `${check.provider} provider must be NONE side_effect`);
    }
  }

  for (const [name, profile] of Object.entries(pack.providers.test?.profiles ?? {})) {
    if (profile.report.required && profile.min_tests === undefined) {
      push(
        `/providers/test/profiles/${pointerSegment(name)}/min_tests`,
        `report-required test profile ${name} must declare min_tests`,
      );
    }
  }

  for (const [criterionId, criterion] of criteria) {
    const base = pack.criteria.find((item) => item.id === criterionId)
      ? 'criteria'
      : 'invariants';
    const index = criterion.index;
    if (new Set(criterion.checkIds).size !== criterion.checkIds.length) {
      push(`/${base}/${index}/check_ids`, 'check_ids must be unique');
    }
    for (const checkId of criterion.checkIds) {
      if (!checks.has(checkId)) {
        push(`/${base}/${index}/check_ids`, `unknown check: ${checkId}`);
        continue;
      }
      if (checks.get(checkId)?.criterionId !== criterionId) {
        push(`/${base}/${index}/check_ids`, `check ${checkId} belongs to ${String(checks.get(checkId)?.criterionId)}`);
      }
    }
    if (criterion.required) {
      const requiredChecks = criterion.checkIds.filter((checkId) => checks.get(checkId)?.required);
      if (requiredChecks.length === 0) {
        push(`/${base}/${index}/check_ids`, `required criterion ${criterionId} needs at least one required check`);
      }
    }
  }

  const ids = new Set<string>();
  for (const [index, item] of pack.adversarial_cases.entries()) {
    if (ids.has(item.id)) push(`/adversarial_cases/${index}/id`, `duplicate adversarial case id: ${item.id}`);
    ids.add(item.id);
  }

  if (pack.status === 'frozen' || pack.status === 'qualified') {
    if (!pack.digest) push('/digest', `${pack.status} pack requires a digest`);
    if (!pack.approved_by) push('/approved_by', `${pack.status} pack requires approved_by`);
    if (!pack.approved_at) push('/approved_at', `${pack.status} pack requires approved_at`);
  }
  if (pack.status === 'draft') {
    const hasApproval = Boolean(pack.approved_by || pack.approved_at);
    if (hasApproval) push('/status', 'draft pack must not carry approval fields');
  }
  if (pack.status === 'qualified' && !pack.qualification) {
    push('/qualification', 'qualified pack requires qualification metadata');
  }
  if (pack.status !== 'qualified' && pack.qualification) {
    push('/qualification', 'qualification metadata is only valid for qualified packs');
  }

  return issues;
}

export function validatePackDocument(value: unknown): VerificationPack {
  assertSchema('pack', value);
  const pack = value as VerificationPack;
  const issues = semanticIssues(pack);
  if (issues.length > 0) throw new SchemaValidationError('pack semantic validation failed', issues);
  return pack;
}

export function validateEvidenceDocument(value: unknown): Evidence {
  assertSchema('evidence', value);
  return value as Evidence;
}

export function validateVerdictDocument(value: unknown): Verdict {
  assertSchema('verdict', value);
  return value as Verdict;
}

/**
 * Validate a unified host event against the versioned event schema and the
 * cross-field invariants (payload digest, required completion request id).
 */
export function validateEventDocument(value: unknown): AssayEvent {
  assertSchema('event', value);
  assertAssayEvent(value);
  return value;
}

export function assertPackDigest(pack: VerificationPack): void {
  if (!pack.digest) {
    throw new PackIntegrityError('PACK_DIGEST_MISSING', `Pack ${pack.pack_id}@${pack.revision} has no digest`);
  }
  const computed = computePackDigest(pack);
  if (computed !== pack.digest) {
    throw new PackIntegrityError(
      'PACK_DIGEST_MISMATCH',
      `Pack ${pack.pack_id}@${pack.revision} digest mismatch: declared ${pack.digest}, computed ${computed}`,
    );
  }
}

export function assertPackRunnable(pack: VerificationPack): void {
  if (pack.status === 'revoked') {
    throw new PackIntegrityError('PACK_REVOKED', `Pack ${pack.pack_id}@${pack.revision} is revoked`);
  }
  if (pack.status !== 'frozen' && pack.status !== 'qualified') {
    throw new PackIntegrityError(
      'PACK_NOT_FROZEN',
      `Pack ${pack.pack_id}@${pack.revision} is ${pack.status}, not frozen or qualified`,
    );
  }
  if (!pack.approved_by || !pack.approved_at) {
    throw new PackIntegrityError('PACK_NOT_APPROVED', `Pack ${pack.pack_id}@${pack.revision} has no approval`);
  }
  assertPackDigest(pack);
}

export interface LoadPackOptions {
  requireFrozen?: boolean;
}

export function loadPackFile(file: string, options: LoadPackOptions = {}): VerificationPack {
  const text = readFileSync(file, 'utf8');
  const document = file.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  const pack = validatePackDocument(document);
  if (pack.digest) assertPackDigest(pack);
  if (options.requireFrozen) assertPackRunnable(pack);
  return pack;
}

export function loadPackDocument(document: unknown, options: LoadPackOptions = {}): VerificationPack {
  const pack = validatePackDocument(document);
  if (pack.digest) assertPackDigest(pack);
  if (options.requireFrozen) assertPackRunnable(pack);
  return pack;
}
