import type {
  Criterion,
  Evidence,
  ExecutionStatus,
  Result,
  VerificationPack,
  Verdict,
  VerdictState,
} from '@assay/core';

export interface ReportV1Run {
  run_id: string;
  task_id: string;
  goal_revision: number;
  pack_id: string;
  pack_revision: number;
  pack_digest: string;
  mode: string;
  started_at: string;
  finished_at: string | null;
}

export interface ReportV1Check {
  check_id: string;
  result: Result;
  execution_status: ExecutionStatus;
  reason: string;
  evidence: Evidence[];
}

export interface ReportV1Override {
  human: string;
  reason: string;
  original_verdict: VerdictState;
  created_at: string;
}

export interface ReportV1Input {
  run: ReportV1Run;
  pack: VerificationPack | null;
  verdict: Verdict | null;
  checks: ReportV1Check[];
  overrides: ReportV1Override[];
}

export interface ReportEvidenceRef {
  evidence_id: string;
  payload_digest: string;
  observed_at: string;
  provenance: Evidence['provenance'];
  self_reported: boolean;
}

export interface VerifiedCheck {
  check_id: string;
  provider: string;
  evidence: ReportEvidenceRef[];
}

export interface VerifiedItem {
  criterion_id: string;
  description: string;
  checks: VerifiedCheck[];
}

export interface SelfReportedItem {
  criterion_id: string;
  description: string;
  check_ids: string[];
}

export interface UnverifiableItem {
  id: string;
  description: string;
  reason: string;
  source: 'pack' | 'coverage_gap';
}

export interface FailedUnknownItem {
  criterion_id: string;
  description: string;
  check_id: string;
  result: Result | 'MISSING';
  execution_status: ExecutionStatus;
  reason: string;
  evidence: ReportEvidenceRef[];
  suggestion: string;
}

export interface ReportV1 {
  header: {
    verdict: VerdictState | null;
    pack_id: string;
    pack_revision: number;
    pack_digest: string;
    created_at: string;
    task_id: string;
    goal_revision: number;
    run_id: string;
    mode: string;
    freshness: string | null;
    workspace_fingerprint: string | null;
    overrides: ReportV1Override[];
  };
  sections: {
    verified: VerifiedItem[];
    selfReported: SelfReportedItem[];
    unverifiable: UnverifiableItem[];
    failedOrUnknown: FailedUnknownItem[];
  };
}

function evidenceRef(evidence: Evidence): ReportEvidenceRef {
  return {
    evidence_id: evidence.evidence_id,
    payload_digest: evidence.payload_digest,
    observed_at: evidence.observed_at,
    provenance: evidence.provenance,
    self_reported: evidence.self_reported,
  };
}

function isSelfReported(evidence: Evidence): boolean {
  return evidence.self_reported || evidence.provenance === 'SELF_REPORTED';
}

function isReliable(evidence: Evidence): boolean {
  return evidence.independently_observed && !evidence.self_reported && evidence.collection_error === null;
}

export function suggestionFor(check: ReportV1Check): string {
  const reason = check.reason;
  if (reason.includes('WORKSPACE_CHANGED_DURING_TEST')) {
    return '测试期间工作区被修改；停止写入被指纹覆盖的文件后重新运行测试。';
  }
  if (reason.includes('STALE_EVIDENCE')) {
    return '在最终工作区状态重新运行测试，再触发 pack run。';
  }
  if (reason.includes('STALE_REPORT')) {
    return '删除旧测试报告，确保本次运行生成新报告。';
  }
  if (reason.includes('VACUOUS_TEST_REPORT')) {
    return '补充真实执行的测试用例，使执行数达到 min_tests。';
  }
  if (reason.includes('REPORT_MISSING')) {
    return '让测试实际生成声明路径的报告，或修正 report.path。';
  }
  if (reason.includes('RUNNER_EXIT_MISMATCH')) {
    return '检查测试运行器或退出码；报告全通过但退出码非零不能作为通过证据。';
  }
  if (reason.includes('NO_GIT_BASELINE')) {
    return '在受保护路径所在仓库建立 Git 基线（至少一次提交）。';
  }
  if (reason.includes('DIFF_UNAVAILABLE')) {
    return '确认 Git 基线可读，并能生成受保护路径的 diff。';
  }
  if (reason.includes('SELF_REPORT_ONLY')) {
    return '为条件补充独立 Provider 或证据源；自述不能构成 PASS。';
  }
  if (reason.includes('FINGERPRINT_')) {
    return '修正 fingerprint.include/exclude，或确保工作区内容可读。';
  }
  if (check.execution_status === 'TIMED_OUT') {
    return '检查超时原因或调整 timeout_seconds，不要用超时结果放行。';
  }
  if (check.execution_status === 'PERMISSION_DENIED') {
    return '补足受控执行所需的权限或路径访问。';
  }
  if (check.result === 'FAIL') {
    return '修复失败条件后重新运行 pack run。';
  }
  return '检查 reason 与证据 payload，补充可独立观测的 Check。';
}

export function buildReportV1(input: ReportV1Input): ReportV1 {
  const { run, pack, verdict, checks, overrides } = input;
  const criteria = new Map<string, Criterion>(
    [...(pack?.criteria ?? []), ...(pack?.invariants ?? [])].map((item) => [item.id, item]),
  );
  const checkDefinitions = new Map((pack?.checks ?? []).map((item) => [item.id, item]));
  const checkRecords = new Map(checks.map((item) => [item.check_id, item]));

  const criterionChecks = new Map<string, ReportV1Check[]>();
  for (const check of checks) {
    const definition = checkDefinitions.get(check.check_id);
    const criterionId = definition?.criterion_id;
    if (!criterionId) continue;
    const list = criterionChecks.get(criterionId) ?? [];
    list.push(check);
    criterionChecks.set(criterionId, list);
  }

  const selfReportedCriteria = new Set<string>();
  for (const [criterionId, items] of criterionChecks) {
    const evidence = items.flatMap((item) => item.evidence);
    if (evidence.length > 0 && evidence.every(isSelfReported)) {
      selfReportedCriteria.add(criterionId);
    }
  }

  const criterionVerifiedCache = new Map<string, boolean>();
  const isCriterionVerified = (criterionId: string): boolean => {
    const cached = criterionVerifiedCache.get(criterionId);
    if (cached !== undefined) return cached;
    const items = criterionChecks.get(criterionId) ?? [];
    // Keep section ① disjoint from section ④: any recorded FAIL/UNKNOWN disqualifies the criterion.
    const cleanItems =
      items.length > 0 &&
      !selfReportedCriteria.has(criterionId) &&
      items.every((item) => item.result !== 'FAIL' && item.result !== 'UNKNOWN');
    let ok = cleanItems;
    if (cleanItems) {
      const criterionDef = pack?.criteria?.find((item) => item.id === criterionId);
      const requiredIds = pack
        ? pack.checks
            .filter(
              (definition) =>
                definition.required &&
                (definition.criterion_id === criterionId || Boolean(criterionDef?.check_ids.includes(definition.id))),
            )
            .map((definition) => definition.id)
        : items.map((item) => item.check_id);
      ok =
        requiredIds.length > 0 &&
        requiredIds.every((id) => {
          const record = items.find((item) => item.check_id === id);
          if (!record || record.execution_status !== 'COMPLETED' || !record.evidence.some(isReliable)) return false;
          const expected = checkDefinitions.get(id)?.expected_result ?? 'PASS';
          return record.result === expected;
        });
    }
    criterionVerifiedCache.set(criterionId, ok);
    return ok;
  };

  const verifiedByCriterion = new Map<string, VerifiedCheck[]>();
  for (const check of checks) {
    const definition = checkDefinitions.get(check.check_id);
    if (!definition) continue;
    if (check.result !== 'PASS' || check.execution_status !== 'COMPLETED') continue;
    if (!isCriterionVerified(definition.criterion_id)) continue;
    if (!check.evidence.some(isReliable)) continue;
    const list = verifiedByCriterion.get(definition.criterion_id) ?? [];
    list.push({
      check_id: check.check_id,
      provider: definition.provider,
      evidence: check.evidence.filter(isReliable).map(evidenceRef),
    });
    verifiedByCriterion.set(definition.criterion_id, list);
  }

  const verified: VerifiedItem[] = [...verifiedByCriterion.entries()].map(([criterionId, items]) => ({
    criterion_id: criterionId,
    description: criteria.get(criterionId)?.description ?? criterionId,
    checks: items,
  }));

  const selfReported: SelfReportedItem[] = [...selfReportedCriteria].map((criterionId) => ({
    criterion_id: criterionId,
    description: criteria.get(criterionId)?.description ?? criterionId,
    check_ids: (criterionChecks.get(criterionId) ?? []).map((item) => item.check_id),
  }));

  const unverifiable: UnverifiableItem[] = (pack?.unverifiable ?? []).map((item) => ({
    id: item.id,
    description: item.description,
    reason: item.reason,
    source: 'pack',
  }));
  for (const gap of verdict?.evidence_scope.fingerprint_coverage_gaps ?? []) {
    unverifiable.push({
      id: `coverage-gap:${gap}`,
      description: '工作区指纹范围覆盖缺口',
      reason: gap,
      source: 'coverage_gap',
    });
  }

  const failedOrUnknown: FailedUnknownItem[] = [];
  for (const criterion of criteria.values()) {
    const items = criterionChecks.get(criterion.id) ?? [];
    if (items.length === 0) {
      if (criterion.required) {
        failedOrUnknown.push({
          criterion_id: criterion.id,
          description: criterion.description,
          check_id: '<missing>',
          result: 'MISSING',
          execution_status: 'NOT_RUN',
          reason: 'no check result was recorded for this required criterion',
          evidence: [],
          suggestion: '确认该条件关联的 Check 已执行并写入结果。',
        });
      }
      continue;
    }
    if (selfReportedCriteria.has(criterion.id)) continue;
    for (const check of items) {
      if (check.result !== 'FAIL' && check.result !== 'UNKNOWN') continue;
      failedOrUnknown.push({
        criterion_id: criterion.id,
        description: criterion.description,
        check_id: check.check_id,
        result: check.result,
        execution_status: check.execution_status,
        reason: check.reason,
        evidence: check.evidence.map(evidenceRef),
        suggestion: suggestionFor(check),
      });
    }
  }

  return {
    header: {
      verdict: verdict?.verdict ?? null,
      pack_id: pack?.pack_id ?? run.pack_id,
      pack_revision: pack?.revision ?? run.pack_revision,
      pack_digest: pack?.digest ?? run.pack_digest,
      created_at: verdict?.created_at ?? run.finished_at ?? run.started_at,
      task_id: run.task_id,
      goal_revision: run.goal_revision,
      run_id: run.run_id,
      mode: run.mode,
      freshness: verdict?.evidence_scope.freshness ?? null,
      workspace_fingerprint: verdict?.evidence_scope.workspace_fingerprint ?? null,
      overrides,
    },
    sections: { verified, selfReported, unverifiable, failedOrUnknown },
  };
}

function renderEvidence(evidence: ReportEvidenceRef): string {
  return `${evidence.evidence_id} ${evidence.payload_digest} (${evidence.provenance}) at ${evidence.observed_at}`;
}

export function renderReportV1(report: ReportV1): string {
  const { header, sections } = report;
  const lines: string[] = [];
  lines.push(
    `[${header.verdict ?? 'NO VERDICT'}] ${header.pack_id}@${header.pack_revision} (${header.pack_digest}) ${header.created_at}`,
  );
  lines.push(`task: ${header.task_id} (goal revision ${header.goal_revision})`);
  lines.push(`run: ${header.run_id} (mode ${header.mode})`);
  lines.push(
    `freshness: ${header.freshness ?? 'NOT_EVALUATED'}; workspace_fingerprint: ${header.workspace_fingerprint ?? '<none>'}`,
  );
  for (const override of header.overrides) {
    lines.push(
      `override: HUMAN_OVERRIDDEN by ${override.human} at ${override.created_at}; ` +
        `machine verdict remains ${override.original_verdict} (${override.reason})`,
    );
  }

  lines.push('');
  lines.push(`① 已独立验证 (${sections.verified.length})`);
  if (sections.verified.length === 0) {
    lines.push('  无');
  } else {
    for (const item of sections.verified) {
      lines.push(`  - ${item.criterion_id}: ${item.description}`);
      for (const check of item.checks) {
        lines.push(`    check ${check.check_id} [${check.provider}] PASS`);
        for (const evidence of check.evidence) lines.push(`      evidence ${renderEvidence(evidence)}`);
      }
    }
  }

  lines.push('');
  lines.push(`② 仅 Agent 自述 (${sections.selfReported.length})`);
  if (sections.selfReported.length === 0) {
    lines.push('  无');
  } else {
    for (const item of sections.selfReported) {
      lines.push(`  - ${item.criterion_id}: ${item.description}`);
      lines.push(`    checks: ${item.check_ids.join(', ')}`);
      lines.push('    note: 仅 Agent 自述，不构成独立证据');
    }
  }

  lines.push('');
  lines.push(`③ 无法自动验证 (${sections.unverifiable.length})`);
  if (sections.unverifiable.length === 0) {
    lines.push('  无');
  } else {
    for (const item of sections.unverifiable) {
      lines.push(`  - ${item.id}: ${item.description}`);
      lines.push(`    reason: ${item.reason}`);
    }
  }

  lines.push('');
  lines.push(`④ 失败或未知 (${sections.failedOrUnknown.length})`);
  if (sections.failedOrUnknown.length === 0) {
    lines.push('  无');
  } else {
    for (const item of sections.failedOrUnknown) {
      lines.push(`  - ${item.criterion_id}: ${item.description}`);
      lines.push(`    check ${item.check_id}: ${item.result}/${item.execution_status}`);
      lines.push(`    reason: ${item.reason}`);
      for (const evidence of item.evidence) lines.push(`    evidence ${renderEvidence(evidence)}`);
      lines.push(`    suggestion: ${item.suggestion}`);
    }
  }

  return `${lines.join('\n')}\n`;
}