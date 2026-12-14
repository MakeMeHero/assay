import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';
import {
  assertAssayEvent,
  computeCredentialDigest,
  computePackDigest,
  computeRevocationSnapshotDigest,
  LOCAL_REGISTRY_ID,
  MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS,
  type AssayEvent,
  type BrowserProviderConfig,
  type CiPolicyDocument,
  type ConsumptionContract,
  type DatabaseProfileConfig,
  type EnterpriseApiProviderConfig,
  type Evidence,
  type KubernetesClusterConfig,
  type ResultCredential,
  type RevocationSnapshot,
  type SampleDocument,
  type ScenarioDocument,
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

type SchemaName =
  | 'pack'
  | 'evidence'
  | 'verdict'
  | 'event'
  | 'scenario'
  | 'sample'
  | 'ci-policy'
  | 'credential'
  | 'revocation-snapshot'
  | 'consumption-contract';

function getValidator(name: SchemaName): ValidateFunction {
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

function assertSchema(name: SchemaName, value: unknown): void {
  const validate = getValidator(name);
  if (!validate(value)) {
    throw new SchemaValidationError(
      `${name} schema validation failed`,
      toIssues(validate.errors),
    );
  }
}

type IssuePush = (path: string, message: string) => void;

function parseOrigin(value: unknown, path: string, push: IssuePush): URL | null {
  if (typeof value !== 'string' || value.length === 0) {
    push(path, 'URL must be a non-empty string');
    return null;
  }
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      push(path, 'URL must not contain credentials');
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      push(path, 'URL must use http or https');
      return null;
    }
    return url;
  } catch {
    push(path, `invalid URL: ${value}`);
    return null;
  }
}

function originList(value: unknown, path: string, push: IssuePush): string[] {
  if (!Array.isArray(value)) {
    push(path, 'must be an array of origins');
    return [];
  }
  const origins: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      push(`${path}/${index}`, 'origin must be a string');
      continue;
    }
    try {
      const url = new URL(item);
      if (url.pathname !== '/' || url.search || url.hash) {
        push(`${path}/${index}`, 'origin must not include path, query or fragment');
        continue;
      }
      origins.push(url.origin);
    } catch {
      push(`${path}/${index}`, `invalid origin: ${item}`);
    }
  }
  return origins;
}

function requireObject(value: unknown, path: string, push: IssuePush): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    push(path, 'must be an object');
    return null;
  }
  return value as Record<string, unknown>;
}

function validateBrowserCheck(
  pack: VerificationPack,
  check: VerificationPack['checks'][number],
  index: number,
  push: IssuePush,
): void {
  const base = `/checks/${index}/params`;
  const config = pack.providers.browser as BrowserProviderConfig | undefined;
  if (!config) {
    push('/providers/browser', 'browser check requires providers.browser');
    return;
  }
  const allowed = originList(config.allowed_origins, '/providers/browser/allowed_origins', push);
  const backend = originList(config.backend_origins ?? [], '/providers/browser/backend_origins', push);
  const url = parseOrigin(check.params.url, `${base}/url`, push);
  if (url && !allowed.includes(url.origin)) {
    push(`${base}/url`, `URL origin is not allowlisted: ${url.origin}`);
  }
  if (url?.protocol === 'http:' && !config.allow_insecure_http) {
    push(`${base}/url`, 'insecure http requires providers.browser.allow_insecure_http=true');
  }
  if (check.params.session !== undefined) {
    const session = requireObject(check.params.session, `${base}/session`, push);
    if (session) {
      if (session.mode !== 'fresh' && session.mode !== 'reuse') {
        push(`${base}/session/mode`, 'mode must be fresh or reuse');
      }
      if (session.mode === 'reuse' && (typeof session.profile !== 'string' || session.profile.length === 0)) {
        push(`${base}/session/profile`, 'reuse must explicitly declare a session profile');
      }
    }
  }
  if (check.params.cross_check !== undefined) {
    const cross = requireObject(check.params.cross_check, `${base}/cross_check`, push);
    if (cross) {
      const crossUrl = parseOrigin(cross.url, `${base}/cross_check/url`, push);
      if (crossUrl && ![...allowed, ...backend].includes(crossUrl.origin)) {
        push(`${base}/cross_check/url`, `cross-check origin is not allowlisted: ${crossUrl.origin}`);
      }
      if (crossUrl?.protocol === 'http:' && !config.allow_insecure_http) {
        push(`${base}/cross_check/url`, 'insecure http requires providers.browser.allow_insecure_http=true');
      }
      if (typeof cross.object_id !== 'string' || cross.object_id.length === 0) {
        push(`${base}/cross_check/object_id`, 'object_id must be a non-empty string');
      }
      if (typeof cross.state_path !== 'string' || !cross.state_path.startsWith('/')) {
        push(`${base}/cross_check/state_path`, 'state_path must be a JSON pointer starting with /');
      }
      if (typeof cross.expected_state !== 'string') {
        push(`${base}/cross_check/expected_state`, 'expected_state must be a string');
      }
    }
  }
  if (check.params.assertions !== undefined && !Array.isArray(check.params.assertions)) {
    push(`${base}/assertions`, 'assertions must be an array');
  }
  if (check.params.screenshot !== undefined) {
    const screenshot = requireObject(check.params.screenshot, `${base}/screenshot`, push);
    if (screenshot && screenshot.mask_selectors !== undefined && !Array.isArray(screenshot.mask_selectors)) {
      push(`${base}/screenshot/mask_selectors`, 'mask_selectors must be an array');
    }
  }
}

function validateDatabaseCheck(
  pack: VerificationPack,
  check: VerificationPack['checks'][number],
  index: number,
  push: IssuePush,
): void {
  const base = `/checks/${index}/params`;
  const config = pack.providers.database;
  if (!config) {
    push('/providers/database', 'database check requires providers.database');
    return;
  }
  const profileName = check.params.profile;
  if (typeof profileName !== 'string') {
    push(`${base}/profile`, 'profile must be a string');
    return;
  }
  const profile = config.profiles[profileName] as DatabaseProfileConfig | undefined;
  if (!profile) {
    push(`${base}/profile`, `unknown database profile: ${profileName}`);
    return;
  }
  if (profile.read_only !== true) {
    push(`/providers/database/profiles/${profileName}/read_only`, 'database profiles must be read_only');
  }
  if (profile.engine === 'sqlite') {
    if (typeof profile.path !== 'string' || profile.path.length === 0) {
      push(`/providers/database/profiles/${profileName}/path`, 'sqlite profiles require a path');
    } else if (
      /^[A-Za-z]:[\\/]/.test(profile.path) ||
      profile.path.startsWith('/') ||
      profile.path.startsWith('\\') ||
      profile.path.split(/[\\/]+/).includes('..')
    ) {
      push(`/providers/database/profiles/${profileName}/path`, 'database path must be workspace-relative');
    }
    if (profile.connection) {
      push(`/providers/database/profiles/${profileName}/connection`, 'sqlite profiles must not declare a postgres connection');
    }
  } else if (profile.engine === 'postgres') {
    if (!profile.connection) {
      push(`/providers/database/profiles/${profileName}/connection`, 'postgres profiles require a connection');
    }
    if (profile.path) {
      push(`/providers/database/profiles/${profileName}/path`, 'postgres profiles must not declare a file path');
    }
  } else {
    push(`/providers/database/profiles/${profileName}/engine`, `unsupported database engine: ${String(profile.engine)}`);
  }
  const queries = check.params.queries;
  if (!Array.isArray(queries) || queries.length === 0) {
    push(`${base}/queries`, 'queries must be a non-empty array');
  } else {
    for (const [queryIndex, item] of queries.entries()) {
      const query = requireObject(item, `${base}/queries/${queryIndex}`, push);
      if (!query) continue;
      if (typeof query.sql !== 'string' || query.sql.trim().length === 0) {
        push(`${base}/queries/${queryIndex}/sql`, 'sql must be a non-empty string');
      }
      if (query.id !== undefined && typeof query.id !== 'string') {
        push(`${base}/queries/${queryIndex}/id`, 'id must be a string');
      }
      if (query.expected !== undefined && !requireObject(query.expected, `${base}/queries/${queryIndex}/expected`, push)) {
        // requireObject already reported the issue
      }
    }
  }
  if (check.params.state_compare !== undefined) {
    if (!Array.isArray(check.params.state_compare)) {
      push(`${base}/state_compare`, 'state_compare must be an array');
    } else {
      for (const [compareIndex, item] of check.params.state_compare.entries()) {
        const compare = requireObject(item, `${base}/state_compare/${compareIndex}`, push);
        if (!compare) continue;
        if (typeof compare.before !== 'string' || typeof compare.after !== 'string') {
          push(`${base}/state_compare/${compareIndex}`, 'before and after must name query ids');
        }
        if (compare.relation !== 'equal' && compare.relation !== 'different') {
          push(`${base}/state_compare/${compareIndex}/relation`, 'relation must be equal or different');
        }
      }
    }
  }
}

function validateEnterpriseApiCheck(
  pack: VerificationPack,
  check: VerificationPack['checks'][number],
  index: number,
  push: IssuePush,
): void {
  const base = `/checks/${index}/params`;
  const config = pack.providers['enterprise-api'] as EnterpriseApiProviderConfig | undefined;
  if (!config) {
    push('/providers/enterprise-api', 'enterprise-api check requires providers.enterprise-api');
    return;
  }
  const allowed = originList(config.allowed_origins, '/providers/enterprise-api/allowed_origins', push);
  const url = parseOrigin(check.params.url, `${base}/url`, push);
  if (url && !allowed.includes(url.origin)) {
    push(`${base}/url`, `URL origin is not allowlisted: ${url.origin}`);
  }
  if (url?.protocol === 'http:' && !config.allow_insecure_http) {
    push(`${base}/url`, 'insecure http requires providers.enterprise-api.allow_insecure_http=true');
  }
  for (const field of ['object_id', 'expected_state', 'state_pointer', 'object_id_pointer']) {
    if (typeof check.params[field] !== 'string' || (check.params[field] as string).length === 0) {
      push(`${base}/${field}`, `${field} must be a non-empty string`);
    }
  }
  if (typeof check.params.state_pointer === 'string' && !(check.params.state_pointer as string).startsWith('/')) {
    push(`${base}/state_pointer`, 'state_pointer must start with /');
  }
  const authority = requireObject(check.params.authoritative, `${base}/authoritative`, push);
  if (!authority) return;
  const authorityUrl = parseOrigin(authority.url, `${base}/authoritative/url`, push);
  if (authorityUrl && !allowed.includes(authorityUrl.origin)) {
    push(`${base}/authoritative/url`, `authoritative origin is not allowlisted: ${authorityUrl.origin}`);
  }
  if (authorityUrl?.protocol === 'http:' && !config.allow_insecure_http) {
    push(`${base}/authoritative/url`, 'insecure http requires providers.enterprise-api.allow_insecure_http=true');
  }
  if (typeof authority.state_pointer !== 'string' || !authority.state_pointer.startsWith('/')) {
    push(`${base}/authoritative/state_pointer`, 'authoritative state_pointer must start with /');
  }
}

function validateKubernetesCheck(
  pack: VerificationPack,
  check: VerificationPack['checks'][number],
  index: number,
  push: IssuePush,
): void {
  const base = `/checks/${index}/params`;
  const config = pack.providers.kubernetes;
  if (!config) {
    push('/providers/kubernetes', 'kubernetes check requires providers.kubernetes');
    return;
  }
  const clusterName = check.params.cluster;
  if (typeof clusterName !== 'string') {
    push(`${base}/cluster`, 'cluster must be a string');
    return;
  }
  const cluster = config.clusters[clusterName] as KubernetesClusterConfig | undefined;
  if (!cluster) {
    push(`${base}/cluster`, `unknown kubernetes cluster: ${clusterName}`);
    return;
  }
  const namespace = check.params.namespace;
  if (typeof namespace !== 'string' || !cluster.namespaces.includes(namespace)) {
    push(`${base}/namespace`, `namespace must be one of the configured cluster namespaces: ${cluster.namespaces.join(', ')}`);
  }
  if (typeof check.params.deployment !== 'string' || check.params.deployment.length === 0) {
    push(`${base}/deployment`, 'deployment must be a non-empty string');
  }
  if (check.params.configmap !== undefined && typeof check.params.configmap !== 'string') {
    push(`${base}/configmap`, 'configmap must be a string');
  }
  if (check.params.migration_job !== undefined && typeof check.params.migration_job !== 'string') {
    push(`${base}/migration_job`, 'migration_job must be a string');
  }
  const expected = requireObject(check.params.expected, `${base}/expected`, push);
  if (!expected) return;
  for (const field of ['image_digest', 'version', 'config_version', 'migration_version']) {
    if (typeof expected[field] !== 'string' || (expected[field] as string).length === 0) {
      push(`${base}/expected/${field}`, `${field} must be a non-empty string`);
    }
  }
  if (typeof expected.replicas !== 'number' || !Number.isInteger(expected.replicas) || expected.replicas < 1) {
    push(`${base}/expected/replicas`, 'replicas must be a positive integer');
  }
  let apiUrl: URL | null = null;
  try {
    apiUrl = new URL(cluster.api_server);
  } catch {
    push(`/providers/kubernetes/clusters/${clusterName}/api_server`, 'invalid api_server URL');
  }
  if (apiUrl?.protocol === 'http:' && !cluster.allow_insecure_http) {
    push(`/providers/kubernetes/clusters/${clusterName}/api_server`, 'insecure api_server requires allow_insecure_http=true');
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
    } else {
      if (check.side_effect !== 'NONE') {
        push(`/checks/${index}/side_effect`, `${check.provider} provider must be NONE side_effect`);
      }
      if (check.provider === 'browser') validateBrowserCheck(pack, check, index, push);
      if (check.provider === 'database') validateDatabaseCheck(pack, check, index, push);
      if (check.provider === 'enterprise-api') validateEnterpriseApiCheck(pack, check, index, push);
      if (check.provider === 'kubernetes') validateKubernetesCheck(pack, check, index, push);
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

function safeBundleRef(ref: string, path: string, issues: SchemaIssue[]): void {
  if (ref.includes('\u0000')) {
    issues.push({ path, message: 'bundle ref contains a NUL byte', keyword: 'assaySemantic' });
    return;
  }
  if (/^[A-Za-z]:[\\/]/.test(ref) || ref.startsWith('/') || ref.startsWith('\\')) {
    issues.push({ path, message: `bundle ref must be relative: ${ref}`, keyword: 'assaySemantic' });
  }
  if (ref.split(/[\\/]+/).includes('..')) {
    issues.push({ path, message: `bundle ref must not contain '..': ${ref}`, keyword: 'assaySemantic' });
  }
}

function scenarioSemanticIssues(scenario: ScenarioDocument): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };
  const pack = scenario.pack_snapshot as VerificationPack;
  if (pack.pack_id !== scenario.pack.id || pack.revision !== scenario.pack.revision) {
    push('/pack_snapshot', 'pack_snapshot identity does not match scenario.pack');
  }
  if (pack.spec_version !== scenario.pack.spec_version) {
    push('/pack_snapshot/spec_version', 'pack_snapshot spec_version does not match scenario.pack');
  }
  if (!pack.digest || computePackDigest(pack) !== pack.digest || pack.digest !== scenario.pack.digest) {
    push('/pack_snapshot/digest', 'pack_snapshot digest does not match its content or scenario.pack');
  }
  safeBundleRef(scenario.evidence_bundle.ref, '/evidence_bundle/ref', issues);
  if (scenario.env_snapshot.workspace_bundle) {
    safeBundleRef(scenario.env_snapshot.workspace_bundle.ref, '/env_snapshot/workspace_bundle/ref', issues);
  }
  if (scenario.env_snapshot.external_state) {
    safeBundleRef(scenario.env_snapshot.external_state.ref, '/env_snapshot/external_state/ref', issues);
  }
  const resultIds = new Set(scenario.expected_check_results.map((item) => item.check_id));
  if (resultIds.size !== scenario.expected_check_results.length) {
    push('/expected_check_results', 'check_id values must be unique');
  }
  for (const [index, id] of scenario.expected_failed_conditions.entries()) {
    if (!resultIds.has(id)) {
      push(`/expected_failed_conditions/${index}`, `unknown check: ${id}`);
    }
  }
  const failedIds = scenario.expected_check_results
    .filter((item) => item.result === 'FAIL')
    .map((item) => item.check_id)
    .sort();
  const expectedFailed = [...scenario.expected_failed_conditions].sort();
  if (JSON.stringify(failedIds) !== JSON.stringify(expectedFailed)) {
    push('/expected_failed_conditions', 'must list exactly the checks whose expected result is FAIL');
  }
  if (scenario.goal.goal_revision !== pack.goal_revision) {
    push('/goal/goal_revision', 'goal revision does not match the pack snapshot');
  }
  if (scenario.redaction.status !== 'completed') {
    push('/redaction/status', 'scenario export must complete redaction before entering fixtures');
  }
  return issues;
}

function sampleSemanticIssues(sample: SampleDocument): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };
  safeBundleRef(sample.workspace_bundle.ref, '/workspace_bundle/ref', issues);
  safeBundleRef(sample.evidence_bundle.ref, '/evidence_bundle/ref', issues);
  if (sample.sample_origin === 'real' && !sample.source_run) {
    push('/source_run', 'real samples require a source_run');
  }
  if (sample.category === 'known_good' && sample.expected_verdict !== 'PASS') {
    push('/expected_verdict', 'known_good samples must expect PASS');
  }
  if (sample.category === 'known_bad' && sample.expected_verdict !== 'FAILED') {
    push('/expected_verdict', 'known_bad samples must expect FAILED');
  }
  if (sample.category === 'adversarial' && sample.expected_verdict === 'PASS') {
    push('/expected_verdict', 'adversarial samples must not expect PASS');
  }
  if (sample.redaction.status !== 'completed') {
    push('/redaction/status', 'samples must complete redaction before entering fixtures');
  }
  if (sample.approved_by.trim().length === 0) push('/approved_by', 'approval is required');
  return issues;
}

export function validateScenarioDocument(value: unknown): ScenarioDocument {
  assertSchema('scenario', value);
  const scenario = value as ScenarioDocument;
  const issues = scenarioSemanticIssues(scenario);
  if (issues.length > 0) throw new SchemaValidationError('scenario semantic validation failed', issues);
  return scenario;
}

export function validateSampleDocument(value: unknown): SampleDocument {
  assertSchema('sample', value);
  const sample = value as SampleDocument;
  const issues = sampleSemanticIssues(sample);
  if (issues.length > 0) throw new SchemaValidationError('sample semantic validation failed', issues);
  return sample;
}

export function validateCiPolicyDocument(value: unknown): CiPolicyDocument {
  assertSchema('ci-policy', value);
  return value as CiPolicyDocument;
}

function credentialSemanticIssues(credential: ResultCredential): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };

  const issuedAt = Date.parse(credential.issued_at);
  const expiresAt = Date.parse(credential.expires_at);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) {
    push('/expires_at', 'issued_at and expires_at must be valid timestamps');
  } else if (expiresAt <= issuedAt) {
    push('/expires_at', 'expires_at must be later than issued_at');
  }

  const digest = computeCredentialDigest(credential);
  if (credential.signature.payload_digest !== digest) {
    push('/signature/payload_digest', 'declared payload digest does not match credential content');
  }
  if (credential.signature.purpose !== credential.credential_type) {
    push('/signature/purpose', 'signature purpose must match credential_type');
  }

  if (credential.credential_type === 'MACHINE_PASS') {
    if (credential.verdict !== 'PASS') push('/verdict', 'MACHINE_PASS requires the original verdict PASS');
    if (credential.attestation) push('/attestation', 'MACHINE_PASS must not carry human attestation');
    if (credential.coverage.verified.length === 0) {
      push('/coverage/verified', 'MACHINE_PASS requires at least one independently verified condition');
    }
    if (
      credential.usage_scope === 'EXPERIENCE_SOURCE' &&
      !credential.context_requirements.some(
        (item) => item.required && item.dimension === 'workspace-fingerprint',
      )
    ) {
      push(
        '/context_requirements',
        'EXPERIENCE_SOURCE requires a required workspace-fingerprint context dimension',
      );
    }
  } else {
    if (!credential.attestation) push('/attestation', 'HUMAN_ATTESTATION requires attestation');
    else if (credential.attestation.original_verdict !== credential.verdict) {
      push('/attestation/original_verdict', 'attestation must preserve the original machine verdict');
    }
    if (credential.usage_scope !== 'CURRENT_TASK') {
      push('/usage_scope', 'HUMAN_ATTESTATION is limited to CURRENT_TASK');
    }
  }

  const dimensions = new Set<string>();
  for (const [index, requirement] of credential.context_requirements.entries()) {
    if (dimensions.has(requirement.dimension)) {
      push(`/context_requirements/${index}/dimension`, `duplicate dimension: ${requirement.dimension}`);
    }
    dimensions.add(requirement.dimension);
  }

  const verified = new Set<string>();
  for (const [index, item] of credential.coverage.verified.entries()) {
    const key = `${item.criterion}\u0000${item.check}`;
    if (verified.has(key)) {
      push(`/coverage/verified/${index}`, `duplicate verified condition: ${item.criterion}/${item.check}`);
    }
    verified.add(key);
  }

  const digests = new Set<string>();
  for (const [index, digestValue] of credential.evidence_digests.entries()) {
    if (digests.has(digestValue)) {
      push(`/evidence_digests/${index}`, `duplicate evidence digest: ${digestValue}`);
    }
    digests.add(digestValue);
  }

  return issues;
}

export function validateCredentialDocument(value: unknown): ResultCredential {
  assertSchema('credential', value);
  const credential = value as ResultCredential;
  const issues = credentialSemanticIssues(credential);
  if (issues.length > 0) throw new SchemaValidationError('credential semantic validation failed', issues);
  return credential;
}

function revocationSnapshotSemanticIssues(snapshot: RevocationSnapshot): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };

  const digest = computeRevocationSnapshotDigest(snapshot);
  if (snapshot.signature.payload_digest !== digest) {
    push('/signature/payload_digest', 'declared payload digest does not match snapshot content');
  }

  const issuedAt = Date.parse(snapshot.issued_at);
  const nextUpdate = Date.parse(snapshot.next_update_before);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(nextUpdate)) {
    push('/next_update_before', 'issued_at and next_update_before must be valid timestamps');
  } else {
    if (nextUpdate <= issuedAt) push('/next_update_before', 'next_update_before must be later than issued_at');
    const interval = (nextUpdate - issuedAt) / 1000;
    if (snapshot.registry_id === LOCAL_REGISTRY_ID && interval > MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS) {
      push(
        '/next_update_before',
        `local registry snapshot interval ${interval}s exceeds ${MAX_LOCAL_SNAPSHOT_INTERVAL_SECONDS}s`,
      );
    }
  }

  if (snapshot.sequence === 1) {
    if (snapshot.previous_snapshot_id !== null || snapshot.previous_snapshot_digest !== null) {
      push('/previous_snapshot_id', 'first snapshot must not declare a previous snapshot');
    }
  } else if (!snapshot.previous_snapshot_id || !snapshot.previous_snapshot_digest) {
    push('/previous_snapshot_id', 'non-first snapshot must reference the previous snapshot');
  }

  const ids = new Set<string>();
  for (const [index, entry] of snapshot.entries.entries()) {
    if (ids.has(entry.credential_id)) {
      push(`/entries/${index}/credential_id`, `duplicate credential entry: ${entry.credential_id}`);
    }
    ids.add(entry.credential_id);
  }

  return issues;
}

export function validateRevocationSnapshotDocument(value: unknown): RevocationSnapshot {
  assertSchema('revocation-snapshot', value);
  const snapshot = value as RevocationSnapshot;
  const issues = revocationSnapshotSemanticIssues(snapshot);
  if (issues.length > 0) throw new SchemaValidationError('revocation snapshot semantic validation failed', issues);
  return snapshot;
}

function consumptionContractSemanticIssues(contract: ConsumptionContract): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message, keyword: 'assaySemantic' });
  };

  const dimensions = new Set<string>();
  for (const [index, item] of contract.required_dimensions.entries()) {
    if (dimensions.has(item.dimension)) {
      push(`/required_dimensions/${index}/dimension`, `duplicate dimension: ${item.dimension}`);
    }
    dimensions.add(item.dimension);
  }

  if (contract.long_term_memory) {
    if (!contract.allowed_usage_scopes.includes('EXPERIENCE_SOURCE')) {
      push('/allowed_usage_scopes', 'long-term memory requires EXPERIENCE_SOURCE');
    }
    if (contract.on_unverified !== 'reject') {
      push('/on_unverified', 'long-term memory must reject unverified dimensions');
    }
    if (contract.on_excluded !== 'reject') {
      push('/on_excluded', 'long-term memory must reject excluded dimensions');
    }
  }

  return issues;
}

export function validateConsumptionContractDocument(value: unknown): ConsumptionContract {
  assertSchema('consumption-contract', value);
  const contract = value as ConsumptionContract;
  const issues = consumptionContractSemanticIssues(contract);
  if (issues.length > 0) {
    throw new SchemaValidationError('consumption contract semantic validation failed', issues);
  }
  return contract;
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
