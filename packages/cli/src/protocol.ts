/**
 * Assay Host Bridge machine protocol.
 *
 * Adapters and host bridges must only rely on these versioned, structured JSON
 * fields instead of parsing human-readable CLI output. Bump the version when a
 * field changes meaning or is removed; additive fields keep the version stable.
 */
export const HOST_PROTOCOL_VERSION = '1.0';

export interface ProtocolEnvelope {
  protocol_version: string;
}

export function protocolEnvelope(): ProtocolEnvelope {
  return { protocol_version: HOST_PROTOCOL_VERSION };
}

export function nextActionsOf(feedback: { next_action?: unknown } | null | undefined): string[] {
  const action = typeof feedback?.next_action === 'string' ? feedback.next_action.trim() : '';
  return action.length > 0 ? [action] : [];
}
