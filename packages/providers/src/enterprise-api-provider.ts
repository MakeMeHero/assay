import {
  canonicalJson,
  sha256,
  type Check,
  type CheckOutput,
  type EnterpriseApiProviderConfig,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { evaluatePointer, isPrivateAddress, normalizeOrigin, sanitizeUrl } from './http-provider.js';

interface EnterpriseApiParams {
  url: string;
  object_id: string;
  object_id_pointer: string;
  state_pointer: string;
  expected_state: string;
  version_pointer?: string;
  temporal?: {
    submitted_pointer?: string;
    effective_pointer?: string;
    require_effective_after_submitted?: boolean;
  };
  authoritative: {
    url: string;
    state_pointer: string;
    expected_state: unknown;
    version_pointer?: string;
  };
}

interface FetchResult {
  status: number;
  body: string;
}

async function fetchJson(
  url: string,
  config: EnterpriseApiProviderConfig,
  signal: AbortSignal,
): Promise<FetchResult> {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) throw new ProviderPermissionError('URL must not contain credentials');
  if (!config.allowed_origins.map(normalizeOrigin).includes(parsed.origin)) {
    throw new ProviderPermissionError(`origin is not allowlisted: ${parsed.origin}`);
  }
  if (parsed.protocol === 'http:' && !config.allow_insecure_http) {
    throw new ProviderPermissionError('insecure http is not allowed');
  }
  if (!config.allow_private && (parsed.hostname === 'localhost' || isPrivateAddress(parsed.hostname))) {
    throw new ProviderPermissionError(`private address blocked: ${parsed.hostname}`);
  }
  const tokenEnv = config.auth_token_env;
  const token = tokenEnv ? process.env[tokenEnv] : undefined;
  if (tokenEnv && !token) {
    throw new ProviderConfigError(`environment variable ${tokenEnv} is not set`);
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'assay/0.1.0',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { method: 'GET', redirect: 'error', signal, headers });
  const maxBytes = config.max_response_bytes ?? 1048576;
  const reader = response.body?.getReader();
  if (!reader) return { status: response.status, body: '' };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.length > maxBytes) {
      await reader.cancel();
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
    bytes += value.length;
  }
  return { status: response.status, body: Buffer.concat(chunks).toString('utf8') };
}

function parseJson(body: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

function timeValue(document: unknown, pointer: string | undefined): { found: boolean; value: unknown } {
  if (!pointer) return { found: false, value: null };
  return evaluatePointer(document, pointer);
}

export class EnterpriseApiProvider implements EvidenceProvider {
  readonly name = 'enterprise-api' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: [
        'business object identity',
        'declared business state (submitted vs effective)',
        'temporal ordering of submitted/effective timestamps',
        'authoritative-source cross-validation',
      ],
      operations: ['GET'],
      required_permissions: ['explicit origin allowlist', 'optional read-only bearer token from environment'],
      read_only: true,
      network_access: true,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no retry; redirects are rejected',
      evidence_provenance: ['EXTERNAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'no write methods exist in the provider',
        'response bodies are not persisted; only derived values and status codes',
        'an unreachable authoritative source degrades to UNKNOWN, never PASS',
        'tokens are read from an environment variable and never written to evidence',
      ],
    };
  }

  validate(check: Check, ctx: Pick<ProviderContext, 'pack'>): void {
    const config = ctx.pack.providers['enterprise-api'];
    if (!config) throw new ProviderConfigError('pack has no enterprise-api provider configuration');
    const params = check.params as unknown as EnterpriseApiParams;
    if (typeof params.url !== 'string') throw new ProviderConfigError('enterprise-api check requires params.url');
    const url = new URL(params.url);
    if (url.username || url.password) throw new ProviderConfigError('URL must not contain credentials');
    if (!config.allowed_origins.map(normalizeOrigin).includes(url.origin)) {
      throw new ProviderConfigError(`origin is not allowlisted: ${url.origin}`);
    }
    if (url.protocol === 'http:' && !config.allow_insecure_http) {
      throw new ProviderConfigError('insecure http requires providers.enterprise-api.allow_insecure_http=true');
    }
    for (const field of ['object_id', 'object_id_pointer', 'state_pointer', 'expected_state']) {
      if (typeof (params as unknown as Record<string, unknown>)[field] !== 'string') {
        throw new ProviderConfigError(`enterprise-api check requires params.${field}`);
      }
    }
    if (!params.authoritative || typeof params.authoritative.url !== 'string') {
      throw new ProviderConfigError('enterprise-api check requires params.authoritative.url');
    }
    const authorityUrl = new URL(params.authoritative.url);
    if (!config.allowed_origins.map(normalizeOrigin).includes(authorityUrl.origin)) {
      throw new ProviderConfigError(`authoritative origin is not allowlisted: ${authorityUrl.origin}`);
    }
    if (authorityUrl.protocol === 'http:' && !config.allow_insecure_http) {
      throw new ProviderConfigError('insecure authoritative http is not allowed');
    }
    if (typeof params.authoritative.state_pointer !== 'string' || !params.authoritative.state_pointer.startsWith('/')) {
      throw new ProviderConfigError('authoritative.state_pointer must be a JSON pointer');
    }
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const config = ctx.pack.providers['enterprise-api'] as EnterpriseApiProviderConfig;
    const params = check.params as unknown as EnterpriseApiParams;
    const started = Date.now();
    const failures: string[] = [];
    let primary: Record<string, unknown> | null = null;
    let authority: Record<string, unknown> | null = null;
    let infrastructure: { code: string; message: string } | null = null;

    try {
      const primaryResponse = await fetchJson(params.url, config, ctx.signal);
      primary = { status: primaryResponse.status };
      if (primaryResponse.status === 404) {
        failures.push('OBJECT_NOT_FOUND: primary API returned 404');
      } else if (primaryResponse.status === 401 || primaryResponse.status === 403) {
        infrastructure = { code: 'PERMISSION_DENIED', message: `primary API returned ${primaryResponse.status}` };
      } else if (primaryResponse.status < 200 || primaryResponse.status >= 300) {
        infrastructure = { code: 'PRIMARY_UNAVAILABLE', message: `primary API returned ${primaryResponse.status}` };
      } else {
        const parsed = parseJson(primaryResponse.body);
        if (!parsed.ok) {
          infrastructure = { code: 'INVALID_JSON', message: parsed.error };
        } else {
          const objectId = evaluatePointer(parsed.value, params.object_id_pointer);
          const state = evaluatePointer(parsed.value, params.state_pointer);
          const version = params.version_pointer ? evaluatePointer(parsed.value, params.version_pointer) : null;
          const submitted = timeValue(parsed.value, params.temporal?.submitted_pointer);
          const effective = timeValue(parsed.value, params.temporal?.effective_pointer);
          primary = {
            status: primaryResponse.status,
            object_id_found: objectId.found,
            object_id_matches: objectId.found && objectId.value === params.object_id,
            state_found: state.found,
            state: state.value,
            expected_state: params.expected_state,
            version_found: version?.found ?? false,
            version: version?.value ?? null,
            submitted_at: submitted.found ? submitted.value : null,
            effective_at: effective.found ? effective.value : null,
            body_sha256: sha256(parsed.value),
          };
          if (!objectId.found || objectId.value !== params.object_id) {
            failures.push(`OBJECT_ID_MISMATCH: expected ${params.object_id}, observed ${canonicalJson(objectId.value)}`);
          }
          if (!state.found || state.value !== params.expected_state) {
            failures.push(`STATE_MISMATCH: expected ${params.expected_state}, observed ${canonicalJson(state.value)}`);
          }
          const requireOrder = params.temporal?.require_effective_after_submitted !== false;
          if (requireOrder && params.temporal?.submitted_pointer && params.temporal?.effective_pointer) {
            if (params.expected_state === 'effective') {
              if (!effective.found || typeof effective.value !== 'string') {
                failures.push('TEMPORAL_EFFECTIVE_MISSING: effective state has no effective timestamp');
              } else if (!submitted.found || typeof submitted.value !== 'string') {
                failures.push('TEMPORAL_SUBMITTED_MISSING: effective state has no submitted timestamp');
              } else if (Date.parse(effective.value) <= Date.parse(submitted.value)) {
                failures.push('TEMPORAL_INVALID: effective timestamp is not after submitted timestamp');
              }
            } else if (params.expected_state === 'submitted' && effective.found && effective.value) {
              failures.push('TEMPORAL_CONTRADICTION: state is submitted but an effective timestamp is present');
            } else if (!submitted.found || typeof submitted.value !== 'string') {
              failures.push('TEMPORAL_SUBMITTED_MISSING: submitted state has no submitted timestamp');
            }
          }

          const authorityResponse = await fetchJson(params.authoritative.url, config, ctx.signal);
          authority = { status: authorityResponse.status };
          if (authorityResponse.status === 401 || authorityResponse.status === 403) {
            infrastructure = { code: 'PERMISSION_DENIED', message: `authoritative API returned ${authorityResponse.status}` };
          } else if (authorityResponse.status < 200 || authorityResponse.status >= 300) {
            infrastructure = { code: 'AUTHORITY_UNAVAILABLE', message: `authoritative API returned ${authorityResponse.status}` };
          } else {
            const parsedAuthority = parseJson(authorityResponse.body);
            if (!parsedAuthority.ok) {
              infrastructure = { code: 'INVALID_AUTHORITY_JSON', message: parsedAuthority.error };
            } else {
              const authorityState = evaluatePointer(parsedAuthority.value, params.authoritative.state_pointer);
              const authorityVersion = params.authoritative.version_pointer
                ? evaluatePointer(parsedAuthority.value, params.authoritative.version_pointer)
                : null;
              authority = {
                status: authorityResponse.status,
                state_found: authorityState.found,
                state: authorityState.value,
                expected_state: params.authoritative.expected_state,
                version_found: authorityVersion?.found ?? false,
                version: authorityVersion?.value ?? null,
                body_sha256: sha256(parsedAuthority.value),
              };
              if (!authorityState.found || canonicalJson(authorityState.value) !== canonicalJson(params.authoritative.expected_state)) {
                failures.push(
                  `AUTHORITY_CONTRADICTS: authoritative state ${canonicalJson(authorityState.value)} != ${canonicalJson(params.authoritative.expected_state)}`,
                );
              }
              if (params.version_pointer && params.authoritative.version_pointer) {
                const primaryVersion = evaluatePointer(parsed.value, params.version_pointer);
                const crossVersion = params.authoritative.version_pointer
                  ? evaluatePointer(parsedAuthority.value, params.authoritative.version_pointer)
                  : null;
                if (
                  !primaryVersion.found ||
                  !crossVersion?.found ||
                  canonicalJson(primaryVersion.value) !== canonicalJson(crossVersion.value)
                ) {
                  failures.push('AUTHORITY_VERSION_MISMATCH: primary and authoritative versions differ');
                }
              }
            }
          }
        }
      }
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      infrastructure = {
        code: error instanceof ProviderPermissionError ? 'PERMISSION_DENIED' : 'API_UNAVAILABLE',
        message: (error as Error).message,
      };
    }

    const payload = {
      primary_url: sanitizeUrl(new URL(params.url)).value,
      authoritative_url: sanitizeUrl(new URL(params.authoritative.url)).value,
      primary,
      authoritative: authority,
      assertions: failures,
      credentials_in_evidence: false,
      duration_ms: Date.now() - started,
    };

    if (infrastructure) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: infrastructure.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR',
        reason: `${infrastructure.code}: ${infrastructure.message}`,
        payload,
        collection_error: infrastructure,
      });
    }
    const passed = failures.length === 0;
    return this.output(ctx, check, {
      result: passed ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: passed ? 'business object identity, state and authority agree' : failures.join('; ').slice(0, 2000),
      payload,
    });
  }

  private output(
    ctx: ProviderContext,
    check: Check,
    input: {
      result: CheckOutput['result'];
      execution_status: CheckOutput['execution_status'];
      reason: string;
      payload: Record<string, unknown>;
      collection_error?: { code: string; message: string } | null;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-enterprise-api-provider',
      subject: (() => {
        try {
          return new URL(String(check.params.url)).origin;
        } catch {
          return 'enterprise-api';
        }
      })(),
      observed_at: ctx.now(),
      collection_method: 'enterprise_api_read_only',
      provenance: 'EXTERNAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: 'REDACTED',
      collection_error: input.collection_error ?? null,
    };
    return { result: input.result, execution_status: input.execution_status, reason: input.reason, observations: [observation] };
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'GET-only enterprise API provider; credentials read from env' };
  }
}