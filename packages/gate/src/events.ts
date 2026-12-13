import { validateEventDocument } from '@assay/schemas';
import type { ProtocolEventIngestResult, Store } from '@assay/storage';

/**
 * Validate and persist one unified host event. The first event for an
 * (event_id, idempotency_key) pair wins; conflicting payloads are recorded in
 * the conflict log and never overwrite the stored event.
 */
export function ingestProtocolEvent(store: Store, value: unknown): ProtocolEventIngestResult {
  const event = validateEventDocument(value);
  const result = store.recordProtocolEvent(event);
  if (result.status === 'conflict') {
    store.audit('assay-protocol', 'PROTOCOL_EVENT_CONFLICT', `${event.event_id}:${event.idempotency_key}`, {
      event_id: event.event_id,
      idempotency_key: event.idempotency_key,
      received_payload_digest: event.payload_digest,
      existing_payload_digest: result.existing?.payload_digest ?? null,
      host: event.host,
      kind: event.kind,
    });
  }
  return result;
}