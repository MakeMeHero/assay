import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createAssayEvent, type AssayEventInput } from '@assay/core';
import { ingestProtocolEvent } from '@assay/gate';
import { Store } from '@assay/storage';
import { UsageError, type ParsedArgs } from './args.js';
import { loadConfig } from './config.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Record one unified host event from JSON (file or stdin). The input is the
 * minimal event shape; spec_version, trust and payload_digest are computed by
 * the core so adapters cannot drift from the canonical digest.
 */
export async function commandEventRecord(cwd: string, parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals.length > 0) throw new UsageError('assay event record takes options only');
  const file = parsed.flags.get('file');
  const text = file ? readFileSync(path.resolve(cwd, file), 'utf8') : await readStdin();
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`event JSON is invalid: ${(error as Error).message}`);
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new UsageError('event must be a JSON object');
  }
  const event = createAssayEvent(document as AssayEventInput);
  const config = loadConfig(cwd);
  const store = new Store(config.database);
  try {
    const result = ingestProtocolEvent(store, event);
    process.stdout.write(
      `${JSON.stringify({
        status: result.status,
        event_id: result.event.event_id,
        idempotency_key: result.event.idempotency_key,
        payload_digest: result.event.payload_digest,
        existing_payload_digest: result.existing?.payload_digest ?? null,
      })}\n`,
    );
    return result.status === 'conflict' ? 2 : 0;
  } finally {
    store.close();
  }
}