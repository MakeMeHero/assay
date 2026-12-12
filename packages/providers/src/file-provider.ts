import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import {
  canonicalJson,
  sha256,
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { isSensitivePath, relativeSubject, resolveWorkspacePath } from './path-safety.js';

const MODES = new Set(['exists', 'sha256', 'text_contains', 'json_field', 'size', 'mtime']);
const READ_MODES = new Set(['sha256', 'text_contains', 'json_field']);

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProviderConfigError(`file check requires params.${key} as a non-empty string`);
  }
  return value;
}

function isoTimestamp(value: unknown, key: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new ProviderConfigError(`params.${key} must be an ISO timestamp`);
  }
  return value;
}

function evaluateJsonPointer(document: unknown, pointer: string): { found: boolean; value: unknown } {
  if (pointer === '') return { found: true, value: document };
  if (!pointer.startsWith('/')) throw new ProviderConfigError('json pointer must be empty or start with /');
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

async function hashFile(file: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.once('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('end', () => resolve(`sha256:${hash.digest('hex')}`));
  });
}

export class FileProvider implements EvidenceProvider {
  readonly name = 'file' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: ['file existence', 'sha256', 'text content', 'JSON fields', 'byte size', 'mtime'],
      operations: [...MODES],
      required_permissions: ['read access under allowed_roots'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no automatic retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'paths are realpath-resolved before containment checks',
        'sensitive filenames are denied unless params.allow_sensitive is true',
        'only sha256/text/json reads are byte-capped; mtime is not a freshness proof',
      ],
    };
  }

  async validate(check: Check, ctx: Pick<ProviderContext, 'workspace' | 'allowed_roots' | 'pack'>): Promise<void> {
    const mode = check.params.mode;
    if (typeof mode !== 'string' || !MODES.has(mode)) {
      throw new ProviderConfigError(`file check mode must be one of: ${[...MODES].join(', ')}`);
    }
    requireString(check.params, 'path');
    if (mode === 'sha256') {
      const expected = requireString(check.params, 'expected');
      if (!/^sha256:[a-f0-9]{64}$/.test(expected)) {
        throw new ProviderConfigError('params.expected must be a sha256:<64 hex> digest');
      }
    }
    if (mode === 'text_contains') requireString(check.params, 'contains');
    if (mode === 'json_field') {
      const pointer = requireString(check.params, 'pointer');
      if (pointer !== '' && !pointer.startsWith('/')) {
        throw new ProviderConfigError('params.pointer must be empty or start with /');
      }
      if (!Object.prototype.hasOwnProperty.call(check.params, 'expected')) {
        throw new ProviderConfigError('json_field check requires params.expected');
      }
    }
    if (mode === 'size') {
      const hasExpected = typeof check.params.expected_bytes === 'number';
      const hasMin = typeof check.params.min_bytes === 'number';
      const hasMax = typeof check.params.max_bytes === 'number';
      if (!hasExpected && !hasMin && !hasMax) {
        throw new ProviderConfigError('size check requires expected_bytes or min_bytes/max_bytes');
      }
    }
    if (mode === 'mtime') {
      const newerThan = isoTimestamp(check.params.newer_than, 'newer_than');
      const maxAge = check.params.max_age_seconds;
      if (!newerThan && typeof maxAge !== 'number') {
        throw new ProviderConfigError('mtime check requires newer_than or max_age_seconds');
      }
    }
    if (check.params.exists !== undefined && typeof check.params.exists !== 'boolean') {
      throw new ProviderConfigError('params.exists must be boolean');
    }
    if (check.params.allow_sensitive !== undefined && typeof check.params.allow_sensitive !== 'boolean') {
      throw new ProviderConfigError('params.allow_sensitive must be boolean');
    }
    await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, check.params.path as string, { mustExist: false });
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const mode = check.params.mode as string;
    const requested = check.params.path as string;
    const maxFileBytes = ctx.pack.providers.file?.max_file_bytes ?? 1048576;
    const allowSensitive = check.params.allow_sensitive === true;

    let file: string;
    try {
      file = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, requested, { mustExist: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        file = await resolveWorkspacePath(ctx.workspace, ctx.allowed_roots, requested, { mustExist: false });
        return this.observationResult(check, ctx, file, requested, mode, {
          found: false,
          reason: `file does not exist: ${requested}`,
          result: mode === 'exists' && check.params.exists === false ? 'PASS' : 'FAIL',
        });
      }
      throw error;
    }

    if (isSensitivePath(file) && !allowSensitive && mode !== 'exists') {
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        reason: `sensitive file denied: ${pathBasename(file)}`,
        result: 'UNKNOWN',
        execution_status: 'PERMISSION_DENIED',
        collection_error: {
          code: 'SENSITIVE_PATH_DENIED',
          message: `sensitive file requires params.allow_sensitive: ${requested}`,
        },
      });
    }

    const info = await stat(file);

    if (mode === 'exists') {
      const expected = check.params.exists !== false;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { exists: true, type: info.isDirectory() ? 'directory' : 'file', size: info.size },
        reason: expected ? 'file exists' : 'file exists but was expected to be absent',
        result: expected ? 'PASS' : 'FAIL',
      });
    }

    if (mode === 'size') {
      const expectedBytes = check.params.expected_bytes;
      const minBytes = check.params.min_bytes;
      const maxBytes = check.params.max_bytes;
      let ok = true;
      if (typeof expectedBytes === 'number' && info.size !== expectedBytes) ok = false;
      if (typeof minBytes === 'number' && info.size < minBytes) ok = false;
      if (typeof maxBytes === 'number' && info.size > maxBytes) ok = false;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { size: info.size, expected_bytes: expectedBytes ?? null, min_bytes: minBytes ?? null, max_bytes: maxBytes ?? null },
        reason: `file size is ${info.size} bytes`,
        result: ok ? 'PASS' : 'FAIL',
      });
    }

    if (mode === 'mtime') {
      const mtimeMs = info.mtimeMs;
      const newerThan = isoTimestamp(check.params.newer_than, 'newer_than');
      const maxAge = check.params.max_age_seconds;
      let ok = true;
      if (newerThan && mtimeMs < Date.parse(newerThan)) ok = false;
      if (typeof maxAge === 'number' && Date.now() - mtimeMs > maxAge * 1000) ok = false;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: {
          mtime: new Date(mtimeMs).toISOString(),
          age_seconds: Math.round((Date.now() - mtimeMs) / 1000),
          newer_than: newerThan,
          max_age_seconds: maxAge ?? null,
          freshness_note: 'mtime is a coarse P0 signal, not strict freshness',
        },
        reason: `file mtime is ${new Date(mtimeMs).toISOString()}`,
        result: ok ? 'PASS' : 'FAIL',
      });
    }

    if (READ_MODES.has(mode) && info.size > maxFileBytes) {
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { size: info.size, max_file_bytes: maxFileBytes },
        reason: `file exceeds max_file_bytes (${info.size} > ${maxFileBytes})`,
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        collection_error: { code: 'FILE_TOO_LARGE', message: `file exceeds read limit: ${requested}` },
      });
    }

    if (mode === 'sha256') {
      const actual = await hashFile(file);
      const expected = check.params.expected as string;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { sha256: actual, expected, size: info.size },
        reason: actual === expected ? 'sha256 matches' : `sha256 mismatch: ${actual}`,
        result: actual === expected ? 'PASS' : 'FAIL',
      });
    }

    if (mode === 'text_contains') {
      const text = await readFile(file, 'utf8');
      const contains = check.params.contains as string;
      const occurrences = contains.length === 0 ? 0 : text.split(contains).length - 1;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { contains, occurrences, size: info.size },
        reason: occurrences > 0 ? `text contains the expected sequence (${occurrences}x)` : 'expected text was not found',
        result: occurrences > 0 ? 'PASS' : 'FAIL',
      });
    }

    const text = await readFile(file, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { parse_error: (error as Error).message, size: info.size },
        reason: 'file is not valid JSON',
        result: 'FAIL',
        collection_error: { code: 'JSON_PARSE_ERROR', message: (error as Error).message },
      });
    }
    const pointer = check.params.pointer as string;
    const expected = check.params.expected;
    const resolved = evaluateJsonPointer(parsed, pointer);
    const matches =
      resolved.found && canonicalJson(resolved.value) === canonicalJson(expected);
    const valueText = canonicalJson(resolved.value);
    return this.observationResult(check, ctx, file, requested, mode, {
      found: true,
      payload: {
        pointer,
        found: resolved.found,
        value_sha256: sha256(valueText),
        expected_sha256: sha256(canonicalJson(expected)),
      },
      reason: matches ? 'JSON field matches' : `JSON field mismatch at ${pointer}`,
      result: matches ? 'PASS' : 'FAIL',
      redacted: true,
    });
  }

  private observationResult(
    check: Check,
    ctx: ProviderContext,
    file: string,
    requested: string,
    mode: string,
    input: {
      found: boolean;
      reason: string;
      result: CheckOutput['result'];
      execution_status?: CheckOutput['execution_status'];
      payload?: Record<string, unknown>;
      collection_error?: { code: string; message: string } | null;
      redacted?: boolean;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-file-provider',
      subject: relativeSubject(ctx.workspace, file),
      observed_at: ctx.now(),
      collection_method: `file_${mode}`,
      provenance: 'LOCAL_OBSERVED',
      workspace_fingerprint: null,
      payload: {
        mode,
        requested_path: requested,
        resolved_path: relativeSubject(ctx.workspace, file),
        found: input.found,
        ...(input.payload ?? {}),
      },
      independently_observed: true,
      self_reported: false,
      redaction_status: input.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return {
      result: input.result,
      execution_status: input.execution_status ?? 'COMPLETED',
      reason: input.reason,
      observations: [observation],
    };
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'local filesystem provider; reads are bounded by pack config' };
  }
}

function pathBasename(file: string): string {
  return file.split(/[\\/]/).at(-1) ?? file;
}
