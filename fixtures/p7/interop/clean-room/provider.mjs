/**
 * Clean-room read-only file Provider written from the RC.1 Provider contract.
 * It imports no Assay package. It is authored by the Assay project as an
 * interoperability demonstration, not external evidence.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MODES = new Set(['exists', 'text_contains']);
const LIMITS = ['read-only', 'single file', 'no network', 'no symlink escape'];

function resolveInsideWorkspace(workspace, requested) {
  if (typeof requested !== 'string' || requested.length === 0) throw new Error('params.path is required');
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, requested);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`params.path escapes the workspace: ${requested}`);
  }
  return resolved;
}

function observation(check, ctx, payload, collectionError = null, provenance = 'LOCAL_OBSERVED') {
  return {
    provider_version: '1.0.0',
    observer: 'x-cleanroom-file',
    subject: String(check.params.path),
    observed_at: new Date().toISOString(),
    collection_method: `cleanroom_file_${String(check.params.mode)}`,
    provenance,
    workspace_fingerprint: null,
    payload,
    independently_observed: provenance !== 'SELF_REPORTED',
    self_reported: provenance === 'SELF_REPORTED',
    redaction_status: 'NOT_REQUIRED',
    collection_error: collectionError,
  };
}

export const manifest = {
  sdk_version: '1.0.0-rc.1',
  name: 'x-cleanroom-file',
  version: '1.0.0',
  vendor: 'Assay clean-room interop reference (not an external team)',
  description: 'Read-only file provider implemented from the RC.1 specification without Assay packages',
  read_only: true,
  network_access: false,
  side_effects: ['NONE'],
  required_permissions: ['read access under allowed_roots'],
  supported_platforms: ['win32', 'linux', 'darwin'],
  check_types: [...MODES],
  limitations: LIMITS,
};

export const provider = {
  name: manifest.name,
  version: manifest.version,
  capabilities() {
    return {
      observable_state: ['file existence', 'text content'],
      operations: [...MODES],
      required_permissions: ['read access under allowed_roots'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'linux', 'darwin'],
      limits: LIMITS,
    };
  },
  validate(check, ctx) {
    const mode = check.params?.mode;
    if (typeof mode !== 'string' || !MODES.has(mode)) throw new Error(`unsupported mode: ${String(mode)}`);
    resolveInsideWorkspace(ctx.workspace, check.params?.path);
    if (mode === 'text_contains' && (typeof check.params?.contains !== 'string' || check.params.contains.length === 0)) {
      throw new Error('params.contains is required for text_contains');
    }
    if (check.params?.exists !== undefined && typeof check.params.exists !== 'boolean') {
      throw new Error('params.exists must be boolean');
    }
  },
  async collect(check, ctx) {
    const file = resolveInsideWorkspace(ctx.workspace, check.params.path);
    let info;
    try {
      info = await stat(file);
    } catch {
      if (check.params.mode !== 'exists') {
        return {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: `file is not readable: ${String(check.params.path)}`,
          observations: [
            observation(
              check,
              ctx,
              { mode: check.params.mode, path: String(check.params.path), error: 'FILE_NOT_FOUND' },
              { code: 'FILE_NOT_FOUND', message: 'file is not readable' },
            ),
          ],
        };
      }
      const expectedAbsent = check.params.exists === false;
      return {
        result: expectedAbsent ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: `file does not exist: ${String(check.params.path)}`,
        observations: [
          observation(check, ctx, {
            mode: check.params.mode,
            path: String(check.params.path),
            exists: false,
            size: info?.size ?? null,
          }),
        ],
      };
    }
    if (check.params.mode === 'exists') {
      const expected = check.params.exists !== false;
      return {
        result: expected ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: expected ? 'file exists' : 'file exists but was expected to be absent',
        observations: [
          observation(check, ctx, {
            mode: 'exists',
            path: String(check.params.path),
            exists: true,
            size: info.size,
          }),
        ],
      };
    }
    const text = await readFile(file, 'utf8');
    const contains = check.params.contains;
    const occurrences = contains.length === 0 ? 0 : text.split(contains).length - 1;
    return {
      result: occurrences > 0 ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: occurrences > 0 ? `text contains ${String(contains)}` : `text does not contain ${String(contains)}`,
      observations: [
        observation(check, ctx, {
          mode: 'text_contains',
          path: String(check.params.path),
          contains,
          occurrences,
          size: info.size,
        }),
      ],
    };
  },
  async health() {
    return { available: true, details: 'clean-room local file reader' };
  },
};