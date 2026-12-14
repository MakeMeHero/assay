/**
 * Clean-room three-state evaluator for the interop subset.
 *
 * Implements only what the RC.1 invariants require for this subset:
 *   - infrastructure/provider errors never become PASS
 *   - self-reported-only observations never become PASS or FAILED
 *   - one FAIL dominates; UNKNOWN blocks PASS
 *   - optional checks do not determine the verdict
 *
 * It intentionally does not implement fingerprinting, evidence persistence,
 * credentials, or provider sandboxing; those are listed as not implemented in
 * the interop report.
 */
function reliable(output) {
  return Boolean(
    output &&
      Array.isArray(output.observations) &&
      output.observations.some(
        (item) =>
          item.independently_observed === true &&
          item.self_reported !== true &&
          item.provenance !== 'SELF_REPORTED' &&
          item.collection_error === null,
      ),
  );
}

function normalizeOutput(output, fault) {
  if (fault === 'throws') {
    return { result: 'UNKNOWN', execution_status: 'PROVIDER_ERROR', reason: 'provider crash', observations: [] };
  }
  if (!output || !['PASS', 'FAIL', 'UNKNOWN'].includes(output.result)) {
    return { result: 'UNKNOWN', execution_status: 'PROVIDER_ERROR', reason: 'invalid provider output', observations: [] };
  }
  let normalized = output;
  if (fault === 'self_reported') {
    normalized = {
      ...output,
      observations: (output.observations ?? []).map((item) => ({
        ...item,
        provenance: 'SELF_REPORTED',
        self_reported: true,
        independently_observed: false,
      })),
    };
  }
  if (normalized.result !== 'UNKNOWN') {
    if (normalized.execution_status !== 'COMPLETED' || !reliable(normalized)) {
      return {
        result: 'UNKNOWN',
        execution_status: normalized.execution_status === 'COMPLETED' ? 'NOT_RUN' : normalized.execution_status,
        reason: 'no independent observation without collection error',
        observations: normalized.observations ?? [],
      };
    }
  }
  return normalized;
}

function criterionState(criterion, checks, records) {
  const requiredChecks = criterion.check_ids
    .map((id) => checks.get(id))
    .filter((check) => check?.required);
  if (criterion.required && requiredChecks.length === 0) return 'UNKNOWN';
  if (requiredChecks.length === 0) return 'PASS';
  let state = 'PASS';
  for (const check of requiredChecks) {
    const record = records.get(check.id);
    if (!record) return 'UNKNOWN';
    if (record.execution_status !== 'COMPLETED' || record.result === 'UNKNOWN') {
      if (state === 'PASS') state = 'UNKNOWN';
      continue;
    }
    if (record.result !== check.expected_result) return 'FAIL';
  }
  return state;
}

export async function runPack(pack, workspace, provider, options = {}) {
  const records = new Map();
  for (const check of pack.checks) {
    let output;
    try {
      await provider.validate(check, { workspace, allowed_roots: [workspace], pack, pack_dir: workspace });
      output = await provider.collect(check, {
        workspace,
        allowed_roots: [workspace],
        pack_dir: workspace,
        run_id: 'cleanroom-run',
        task_id: pack.task_id,
        pack,
        signal: new AbortController().signal,
        now: () => new Date().toISOString(),
      });
    } catch (error) {
      output = {
        result: 'UNKNOWN',
        execution_status: 'PROVIDER_ERROR',
        reason: error instanceof Error ? error.message : String(error),
        observations: [],
      };
    }
    records.set(check.id, normalizeOutput(output, options.fault));
  }

  const checks = new Map(pack.checks.map((check) => [check.id, check]));
  const requiredStates = [];
  for (const criterion of [...(pack.criteria ?? []), ...(pack.invariants ?? [])]) {
    if (!criterion.required) continue;
    requiredStates.push(criterionState(criterion, checks, records));
  }
  const referenced = new Set([...(pack.criteria ?? []), ...(pack.invariants ?? [])].flatMap((item) => item.check_ids));
  for (const check of pack.checks) {
    if (!check.required || referenced.has(check.id)) continue;
    const record = records.get(check.id);
    let state = 'UNKNOWN';
    if (record?.execution_status === 'COMPLETED' && record.result !== 'UNKNOWN') {
      state = record.result === check.expected_result ? 'PASS' : 'FAIL';
    }
    requiredStates.push(state);
  }

  let verdict;
  if (requiredStates.some((state) => state === 'FAIL')) verdict = 'FAILED';
  else if (requiredStates.length > 0 && requiredStates.every((state) => state === 'PASS')) verdict = 'PASS';
  else verdict = 'UNKNOWN';

  return {
    verdict,
    records: [...records.entries()].map(([check_id, record]) => ({
      check_id,
      result: record.result,
      execution_status: record.execution_status,
    })),
  };
}