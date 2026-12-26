import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  canonicalJson,
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { redactText } from './redact.js';

interface HttpResult {
  status: number;
  finalUrl: string;
  body: string;
  bodyBytes: number;
  bodyTruncated: boolean;
  contentType: string | null;
  durationMs: number;
  redirects: string[];
}

export function normalizeOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error('origin must not include a path, query or fragment');
    }
    return url.origin;
  } catch (error) {
    throw new ProviderConfigError(`invalid allowed origin ${value}: ${(error as Error).message}`);
  }
}

export function isPrivateAddress(address: string): boolean {
  const value = address.toLowerCase().split('%')[0] ?? address;
  if (isIP(value) === 4) {
    const octets = value.split('.').map(Number);
    const [a = 0, b = 0] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(value) === 6) {
    if (value === '::' || value === '::1') return true;
    if (value.startsWith('::ffff:')) return isPrivateAddress(value.slice('::ffff:'.length));
    if (value.startsWith('fc') || value.startsWith('fd')) return true;
    if (value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return true;
}

export type LookupAddressesFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

/** Check URL target is not private by resolving hostnames via DNS (unlike isPrivateAddress on raw strings). */
export async function assertNotPrivateUrl(
  target: URL,
  allowPrivate: boolean,
  label = 'address',
  lookupImpl: LookupAddressesFn = lookup,
): Promise<void> {
  if (allowPrivate) return;
  const bareHost = target.hostname.replace(/^\[|\]$/g, '');
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    throw new ProviderPermissionError(`private ${label} blocked: ${bareHost}`);
  }
  const literalVersion = isIP(bareHost);
  const addresses =
    literalVersion !== 0
      ? [{ address: bareHost, family: literalVersion }]
      : await lookupImpl(bareHost, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error(`DNS returned no addresses for ${bareHost}`);
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new ProviderPermissionError(`private ${label} blocked for ${bareHost}: ${entry.address}`);
    }
  }
}

export function sanitizeUrl(url: URL): { value: string; redacted: boolean } {
  const copy = new URL(url.toString());
  copy.username = '';
  copy.password = '';
  copy.hash = '';
  let redacted = false;
  if (copy.search) {
    for (const key of [...copy.searchParams.keys()]) {
      copy.searchParams.set(key, '<redacted>');
      redacted = true;
    }
  }
  return { value: copy.toString(), redacted };
}

export function evaluatePointer(document: unknown, pointer: string): { found: boolean; value: unknown } {
  if (pointer === '') return { found: true, value: document };
  let current = document;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(token)) return { found: false, value: null };
      const index = Number(token);
      if (index >= current.length) return { found: false, value: null };
      current = current[index];
    } else if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, token)) {
      current = (current as Record<string, unknown>)[token];
    } else {
      return { found: false, value: null };
    }
  }
  return { found: true, value: current };
}

async function readCapped(response: Response, limit: number): Promise<{
  text: string;
  bytes: number;
  truncated: boolean;
}> {
  if (!response.body) return { text: '', bytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.length > limit) {
      const remaining = limit - bytes;
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      bytes = limit;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    bytes += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

export class HttpProvider implements EvidenceProvider {
  readonly name = 'http' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: ['HTTP status', 'JSON Pointer value', 'text match', 'response time', 'response size'],
      operations: ['GET', 'HEAD'],
      required_permissions: ['network access to explicitly allowlisted origins'],
      read_only: true,
      network_access: true,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no retry',
      evidence_provenance: ['EXTERNAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'origin allowlist and private-address blocking are enforced before fetch',
        'redirect targets are re-validated',
        'DNS is resolved before fetch but is not a hard anti-rebinding boundary',
        'response bodies are not stored; only digests and derived values',
        'no credentials, cookies or authentication headers are used',
      ],
    };
  }

  validate(check: Check, ctx: Pick<ProviderContext, 'pack'>): void {
    const urlValue = check.params.url;
    if (typeof urlValue !== 'string') throw new ProviderConfigError('http check requires params.url');
    const url = new URL(urlValue);
    if (url.username || url.password) throw new ProviderConfigError('URL must not contain credentials');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ProviderConfigError('URL must use http or https');
    }
    const http = ctx.pack.providers.http;
    if (!http) throw new ProviderConfigError('pack has no http provider configuration');
    const allowed = http.allowed_origins.map(normalizeOrigin);
    if (!allowed.includes(url.origin)) {
      throw new ProviderConfigError(`URL origin is not allowlisted: ${url.origin}`);
    }
    if (url.protocol === 'http:' && !http.allow_insecure_http) {
      throw new ProviderConfigError('insecure http requires providers.http.allow_insecure_http=true');
    }
    const method = check.params.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') throw new ProviderConfigError('method must be GET or HEAD');
    const expectedStatus = check.params.expected_status;
    if (expectedStatus !== undefined) {
      const values = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
      if (values.some((value) => !Number.isInteger(value) || value < 100 || value > 599)) {
        throw new ProviderConfigError('expected_status must contain HTTP status codes');
      }
    }
    if (check.params.json_pointer !== undefined) {
      if (typeof check.params.json_pointer !== 'string') {
        throw new ProviderConfigError('json_pointer must be a string');
      }
      if (check.params.json_pointer !== '' && !check.params.json_pointer.startsWith('/')) {
        throw new ProviderConfigError('json_pointer must be empty or start with /');
      }
    }
    if (check.params.text_contains !== undefined && typeof check.params.text_contains !== 'string') {
      throw new ProviderConfigError('text_contains must be a string');
    }
    if (
      expectedStatus === undefined &&
      check.params.json_pointer === undefined &&
      check.params.text_contains === undefined
    ) {
      throw new ProviderConfigError('http check needs expected_status, json_pointer or text_contains');
    }
    if (
      check.params.max_response_bytes !== undefined &&
      (typeof check.params.max_response_bytes !== 'number' || check.params.max_response_bytes < 1)
    ) {
      throw new ProviderConfigError('max_response_bytes must be positive');
    }
  }

  private async request(
    check: Check,
    ctx: ProviderContext,
    initial: URL,
    allowed: string[],
    allowPrivate: boolean,
  ): Promise<HttpResult> {
    const maxRedirects = ctx.pack.providers.http?.max_redirects ?? 3;
    const maxBytes = Math.min(
      check.params.max_response_bytes as number | undefined ?? ctx.pack.providers.http?.max_response_bytes ?? 1048576,
      ctx.pack.providers.http?.max_response_bytes ?? 1048576,
    );
    const method = (check.params.method as string | undefined) ?? 'GET';
    const started = Date.now();
    let current = initial;
    const redirects: string[] = [];

    for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
      if (!allowed.includes(current.origin)) {
        throw new ProviderPermissionError(`redirect escaped allowlist: ${current.origin}`);
      }
      if (current.protocol !== 'https:' && current.protocol !== 'http:') {
        throw new ProviderPermissionError(`unsupported protocol: ${current.protocol}`);
      }
      if (current.protocol === 'http:' && !ctx.pack.providers.http?.allow_insecure_http) {
        throw new ProviderPermissionError(`insecure redirect blocked: ${current.origin}`);
      }
      if (current.username || current.password) {
        throw new ProviderPermissionError('redirect URL contained credentials');
      }
      if (!allowPrivate) {
        const addresses = await lookup(current.hostname, { all: true, verbatim: true });
        if (addresses.length === 0) throw new Error(`DNS returned no addresses for ${current.hostname}`);
        for (const entry of addresses) {
          if (isPrivateAddress(entry.address)) {
            throw new ProviderPermissionError(`private address blocked for ${current.hostname}: ${entry.address}`);
          }
        }
      }

      const response = await fetch(current, {
        method,
        redirect: 'manual',
        signal: ctx.signal,
        headers: {
          accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
          'user-agent': 'assay/0.1.0',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${response.status} redirect has no Location header`);
        }
        if (redirect === maxRedirects) throw new Error(`too many redirects (max ${maxRedirects})`);
        current = new URL(location, current);
        const sanitized = sanitizeUrl(current).value;
        redirects.push(sanitized);
        continue;
      }

      const body = method === 'HEAD'
        ? { text: '', bytes: 0, truncated: false }
        : await readCapped(response, maxBytes);
      return {
        status: response.status,
        finalUrl: current.toString(),
        body: body.text,
        bodyBytes: body.bytes,
        bodyTruncated: body.truncated,
        contentType: response.headers.get('content-type'),
        durationMs: Date.now() - started,
        redirects,
      };
    }
    throw new Error('redirect loop did not terminate');
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const http = ctx.pack.providers.http;
    if (!http) throw new ProviderConfigError('pack has no http provider configuration');
    const allowed = http.allowed_origins.map(normalizeOrigin);
    const initial = new URL(check.params.url as string);
    let result: HttpResult;
    try {
      result = await this.request(check, ctx, initial, allowed, http.allow_private === true);
    } catch (error) {
      const message = (error as Error).message;
      const permission = error instanceof ProviderPermissionError;
      const timedOut =
        (error as Error).name === 'AbortError' ||
        (error as Error).name === 'TimeoutError' ||
        /abort|timeout/i.test(message);
      const status = permission ? 'PERMISSION_DENIED' : timedOut ? 'TIMED_OUT' : 'PROVIDER_ERROR';
      const code = permission ? 'SSRF_BLOCKED' : timedOut ? 'TIMED_OUT' : 'HTTP_ERROR';
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: status,
        reason: `http observation failed: ${message}`,
        collection_error: { code, message },
        payload: {
          request_method: (check.params.method as string | undefined) ?? 'GET',
          url: sanitizeUrl(initial).value,
          error: message,
          redirects: [],
        },
        redacted: true,
      });
    }

    const expectedStatus = check.params.expected_status;
    const statusValues = expectedStatus === undefined
      ? null
      : (Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus]) as number[];
    const checks: Array<{ name: string; pass: boolean; detail: unknown }> = [];
    if (statusValues) {
      checks.push({
        name: 'expected_status',
        pass: statusValues.includes(result.status),
        detail: { expected: statusValues, actual: result.status },
      });
    }

    let parsedJson: unknown = undefined;
    let jsonError: string | null = null;
    const pointer = check.params.json_pointer;
    if (typeof pointer === 'string') {
      try {
        parsedJson = JSON.parse(result.body) as unknown;
      } catch (error) {
        jsonError = (error as Error).message;
      }
      if (jsonError) {
        checks.push({ name: 'json_pointer', pass: false, detail: { pointer, error: jsonError } });
      } else {
        const resolved = evaluatePointer(parsedJson, pointer);
        const hasExpected = Object.prototype.hasOwnProperty.call(check.params, 'json_expected');
        const matches =
          resolved.found &&
          (!hasExpected || canonicalJson(resolved.value) === canonicalJson(check.params.json_expected));
        const valueText = canonicalJson(resolved.value);
        checks.push({
          name: 'json_pointer',
          pass: matches,
          detail: {
            pointer,
            found: resolved.found,
            value_sha256: `sha256:${createHash('sha256').update(valueText).digest('hex')}`,
            value_preview: redactText(valueText.slice(0, 120)).text,
            expected_sha256: hasExpected
              ? `sha256:${createHash('sha256').update(canonicalJson(check.params.json_expected)).digest('hex')}`
              : null,
          },
        });
      }
    }

    if (typeof check.params.text_contains === 'string') {
      const occurrences = result.body.split(check.params.text_contains).length - 1;
      checks.push({
        name: 'text_contains',
        pass: occurrences > 0,
        detail: { contains: check.params.text_contains, occurrences },
      });
    }

    const passed = checks.every((item) => item.pass);
    const sanitized = sanitizeUrl(new URL(result.finalUrl));
    return this.output(ctx, check, {
      result: passed ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: passed ? 'all HTTP assertions passed' : 'one or more HTTP assertions failed',
      payload: {
        request_method: (check.params.method as string | undefined) ?? 'GET',
        url: sanitized.value,
        final_url: sanitized.value,
        status: result.status,
        duration_ms: result.durationMs,
        content_type: result.contentType,
        body_bytes: result.bodyBytes,
        body_truncated: result.bodyTruncated,
        body_sha256: `sha256:${createHash('sha256').update(result.body).digest('hex')}`,
        redirects: result.redirects,
        assertions: checks,
        credentials_used: false,
        cookies_used: false,
      },
      redacted: true,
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
      redacted?: boolean;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-http-provider',
      subject: (() => {
        try {
          return new URL(check.params.url as string).origin;
        } catch {
          return 'http';
        }
      })(),
      observed_at: ctx.now(),
      collection_method: `http_${String(check.params.method ?? 'GET').toLowerCase()}`,
      provenance: 'EXTERNAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: input.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return {
      result: input.result,
      execution_status: input.execution_status,
      reason: input.reason,
      observations: [observation],
    };
  }

  async health(): Promise<ProviderHealth> {
    return {
      available: typeof fetch === 'function',
      details: 'fetch available; network access limited to pack allowlist',
    };
  }
}
