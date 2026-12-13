import { sha256 } from './canonical.js';

/**
 * The event schema is versioned independently from the Pack spec_version.
 * Version 1.0.0 is the P3 cross-host protocol baseline.
 */
export const EVENT_SPEC_VERSION = '1.0.0' as const;

export type AssayEventKind =
  | 'task.started'
  | 'tool.completed'
  | 'tool.failed'
  | 'agent.completion_requested'
  | 'session.ended'
  | 'human.override';

export const ASSAY_EVENT_KINDS: readonly AssayEventKind[] = [
  'task.started',
  'tool.completed',
  'tool.failed',
  'agent.completion_requested',
  'session.ended',
  'human.override',
];

/**
 * Events are signals, never evidence. Even a tool output observed through the
 * host stays HOST_OBSERVED and cannot be promoted to independent evidence.
 */
export type AssayEventTrust = 'HOST_OBSERVED';

export interface AssayEventInput {
  event_id: string;
  idempotency_key: string;
  host: string;
  host_version: string;
  adapter_version: string;
  kind: AssayEventKind;
  occurred_at: string;
  session_id?: string | null;
  task_id?: string | null;
  goal_revision?: number | null;
  run_id?: string | null;
  pack_id?: string | null;
  pack_revision?: number | null;
  pack_digest?: string | null;
  payload?: Record<string, unknown>;
}

export interface AssayEvent {
  spec_version: typeof EVENT_SPEC_VERSION;
  event_id: string;
  idempotency_key: string;
  host: string;
  host_version: string;
  adapter_version: string;
  kind: AssayEventKind;
  occurred_at: string;
  trust: AssayEventTrust;
  session_id?: string | null;
  task_id?: string | null;
  goal_revision?: number | null;
  run_id?: string | null;
  pack_id?: string | null;
  pack_revision?: number | null;
  pack_digest?: string | null;
  payload_digest: string;
  payload: Record<string, unknown>;
}

export class EventValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'EventValidationError';
    this.code = code;
  }
}

export function eventPayloadDigest(payload: Record<string, unknown>): string {
  return sha256({ version: 1, payload });
}

/**
 * Deterministic event id derived from the host, the session and the stable
 * parts of one host event. Re-delivery of the same host event yields the same
 * id; a genuinely new occurrence must include something that changed.
 */
export function eventIdFor(parts: Record<string, unknown>): string {
  return `evt_${sha256({ version: 1, ...parts }).slice('sha256:'.length)}`;
}

export function eventDedupeKey(event: Pick<AssayEvent, 'event_id' | 'idempotency_key'>): string {
  return sha256({ version: 1, event_id: event.event_id, idempotency_key: event.idempotency_key });
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EventValidationError('EVENT_FIELD_INVALID', `${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EventValidationError('EVENT_FIELD_INVALID', `${field} must be a non-empty string when provided`);
  }
  return value;
}

function optionalInteger(value: unknown, field: string, minimum = 0): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new EventValidationError('EVENT_FIELD_INVALID', `${field} must be an integer >= ${minimum} when provided`);
  }
  return value as number;
}

function assertTimestamp(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new EventValidationError('EVENT_TIMESTAMP_INVALID', `${field} must be an ISO-8601 UTC timestamp`);
  }
}

export function createAssayEvent(input: AssayEventInput): AssayEvent {
  const payload = input.payload ?? {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new EventValidationError('EVENT_PAYLOAD_INVALID', 'payload must be an object');
  }
  const event: AssayEvent = {
    spec_version: EVENT_SPEC_VERSION,
    event_id: requireNonEmpty(input.event_id, 'event_id'),
    idempotency_key: requireNonEmpty(input.idempotency_key, 'idempotency_key'),
    host: requireNonEmpty(input.host, 'host'),
    host_version: requireNonEmpty(input.host_version, 'host_version'),
    adapter_version: requireNonEmpty(input.adapter_version, 'adapter_version'),
    kind: input.kind,
    occurred_at: input.occurred_at,
    trust: 'HOST_OBSERVED',
    ...(input.session_id === undefined ? {} : { session_id: optionalString(input.session_id, 'session_id') }),
    ...(input.task_id === undefined ? {} : { task_id: optionalString(input.task_id, 'task_id') }),
    ...(input.goal_revision === undefined ? {} : { goal_revision: optionalInteger(input.goal_revision, 'goal_revision', 1) }),
    ...(input.run_id === undefined ? {} : { run_id: optionalString(input.run_id, 'run_id') }),
    ...(input.pack_id === undefined ? {} : { pack_id: optionalString(input.pack_id, 'pack_id') }),
    ...(input.pack_revision === undefined
      ? {}
      : { pack_revision: optionalInteger(input.pack_revision, 'pack_revision', 1) }),
    ...(input.pack_digest === undefined ? {} : { pack_digest: optionalString(input.pack_digest, 'pack_digest') }),
    payload_digest: eventPayloadDigest(payload),
    payload,
  };
  assertAssayEvent(event);
  return event;
}

export function assertAssayEvent(value: unknown): asserts value is AssayEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new EventValidationError('EVENT_INVALID', 'event must be an object');
  }
  const event = value as Partial<AssayEvent>;
  if (event.spec_version !== EVENT_SPEC_VERSION) {
    throw new EventValidationError(
      'EVENT_VERSION_UNSUPPORTED',
      `unsupported event spec_version: ${String(event.spec_version)}`,
    );
  }
  requireNonEmpty(event.event_id, 'event_id');
  requireNonEmpty(event.idempotency_key, 'idempotency_key');
  requireNonEmpty(event.host, 'host');
  requireNonEmpty(event.host_version, 'host_version');
  requireNonEmpty(event.adapter_version, 'adapter_version');
  if (!ASSAY_EVENT_KINDS.includes(event.kind as AssayEventKind)) {
    throw new EventValidationError('EVENT_KIND_UNKNOWN', `unknown event kind: ${String(event.kind)}`);
  }
  assertTimestamp(String(event.occurred_at), 'occurred_at');
  if (event.trust !== 'HOST_OBSERVED') {
    throw new EventValidationError('EVENT_TRUST_INVALID', 'events must carry trust=HOST_OBSERVED');
  }
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    throw new EventValidationError('EVENT_PAYLOAD_INVALID', 'payload must be an object');
  }
  const digest = eventPayloadDigest(event.payload as Record<string, unknown>);
  if (event.payload_digest !== digest) {
    throw new EventValidationError(
      'EVENT_PAYLOAD_DIGEST_MISMATCH',
      `payload_digest does not match the canonical payload digest`,
    );
  }
  optionalString(event.session_id, 'session_id');
  optionalString(event.task_id, 'task_id');
  optionalInteger(event.goal_revision, 'goal_revision', 1);
  optionalString(event.run_id, 'run_id');
  optionalString(event.pack_id, 'pack_id');
  optionalInteger(event.pack_revision, 'pack_revision', 1);
  optionalString(event.pack_digest, 'pack_digest');
  if (event.kind === 'agent.completion_requested') {
    const requestId = (event.payload as Record<string, unknown>).completion_request_id;
    requireNonEmpty(requestId, 'payload.completion_request_id');
  }
}