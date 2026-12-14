/**
 * Clean-room Pack validator written from the RC.1 specification and the
 * normative JSON Schema only.
 *
 * It deliberately imports no Assay package. This demonstrates that the
 * validation rules are implementable outside the reference codebase; it is
 * still authored by the Assay project and is not external evidence.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(here, '..', '..', '..', '..', 'packages', 'schemas', 'schemas', 'pack.schema.json');
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateSchema = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

export function packDigest(pack) {
  const {
    digest: _digest,
    status: _status,
    approved_by: _approvedBy,
    approved_at: _approvedAt,
    qualification: _qualification,
    ...content
  } = pack;
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(content))).digest('hex')}`;
}

function semanticIssues(pack) {
  const issues = [];
  const push = (issuePath, keyword, message) => issues.push({ path: issuePath, keyword, message });
  const escape = (value) => String(value).replaceAll('~', '~0').replaceAll('/', '~1');

  if (pack.spec_version !== '0.1.0' && pack.spec_version !== '0.2.0') {
    push('/spec_version', 'assaySemantic', `unsupported spec_version: ${String(pack.spec_version)}`);
  }
  if (pack.evidence_policy?.retention !== 'digest_and_payload') {
    push('/evidence_policy/retention', 'assaySemantic', 'digest_only retention is reserved for a future version');
  }
  if (pack.spec_version === '0.2.0' && !pack.fingerprint) {
    push('/fingerprint', 'assaySemantic', 'spec_version 0.2.0 requires fingerprint.include and fingerprint.exclude');
  }

  const criteria = new Map();
  for (const [index, criterion] of (pack.criteria ?? []).entries()) {
    if (criteria.has(criterion.id)) push(`/criteria/${index}/id`, 'assaySemantic', `duplicate criterion id: ${criterion.id}`);
    criteria.set(criterion.id, { required: criterion.required, checkIds: criterion.check_ids, index });
  }
  for (const [index, invariant] of (pack.invariants ?? []).entries()) {
    if (criteria.has(invariant.id)) push(`/invariants/${index}/id`, 'assaySemantic', `duplicate criterion id: ${invariant.id}`);
    criteria.set(invariant.id, { required: invariant.required, checkIds: invariant.check_ids, index });
  }
  if (![...(pack.criteria ?? []), ...(pack.invariants ?? [])].some((item) => item.required)) {
    push('/criteria', 'assaySemantic', 'pack requires at least one required criterion or invariant');
  }

  const checks = new Map();
  for (const [index, check] of (pack.checks ?? []).entries()) {
    if (checks.has(check.id)) push(`/checks/${index}/id`, 'assaySemantic', `duplicate check id: ${check.id}`);
    checks.set(check.id, { criterionId: check.criterion_id, required: check.required, index });
    const owner = criteria.get(check.criterion_id);
    if (!owner) {
      push(`/checks/${index}/criterion_id`, 'assaySemantic', `unknown criterion: ${check.criterion_id}`);
    } else {
      if (!owner.checkIds.includes(check.id)) {
        push(`/checks/${index}/id`, 'assaySemantic', `check ${check.id} is not listed in criterion ${check.criterion_id}`);
      }
      if (check.required && !owner.required) {
        push(`/checks/${index}/required`, 'assaySemantic', `required check ${check.id} must belong to a required criterion`);
      }
    }
    if (check.provider === 'test') {
      if (check.side_effect !== 'TEST_SIDE_EFFECTS') {
        push(`/checks/${index}/side_effect`, 'assaySemantic', 'test provider must declare TEST_SIDE_EFFECTS');
      }
      const profile = pack.providers?.test?.profiles?.[check.params?.profile];
      if (!profile) {
        push(`/checks/${index}/params/profile`, 'assaySemantic', `unknown or missing test profile: ${String(check.params?.profile)}`);
      } else if (profile.timeout_seconds > check.timeout_seconds) {
        push(
          `/checks/${index}/timeout_seconds`,
          'assaySemantic',
          `check timeout ${check.timeout_seconds}s is shorter than profile timeout ${profile.timeout_seconds}s`,
        );
      }
    } else if (check.side_effect !== 'NONE') {
      push(`/checks/${index}/side_effect`, 'assaySemantic', `${check.provider} provider must be NONE side_effect`);
    }
  }

  for (const [name, profile] of Object.entries(pack.providers?.test?.profiles ?? {})) {
    if (profile.report?.required && profile.min_tests === undefined) {
      push(
        `/providers/test/profiles/${escape(name)}/min_tests`,
        'assaySemantic',
        `report-required test profile ${name} must declare min_tests`,
      );
    }
  }

  for (const [criterionId, criterion] of criteria) {
    const base = (pack.criteria ?? []).some((item) => item.id === criterionId) ? 'criteria' : 'invariants';
    if (new Set(criterion.checkIds).size !== criterion.checkIds.length) {
      push(`/${base}/${criterion.index}/check_ids`, 'assaySemantic', 'check_ids must be unique');
    }
    for (const checkId of criterion.checkIds) {
      if (!checks.has(checkId)) {
        push(`/${base}/${criterion.index}/check_ids`, 'assaySemantic', `unknown check: ${checkId}`);
      } else if (checks.get(checkId).criterionId !== criterionId) {
        push(`/${base}/${criterion.index}/check_ids`, 'assaySemantic', `check ${checkId} belongs to ${checks.get(checkId).criterionId}`);
      }
    }
    if (criterion.required) {
      const requiredChecks = criterion.checkIds.filter((checkId) => checks.get(checkId)?.required);
      if (requiredChecks.length === 0) {
        push(`/${base}/${criterion.index}/check_ids`, 'assaySemantic', `required criterion ${criterionId} needs at least one required check`);
      }
    }
  }

  const adversarialIds = new Set();
  for (const [index, item] of (pack.adversarial_cases ?? []).entries()) {
    if (adversarialIds.has(item.id)) push(`/adversarial_cases/${index}/id`, 'assaySemantic', `duplicate adversarial case id: ${item.id}`);
    adversarialIds.add(item.id);
  }

  if (pack.status === 'frozen' || pack.status === 'qualified') {
    if (!pack.digest) push('/digest', 'assaySemantic', `${pack.status} pack requires a digest`);
    if (!pack.approved_by) push('/approved_by', 'assaySemantic', `${pack.status} pack requires approved_by`);
    if (!pack.approved_at) push('/approved_at', 'assaySemantic', `${pack.status} pack requires approved_at`);
  }
  if (pack.status === 'draft' && (pack.approved_by || pack.approved_at)) {
    push('/status', 'assaySemantic', 'draft pack must not carry approval fields');
  }
  if (pack.status === 'qualified' && !pack.qualification) {
    push('/qualification', 'assaySemantic', 'qualified pack requires qualification metadata');
  }
  if (pack.status !== 'qualified' && pack.qualification) {
    push('/qualification', 'assaySemantic', 'qualification metadata is only valid for qualified packs');
  }
  return issues;
}

/**
 * Validate a Pack document against the published Schema and the RC.1
 * invariants. Returns { valid, issues }; the first issue is deterministic.
 */
export function validatePack(document) {
  if (!validateSchema(document)) {
    return {
      valid: false,
      issues: (validateSchema.errors ?? []).map((error) => ({
        path: error.instancePath || '/',
        keyword: error.keyword,
        message: error.message ?? 'schema validation failed',
      })),
    };
  }
  const issues = semanticIssues(document);
  if (issues.length === 0 && document.digest) {
    if (packDigest(document) !== document.digest) {
      issues.push({ path: '/digest', keyword: 'digest', message: 'declared digest does not match pack content' });
    }
  }
  return { valid: issues.length === 0, issues };
}