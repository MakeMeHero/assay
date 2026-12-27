import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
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
import { ProviderConfigError } from '@assay/runtime';
import { isSensitivePath, relativeSubject, resolveWorkspacePath } from './path-safety.js';

const MODES = new Set(['exists', 'sha256', 'text_contains', 'json_field', 'size', 'mtime']);
// Modes that must hold the whole file in memory. sha256 is streamed and text_contains falls back
// to a streaming search, so neither needs the byte cap.
const READ_MODES = new Set(['text_contains', 'json_field']);
const ENTRY_TYPES = new Set(['file', 'directory']);
// mtime more than a minute ahead of the clock means the timestamp cannot be trusted as freshness evidence.
const MTIME_FUTURE_TOLERANCE_MS = 60_000;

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
  // A timestamp without a timezone means UTC for date-only forms and local time otherwise, so
  // the same value flips meaning between machines; require the author to be explicit.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    throw new ProviderConfigError(`params.${key} must carry an explicit timezone (Z or ±hh:mm)`);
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

/** Integer literals beyond Number.MAX_SAFE_INTEGER, kept as their source text instead of a rounded double. */
const BIG_NUMBER = Symbol('assay.big-number');
interface BigNumber {
  readonly [BIG_NUMBER]: true;
  readonly source: string;
}

type JsonParseWithSource = (text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown) => unknown;

function parseJson(text: string): unknown {
  const parse = JSON.parse as unknown as JsonParseWithSource;
  return parse(text, (_key, value, context) => {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      typeof context?.source === 'string' &&
      /^-?\d+$/.test(context.source)
    ) {
      return { [BIG_NUMBER]: true, source: context.source } satisfies BigNumber;
    }
    return value;
  });
}

function isBigNumber(value: unknown): value is BigNumber {
  return typeof value === 'object' && value !== null && (value as Partial<BigNumber>)[BIG_NUMBER] === true;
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

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

interface DecodedText {
  text: string;
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';
}

/**
 * Decode a file the way common tools write them: UTF-8 with or without BOM, UTF-16 with BOM
 * (PowerShell 5.1 redirection), and GB18030 when the bytes are not valid UTF-8 (GBK sources
 * on Chinese-locale Windows).
 */
function decodeText(bytes: Buffer): DecodedText {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: stripBom(bytes.subarray(2).toString('utf16le')), encoding: 'utf-16le' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    swapped.swap16();
    return { text: stripBom(swapped.toString('utf16le')), encoding: 'utf-16be' };
  }
  const utf8 = stripBom(bytes.toString('utf8'));
  if (!utf8.includes('\uFFFD')) return { text: utf8, encoding: 'utf-8' };
  try {
    return { text: stripBom(new TextDecoder('gb18030', { fatal: true }).decode(bytes)), encoding: 'gb18030' };
  } catch {
    return { text: utf8, encoding: 'utf-8' };
  }
}

/** Line endings differ between checkouts (core.autocrlf) and editors; they are not content. */
function normalizeLines(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Search a file too large to decode as a raw byte stream; only a UTF-8 needle can be confirmed this way. */
async function streamContains(file: string, needle: Buffer): Promise<boolean> {
  if (needle.length === 0) return false;
  const stream = createReadStream(file);
  let carry: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const window = carry.length > 0 ? Buffer.concat([carry, chunk]) : (chunk as Buffer);
      if (window.includes(needle)) {
        stream.destroy();
        return true;
      }
      carry = window.subarray(Math.max(0, window.length - (needle.length - 1)));
    }
  } finally {
    stream.destroy();
  }
  return false;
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
        'sensitive filenames are denied unless params.allow_sensitive is true; templates, samples and documentation such as .env.example or secrets.md are not sensitive',
        'text is decoded as UTF-8 (BOM optional), UTF-16 with BOM or GB18030, and line endings are normalized before text_contains',
        'json_field reads are byte-capped by max_file_bytes; an oversized text_contains file is searched as a UTF-8 byte stream and reported UNKNOWN when the text is not found; sha256 is streamed',
        'integers beyond Number.MAX_SAFE_INTEGER are compared by their source digits: write params.expected as a string, a JSON number cannot carry them',
        'exists expects a regular file when the path has a file extension unless params.type says directory',
        'mtime newer_than must carry an explicit timezone; an mtime in the future is reported UNKNOWN because the clock cannot be trusted',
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
    if (mode === 'text_contains') {
      if (requireString(check.params, 'contains').trim().length === 0) {
        throw new ProviderConfigError('text_contains check requires a non-blank contains');
      }
    }
    if (mode === 'json_field') {
      const pointer = requireString(check.params, 'pointer');
      if (pointer !== '' && !pointer.startsWith('/')) {
        throw new ProviderConfigError('params.pointer must be empty or start with /');
      }
      if (!Object.prototype.hasOwnProperty.call(check.params, 'expected')) {
        throw new ProviderConfigError('json_field check requires params.expected');
      }
    }
    if (mode === 'exists' && check.params.type !== undefined && !ENTRY_TYPES.has(check.params.type as string)) {
      throw new ProviderConfigError('exists check params.type must be file or directory');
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
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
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
      const actualType = info.isDirectory() ? 'directory' : 'file';
      // A path with a file extension names a file: an agent that created a directory of that
      // name (or the reverse) did not deliver it.
      const wantedType =
        check.params.type === 'directory' || check.params.type === 'file'
          ? check.params.type
          : /\.[A-Za-z0-9]{1,8}$/.test(path.basename(requested))
            ? 'file'
            : null;
      const typeMatches = wantedType === null || wantedType === actualType;
      const result = expected ? (typeMatches ? 'PASS' : 'FAIL') : 'FAIL';
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { exists: true, type: actualType, expected_type: wantedType, size: info.size },
        reason:
          !expected
            ? 'file exists but was expected to be absent'
            : typeMatches
              ? 'file exists'
              : `path exists but is a ${actualType}, expected a ${wantedType}`,
        result,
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
      const now = Date.now();
      const mtimePayload = {
        mtime: new Date(mtimeMs).toISOString(),
        age_seconds: Math.round((now - mtimeMs) / 1000),
        newer_than: newerThan,
        max_age_seconds: maxAge ?? null,
        freshness_note: 'mtime is a coarse P0 signal, not strict freshness',
      };
      if (mtimeMs > now + MTIME_FUTURE_TOLERANCE_MS) {
        // A future mtime (clock drift, files copied from another machine, touch -t) would pass
        // every freshness rule without proving anything.
        return this.observationResult(check, ctx, file, requested, mode, {
          found: true,
          payload: mtimePayload,
          reason: `MTIME_IN_FUTURE: file mtime ${new Date(mtimeMs).toISOString()} is ahead of the clock`,
          result: 'UNKNOWN',
          collection_error: { code: 'MTIME_IN_FUTURE', message: `file mtime is ${Math.round((mtimeMs - now) / 1000)}s ahead of now` },
        });
      }
      let ok = true;
      if (newerThan && mtimeMs < Date.parse(newerThan)) ok = false;
      if (typeof maxAge === 'number' && now - mtimeMs > maxAge * 1000) ok = false;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: mtimePayload,
        reason: `file mtime is ${new Date(mtimeMs).toISOString()}`,
        result: ok ? 'PASS' : 'FAIL',
      });
    }

    const oversized = READ_MODES.has(mode) && info.size > maxFileBytes;
    if (oversized && mode === 'json_field') {
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { size: info.size, max_file_bytes: maxFileBytes },
        reason: `file exceeds max_file_bytes (${info.size} > ${maxFileBytes})`,
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        collection_error: { code: 'FILE_TOO_LARGE', message: `file too large to parse as JSON: ${requested}` },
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
      const contains = normalizeLines(check.params.contains as string);
      if (oversized) {
        const found = await streamContains(file, Buffer.from(contains, 'utf8'));
        if (!found) {
          return this.observationResult(check, ctx, file, requested, mode, {
            found: true,
            payload: { size: info.size, max_file_bytes: maxFileBytes, encoding: 'utf-8 (byte stream)' },
            reason: `FILE_TOO_LARGE: file exceeds max_file_bytes (${info.size} > ${maxFileBytes}) and the text was not found in the UTF-8 byte stream`,
            result: 'UNKNOWN',
            execution_status: 'PROVIDER_ERROR',
            collection_error: { code: 'FILE_TOO_LARGE', message: `file too large to decode: ${requested}` },
          });
        }
        return this.observationResult(check, ctx, file, requested, mode, {
          found: true,
          payload: { contains, occurrences: null, size: info.size, encoding: 'utf-8 (byte stream)' },
          reason: 'text contains the expected sequence (streamed search)',
          result: 'PASS',
        });
      }
      const { text, encoding } = decodeText(await readFile(file));
      const haystack = normalizeLines(text);
      const occurrences = contains.length === 0 ? 0 : haystack.split(contains).length - 1;
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { contains, occurrences, size: info.size, encoding },
        reason: occurrences > 0 ? `text contains the expected sequence (${occurrences}x)` : 'expected text was not found',
        result: occurrences > 0 ? 'PASS' : 'FAIL',
      });
    }

    const { text, encoding } = decodeText(await readFile(file));
    let parsed: unknown;
    try {
      parsed = parseJson(text);
    } catch (error) {
      // The file was read fine; its content is simply not the JSON the check needs.
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { parse_error: (error as Error).message, size: info.size, encoding },
        reason: 'file is not valid JSON',
        result: 'FAIL',
      });
    }
    const pointer = check.params.pointer as string;
    const expected = check.params.expected;
    const resolved = evaluateJsonPointer(parsed, pointer);
    let matches = resolved.found && canonicalJson(resolved.value) === canonicalJson(expected);
    let valueText = canonicalJson(resolved.value);
    let precisionNote: string | null = null;
    if (resolved.found && isBigNumber(resolved.value)) {
      valueText = resolved.value.source;
      if (typeof expected === 'string') {
        matches = expected === resolved.value.source;
      } else if (typeof expected !== 'number' || Number(expected) !== Number(resolved.value.source)) {
        matches = false;
      } else {
        // A JSON number in the pack has already lost the same digits, so equality would be meaningless.
        matches = false;
        precisionNote = `JSON_NUMBER_PRECISION: ${pointer} holds the integer ${resolved.value.source} beyond Number.MAX_SAFE_INTEGER; write params.expected as a string`;
      }
    }
    if (precisionNote) {
      return this.observationResult(check, ctx, file, requested, mode, {
        found: true,
        payload: { pointer, found: true, value_sha256: sha256(valueText), precision_note: precisionNote },
        reason: precisionNote,
        result: 'UNKNOWN',
        collection_error: { code: 'JSON_NUMBER_PRECISION', message: precisionNote },
        redacted: true,
      });
    }
    return this.observationResult(check, ctx, file, requested, mode, {
      found: true,
      payload: {
        pointer,
        found: resolved.found,
        value_sha256: sha256(valueText),
        expected_sha256: sha256(canonicalJson(expected)),
        encoding,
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
