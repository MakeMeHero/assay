/**
 * Reference third-party Provider for the Assay Provider SDK.
 *
 * This file is intentionally implemented only against the public `@assay/sdk`
 * contract. It is written by the Assay project as a reference implementation,
 * NOT by an external team; the P7 acceptance record must not describe it as
 * external interoperability evidence.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PROVIDER_SDK_VERSION } from '@assay/sdk';

const MODES = new Set(['inventory.quantity', 'inventory.present']);

export const manifest = {
  sdk_version: PROVIDER_SDK_VERSION,
  name: 'x-example-inventory',
  version: '1.0.0',
  vendor: 'Example Third Party (Assay reference implementation, not an external team)',
  description: 'Read-only inventory JSON provider used to demonstrate the public Provider SDK',
  read_only: true,
  network_access: false,
  side_effects: ['NONE'],
  required_permissions: ['read access under allowed_roots'],
  supported_platforms: ['win32', 'linux', 'darwin'],
  check_types: [...MODES],
  limitations: [
    'single JSON document per check',
    'no network access',
    'no write capability',
    'acceptance sample set is synthetic; no external production inventory system was used',
  ],
};

function resolveInsideWorkspace(workspace, requested) {
  if (typeof requested !== 'string' || requested.length === 0) {
    throw new Error('params.path must be a non-empty string');
  }
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, requested);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`params.path escapes the workspace: ${requested}`);
  }
  return resolved;
}

function observation(check, ctx, payload, options = {}) {
  return {
    provider_version: manifest.version,
    observer: 'x-example-inventory',
    subject: String(check.params.path),
    observed_at: ctx.now(),
    collection_method: String(check.params.mode),
    provenance: 'LOCAL_OBSERVED',
    workspace_fingerprint: null,
    payload,
    independently_observed: true,
    self_reported: false,
    redaction_status: 'NOT_REQUIRED',
    collection_error: options.collection_error ?? null,
  };
}

export const provider = {
  name: manifest.name,
  version: manifest.version,

  capabilities() {
    return {
      observable_state: ['inventory item presence', 'inventory item quantity'],
      operations: [...MODES],
      required_permissions: ['read access under allowed_roots'],
      read_only: true,
      network_access: false,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no automatic retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: ['win32', 'linux', 'darwin'],
      limits: [...manifest.limitations],
    };
  },

  validate(check, ctx) {
    const mode = check.params.mode;
    if (typeof mode !== 'string' || !MODES.has(mode)) {
      throw new Error(`unsupported mode: ${String(mode)}`);
    }
    resolveInsideWorkspace(ctx.workspace, check.params.path);
    if (typeof check.params.sku !== 'string' || check.params.sku.length === 0) {
      throw new Error('params.sku must be a non-empty string');
    }
    if (mode === 'inventory.quantity') {
      if (!Number.isInteger(check.params.expected_quantity)) {
        throw new Error('params.expected_quantity must be an integer');
      }
    } else if (typeof check.params.expected_present !== 'boolean') {
      throw new Error('params.expected_present must be a boolean');
    }
  },

  async collect(check, ctx) {
    const file = resolveInsideWorkspace(ctx.workspace, check.params.path);
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: `inventory file is missing: ${String(check.params.path)}`,
        observations: [
          observation(
            check,
            ctx,
            { mode: check.params.mode, path: String(check.params.path), error: 'FILE_NOT_FOUND' },
            { collection_error: { code: 'FILE_NOT_FOUND', message: 'inventory file is missing' } },
          ),
        ],
      };
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch {
      return {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: 'inventory file is not valid JSON',
        observations: [
          observation(
            check,
            ctx,
            { mode: check.params.mode, path: String(check.params.path), error: 'JSON_PARSE_ERROR' },
            { collection_error: { code: 'JSON_PARSE_ERROR', message: 'inventory file is not valid JSON' } },
          ),
        ],
      };
    }
    if (!document || typeof document !== 'object' || !Array.isArray(document.items)) {
      return {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: 'inventory document must contain an items array',
        observations: [
          observation(
            check,
            ctx,
            { mode: check.params.mode, path: String(check.params.path), error: 'INVALID_DOCUMENT' },
            { collection_error: { code: 'INVALID_DOCUMENT', message: 'items array is missing' } },
          ),
        ],
      };
    }
    const item = document.items.find((entry) => entry && entry.sku === check.params.sku);
    if (check.params.mode === 'inventory.quantity') {
      const actual = item ? item.quantity : null;
      const expected = check.params.expected_quantity;
      const matches = actual === expected;
      return {
        result: matches ? 'PASS' : 'FAIL',
        execution_status: 'COMPLETED',
        reason: item ? `inventory quantity is ${String(actual)}` : `inventory sku ${String(check.params.sku)} not found`,
        observations: [
          observation(check, ctx, {
            mode: 'inventory.quantity',
            sku: check.params.sku,
            found: Boolean(item),
            actual_quantity: actual,
            expected_quantity: expected,
          }),
        ],
      };
    }
    const present = Boolean(item);
    const expectedPresent = check.params.expected_present;
    const matches = present === expectedPresent;
    return {
      result: matches ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: present ? 'inventory sku is present' : 'inventory sku is absent',
      observations: [
        observation(check, ctx, {
          mode: 'inventory.present',
          sku: check.params.sku,
          present,
          expected_present: expectedPresent,
        }),
      ],
    };
  },

  async health() {
    return { available: true, details: 'local read-only inventory JSON provider' };
  },
};