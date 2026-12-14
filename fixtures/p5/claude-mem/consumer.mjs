/**
 * Downstream consumption contract for Claude-Mem.
 *
 * A verified experience is written only after `assert_usable_for` returns
 * usable. The memory record is a cache: every recall re-runs the Assay gate
 * against a fresh revocation snapshot and refuses revoked credentials.
 */
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  computeRevocationSnapshotDigest,
  requirementValue,
} from '../../../packages/core/dist/index.js';
import { assertUsableFor } from '../../../packages/credential/dist/index.js';

export const EXPERIENCE_KIND = 'verified_experience';
export const REVOCATION_KIND = 'revoked_credential';
export const MEMORY_SCHEMA_VERSION = '1.0.0';

export function memoryKeyFor(credentialId, dimension) {
  const digest = createHash('sha256').update(`${credentialId}\u0000${dimension}`).digest('hex');
  return `assaymem-${digest.slice(0, 24)}`;
}

export function targetContextFor(credential) {
  const entries = [];
  for (const requirement of credential.context_requirements) {
    const value = requirementValue(requirement);
    if (value !== null) entries.push([requirement.dimension, value]);
  }
  return Object.fromEntries(entries);
}

export function snapshotSummary(snapshot) {
  return {
    snapshot_id: snapshot.snapshot_id,
    sequence: snapshot.sequence,
    issued_at: snapshot.issued_at,
    next_update_before: snapshot.next_update_before,
    digest: computeRevocationSnapshotDigest(snapshot),
  };
}

export function buildExperienceRecord({
  credential,
  dimension,
  snapshot,
  targetContext,
  decision,
}) {
  return {
    assay_kind: EXPERIENCE_KIND,
    schema_version: MEMORY_SCHEMA_VERSION,
    memory_key: memoryKeyFor(credential.credential_id, dimension),
    credential_id: credential.credential_id,
    credential_type: credential.credential_type,
    dimension,
    coverage: credential.coverage,
    context_requirements: credential.context_requirements,
    target_context: targetContext,
    expires_at: credential.expires_at,
    issued_at: credential.issued_at,
    key_id: credential.signature.key_id,
    registry_id: credential.registry_id,
    snapshot: snapshotSummary(snapshot),
    gate: {
      usable: decision.usable,
      reason: decision.reason,
      checked_at: decision.checked_at,
    },
    task_id: credential.task_id,
    pack_id: credential.pack.id,
    pack_revision: credential.pack.revision,
    pack_digest: credential.pack.digest,
    run_id: credential.run.run_id,
    verdict: credential.verdict,
    usage_scope: credential.usage_scope,
    credential,
  };
}

export function compactRecord(record) {
  const { credential: _credential, ...compact } = record;
  return compact;
}

export function buildExperienceText(record) {
  const verified =
    record.coverage.verified.map((item) => `${item.criterion}/${item.check}`).join(', ') || 'none';
  const unverified = record.coverage.unverified.join('; ') || 'none';
  const excluded = record.coverage.excluded.join('; ') || 'none';
  const context =
    record.context_requirements
      .map((item) => `${item.dimension}=${requirementValue(item) ?? '<missing>'}`)
      .join('; ') || 'none';
  return [
    `Assay verified experience for dimension "${record.dimension}" (${record.credential_id}).`,
    '',
    `- Memory key: ${record.memory_key}`,
    `- Verified: ${verified}`,
    `- Unverified: ${unverified}`,
    `- Excluded: ${excluded}`,
    `- Context: ${context}`,
    `- Expires: ${record.expires_at}`,
    `- Revocation snapshot: sequence ${record.snapshot.sequence}, issued ${record.snapshot.issued_at}, valid until ${record.snapshot.next_update_before}`,
    `- Signing key: ${record.key_id}`,
    '',
    'This memory is a cache, not authority. Re-run Assay assert_usable_for with a fresh revocation snapshot before reuse.',
    '',
    'Assay credential record (JSON):',
    '```json',
    JSON.stringify(compactRecord(record)),
    '```',
  ].join('\n');
}

export function buildRevocationRecord({
  credential,
  dimension,
  memoryKey,
  revocation,
  snapshot,
  decision,
}) {
  return {
    assay_kind: REVOCATION_KIND,
    schema_version: MEMORY_SCHEMA_VERSION,
    memory_key: memoryKey,
    revokes_memory_key: memoryKey,
    credential_id: credential.credential_id,
    credential_type: credential.credential_type,
    dimension,
    status: revocation.status,
    revoked_at: revocation.revoked_at,
    revoked_by: revocation.revoked_by,
    reason: revocation.reason,
    verdict: credential.verdict,
    snapshot: snapshotSummary(snapshot),
    gate: {
      usable: decision.usable,
      reason: decision.reason,
      checked_at: decision.checked_at,
    },
  };
}

export function buildRevocationText(record) {
  return [
    `Assay credential revoked for dimension "${record.dimension}" (${record.credential_id}).`,
    '',
    `- Memory key: ${record.memory_key}`,
    `- Revokes: ${record.revokes_memory_key}`,
    `- Status: ${record.status}`,
    `- Revoked at: ${record.revoked_at}`,
    `- Revoked by: ${record.revoked_by}`,
    `- Reason: ${record.reason}`,
    `- Revocation snapshot: sequence ${record.snapshot.sequence}, issued ${record.snapshot.issued_at}, valid until ${record.snapshot.next_update_before}`,
    '',
    'This tombstone is informational; authority comes from the fresh signed revocation snapshot.',
    '',
    'Assay revocation record (JSON):',
    '```json',
    JSON.stringify(record),
    '```',
  ].join('\n');
}

export function parseObservationRecords(text) {
  if (!text || text.includes('No selected observations found.')) return [];
  const records = [];
  for (const block of text.split(/\n(?=#\d+\s+—)/)) {
    const header = block.match(/#(\d+)\s+—\s+([^\n]+)/);
    if (!header) continue;
    const fenced = block.match(/```json\n([\s\S]*?)\n```/);
    let record = null;
    if (fenced) {
      try {
        record = JSON.parse(fenced[1]);
      } catch {
        record = null;
      }
    }
    records.push({
      id: Number(header[1]),
      title: header[2].trim(),
      record,
    });
  }
  return records;
}

export class ClaudeMemObservationStore {
  constructor(dbPath, { readonly = true } = {}) {
    this.db = new Database(
      dbPath,
      readonly ? { readonly: true, fileMustExist: true } : {},
    );
    this.db.pragma('busy_timeout = 5000');
  }

  #rowsToRecords(rows) {
    return rows.map((row) => {
      let metadata = null;
      try {
        metadata = JSON.parse(row.metadata);
      } catch {
        metadata = null;
      }
      return { ...row, metadata };
    });
  }

  findByKey(project, memoryKey, kind = null) {
    const rows = this.db
      .prepare(
        `SELECT id, project, title, narrative, metadata, created_at
         FROM observations
         WHERE project = ?
           AND json_valid(metadata)
           AND json_extract(metadata, '$.memory_key') = ?
         ORDER BY id ASC`,
      )
      .all(project, memoryKey);
    const records = this.#rowsToRecords(rows);
    if (kind === null) return records;
    return records.filter((record) => record.metadata?.assay_kind === kind);
  }

  listByProject(project) {
    const rows = this.db
      .prepare(
        `SELECT id, project, title, narrative, metadata, created_at
         FROM observations
         WHERE project = ?
         ORDER BY id ASC`,
      )
      .all(project);
    return this.#rowsToRecords(rows);
  }

  countByProject(project) {
    return this.db
      .prepare('SELECT COUNT(*) AS count FROM observations WHERE project = ?')
      .get(project).count;
  }

  deleteObservations(ids) {
    if (ids.length === 0) return 0;
    const statement = this.db.prepare('DELETE FROM observations WHERE id = ?');
    const transaction = this.db.transaction((targets) => {
      let deleted = 0;
      for (const id of targets) deleted += statement.run(id).changes;
      return deleted;
    });
    return transaction(ids);
  }

  deleteManualSessions(project) {
    return this.db
      .prepare(
        `DELETE FROM sdk_sessions
         WHERE project = ?
           AND memory_session_id LIKE 'manual-%'
           AND NOT EXISTS (
             SELECT 1 FROM observations
             WHERE observations.memory_session_id = sdk_sessions.memory_session_id
           )`,
      )
      .run(project).changes;
  }

  close() {
    this.db.close();
  }
}

export async function rememberVerifiedExperience({
  mcp,
  memory,
  project,
  credential,
  dimension,
  targetContext,
  snapshot,
  previousSnapshot = null,
  trustedKeys,
  now,
}) {
  const decision = assertUsableFor(credential, {
    dimension,
    target_context: targetContext,
    revocation_snapshot: snapshot,
    previous_snapshot: previousSnapshot,
    trusted_keys: trustedKeys,
    now,
  });
  const memoryKey = memoryKeyFor(credential.credential_id, dimension);
  if (!decision.usable) {
    return {
      written: false,
      idempotent: false,
      decision,
      memory_key: memoryKey,
      observation_id: null,
      readback: [],
    };
  }

  const record = buildExperienceRecord({
    credential,
    dimension,
    snapshot,
    targetContext,
    decision,
  });
  const existing = memory.findByKey(project, record.memory_key, EXPERIENCE_KIND);
  if (existing.length > 0) {
    return {
      written: false,
      idempotent: true,
      decision,
      memory_key: record.memory_key,
      observation_id: existing[0].id,
      readback: existing,
    };
  }

  const saved = await mcp.saveMemory({
    title: `Assay verified experience ${dimension} ${record.memory_key}`,
    project,
    text: buildExperienceText(record),
    metadata: record,
  });
  const readback = memory.findByKey(project, record.memory_key, EXPERIENCE_KIND);
  return {
    written: true,
    idempotent: false,
    decision,
    memory_key: record.memory_key,
    observation_id: saved.id,
    save_response: saved.text,
    readback,
  };
}

export async function rememberRevocationMarker({
  mcp,
  memory,
  project,
  credential,
  dimension,
  memoryKey,
  revocation,
  snapshot,
  decision,
}) {
  const existing = memory.findByKey(project, memoryKey, REVOCATION_KIND);
  if (existing.length > 0) {
    return {
      written: false,
      idempotent: true,
      observation_id: existing[0].id,
      readback: existing,
    };
  }
  const record = buildRevocationRecord({
    credential,
    dimension,
    memoryKey,
    revocation,
    snapshot,
    decision,
  });
  const saved = await mcp.saveMemory({
    title: `Assay credential revoked ${dimension} ${memoryKey}`,
    project,
    text: buildRevocationText(record),
    metadata: record,
  });
  const readback = memory.findByKey(project, memoryKey, REVOCATION_KIND);
  return {
    written: true,
    idempotent: false,
    observation_id: saved.id,
    save_response: saved.text,
    readback,
  };
}

export function decideRecall({
  record,
  credential,
  targetContext,
  snapshot,
  previousSnapshot = null,
  trustedKeys,
  now,
}) {
  return assertUsableFor(credential, {
    dimension: record.dimension,
    target_context: targetContext,
    revocation_snapshot: snapshot,
    previous_snapshot: previousSnapshot,
    trusted_keys: trustedKeys,
    now,
  });
}

export function recallVerifiedExperience({
  records,
  credential,
  targetContext,
  snapshot,
  previousSnapshot = null,
  trustedKeys,
  now,
}) {
  const experience = records.find((record) => record.metadata?.assay_kind === EXPERIENCE_KIND);
  const revocationMarkers = records.filter(
    (record) => record.metadata?.assay_kind === REVOCATION_KIND,
  );
  const revocationMarkerId = revocationMarkers[0]?.id ?? null;
  if (!experience) {
    return {
      usable: false,
      reason: 'MEMORY_RECORD_MISSING',
      record_id: null,
      revocation_marker_id: revocationMarkerId,
      decision: null,
    };
  }
  const decision = decideRecall({
    record: experience.metadata,
    credential,
    targetContext,
    snapshot,
    previousSnapshot,
    trustedKeys,
    now,
  });
  if (!decision.usable) {
    return {
      usable: false,
      reason: decision.reason,
      record_id: experience.id,
      revocation_marker_id: revocationMarkerId,
      decision,
    };
  }
  if (revocationMarkerId !== null) {
    return {
      usable: false,
      reason: 'MEMORY_REVOKED',
      record_id: experience.id,
      revocation_marker_id: revocationMarkerId,
      decision,
    };
  }
  return {
    usable: true,
    reason: 'USABLE',
    record_id: experience.id,
    revocation_marker_id: null,
    decision,
  };
}

export async function readRecordsThroughMcp({ mcp, memory, project, memoryKey }) {
  const search = await mcp.dumbSearch({ query: memoryKey, project, limit: 10 });
  if (search.ids.length === 0) {
    return {
      source: 'sqlite-fallback',
      search,
      observations: memory.findByKey(project, memoryKey),
      text: '',
      fallback_reason: search.empty ? 'empty' : 'no_ids',
    };
  }
  const read = await mcp.getObservations({ ids: search.ids, project });
  const parsed = parseObservationRecords(read.text).filter(
    (item) => item.record?.memory_key === memoryKey,
  );
  if (parsed.length === 0) {
    return {
      source: 'sqlite-fallback',
      search,
      text: read.text,
      observations: memory.findByKey(project, memoryKey),
      fallback_reason: read.empty ? 'mcp-read-empty' : 'mcp-parse-empty',
    };
  }
  return {
    source: 'mcp',
    search,
    text: read.text,
    observations: parsed.map((item) => ({
      id: item.id,
      title: item.title,
      metadata: item.record,
    })),
    fallback_reason: null,
  };
}