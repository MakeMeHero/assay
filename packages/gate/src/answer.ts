import path from 'node:path';
import {
  computePackDigest,
  sha256,
  type AnswerIndependence,
  type AnswerJudgment,
  type AnswerVerificationPayload,
  type EvidenceProvider,
  type Result,
  type VerdictState,
  type VerificationPack,
} from '@assay/core';
import {
  DEFAULT_MAX_EVIDENCE_CHARS,
  DEFAULT_PROMPT_VERSION,
  answerEvidenceDigest,
  buildJudgeMessages,
  collectAnswerEvidence,
  detectAnswerClaimDomains,
  evaluateAnswerReferences,
  normalizeAnswerCriteria,
  summarizeClaimDomains,
  withAnswerEvidenceCache,
} from '@assay/providers';
import { validatePackDocument } from '@assay/schemas';
import { Store } from '@assay/storage';
import type { GateHost, GateMissingCondition } from './types.js';
import {
  runGateWithPack,
  type GateRunResult,
  type GateServiceConfig,
} from './service.js';

export const ANSWER_PACK_ID = 'assay-answer-verify';
export const ANSWER_TASK_ID = 'assay-answer';
export const ANSWER_TASK_GOAL = 'AI 回复正确、完整地回答用户本轮问题，并有工作区证据支撑';

function buildBuiltinAnswerPack(): VerificationPack {
  const pack: VerificationPack = {
    spec_version: '0.2.0',
    pack_id: ANSWER_PACK_ID,
    revision: 2,
    task_id: ANSWER_TASK_ID,
    task_goal: ANSWER_TASK_GOAL,
    contract_id: 'assay-answer-contract',
    goal_revision: 1,
    scope: {
      include: ['**/*'],
      exclude: ['node_modules/**', '.git/**', '.assay/**', 'dist/**', 'coverage/**', '.next/**'],
    },
    fingerprint: {
      include: ['**/*'],
      exclude: ['node_modules/**', '.git/**', '.assay/**', 'dist/**', 'coverage/**', '.next/**', 'tmp/**', '.tmp/**'],
    },
    unverifiable: [
      {
        id: 'u-answer-judge-same-model',
        description: '同模型评审的独立程度限制',
        reason:
          '同模型隔离调用与会话内同模型新对话评审都可能与回答模型共享盲区；会话判定由宿主提交，Assay 无法验证其隔离性；需要更强保证时配置独立模型 judge',
      },
    ],
    criteria: [
      {
        id: 'c-answer-references',
        description: '回答引用的文件、行号与接口路径在工作区中真实存在',
        required: true,
        check_ids: ['check-answer-references'],
      },
      {
        id: 'c-answer-satisfies',
        description: '回答正确、完整地回答了用户问题，且结论有证据支撑',
        required: true,
        check_ids: ['check-answer-satisfaction'],
      },
    ],
    invariants: [],
    checks: [
      {
        id: 'check-answer-references',
        criterion_id: 'c-answer-references',
        provider: 'answer',
        params: {},
        expected_result: 'PASS',
        timeout_seconds: 60,
        side_effect: 'NONE',
        required: true,
      },
      {
        id: 'check-answer-satisfaction',
        criterion_id: 'c-answer-satisfies',
        provider: 'llm_judge',
        params: {},
        expected_result: 'PASS',
        timeout_seconds: 90,
        side_effect: 'NONE',
        required: true,
      },
    ],
    providers: {},
    evidence_policy: { max_payload_bytes: 1048576, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'frozen',
    approved_by: 'assay-builtin',
    approved_at: '2026-12-15T00:00:00.000Z',
  };
  pack.digest = computePackDigest(pack);
  return validatePackDocument(pack);
}

export const BUILTIN_ANSWER_PACK: VerificationPack = buildBuiltinAnswerPack();

export interface AnswerJudgeRequest {
  prompt_version: string;
  evidence_digest: string;
  system_prompt: string;
  user_prompt: string;
  allowed_refs: string[];
  output_format: string;
  references: {
    result: Result;
    reason: string;
  };
}

export interface AnswerJudgeRequiredResult {
  status: 'JUDGE_REQUIRED';
  completion_request_id: string;
  judge_request: AnswerJudgeRequest;
  next: string;
}

export interface AnswerGateInput {
  config: GateServiceConfig;
  workspace: string;
  question: string;
  answer: string;
  /** Explicit acceptance points the reply must satisfy; bound into the evidence digest and shown to the judge. */
  criteria?: string[];
  context?: string;
  completionRequestId?: string;
  judgment?: AnswerJudgment;
  host?: GateHost;
  repoId?: string;
  now?: () => string;
  providers?: Map<string, EvidenceProvider>;
  store?: Store;
  actor?: string;
}

export interface AnswerGateResult extends GateRunResult {
  status: 'FINAL';
  completion_request_id: string;
  independence: AnswerIndependence | null;
  footer_markdown: string;
}

export type AnswerVerifyResult = AnswerGateResult | AnswerJudgeRequiredResult;

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

const POINT_MIN_CHARS = 10;
const POINT_DEFAULT_MAX_CHARS = 40;
const POINT_CHECK_MAX_CHARS = 60;
const POINT_PUNCTUATION = '。！？；，、：';

const DANGLING_END_PATTERN =
  /(?:因为|所以|但是|不过|然而|而且|并且|如果|那么|以及|或者|还是|而是|同时|比如|例如|包括|其中|对于|关于|并非|并将|并把|以便|从而|因此|由于)$/u;

function stripPointEdges(value: string): string {
  return value.replace(/^[\s。！？；，、：]+/u, '').replace(/[\s。！？；，、：]+$/u, '');
}

function normalizeSummaryText(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/…+/g, ' ')
    .replace(/\.{3,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitCompleteSegments(value: string, separators: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    current += char;
    if ('（(「『【['.includes(char)) {
      depth += 1;
      continue;
    }
    if ('）)」』】]'.includes(char)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && separators.includes(char)) {
      parts.push(current);
      current = '';
    }
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function pickCompletePrefix(parts: string[], budget: number): string {
  const selected: string[] = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const candidate = [...selected, part].join('').trim();
    if (stripPointEdges(candidate).length > budget) break;
    selected.push(part);
  }
  while (selected.length > 0) {
    const last = stripPointEdges(selected[selected.length - 1] ?? '');
    if (!last || DANGLING_END_PATTERN.test(last)) {
      selected.pop();
      continue;
    }
    break;
  }
  return stripPointEdges(selected.join(''));
}

const LEADING_ARTIFACT_PATTERN =
  /^(?:[A-Za-z]:[\\/]|[A-Za-z][A-Za-z0-9+.-]*:\/\/|[\\/]|(?:[\w.@~-]+[\\/])+|@[\w.-]+$)/;

/**
 * Drops leading path / URL / @mention tokens so a question that opens with a
 * file location can still be summarized by its first complete clause.
 */
function stripLeadingArtifacts(value: string): string {
  let current = value.trim();
  for (let guard = 0; guard < 8 && current.length > 0; guard += 1) {
    const token = current.split(/\s+/)[0] ?? '';
    if (!LEADING_ARTIFACT_PATTERN.test(token)) break;
    current = current.slice(token.length).trimStart();
  }
  return current;
}

function pickCompletePoint(cleaned: string, label: string, budget: number, maxChars: number): string | undefined {
  if (cleaned.length <= budget) {
    const full = `${label}${cleaned}。`;
    if (full.length >= POINT_MIN_CHARS) return full;
  }
  for (const separators of ['。！？；', '，、：']) {
    const parts = splitCompleteSegments(cleaned, separators);
    if (parts.length <= 1) continue;
    const picked = pickCompletePrefix(parts, budget);
    if (!picked) continue;
    const candidate = `${label}${picked}。`;
    if (candidate.length >= POINT_MIN_CHARS && candidate.length <= maxChars) return candidate;
  }
  return undefined;
}

function completePoint(prefix: string, body: string, maxChars: number, fallbackBody: string): string {
  const label = `${prefix}：`;
  const budget = maxChars - label.length - 1;
  const fallback = `${label}${stripPointEdges(fallbackBody)}。`;
  if (budget <= 0) return fallback.slice(0, maxChars);
  const cleaned = stripPointEdges(normalizeSummaryText(body));
  const candidates = [cleaned, stripLeadingArtifacts(cleaned)].filter(
    (item, index, all) => item.length > 0 && all.indexOf(item) === index,
  );
  for (const candidate of candidates) {
    const point = pickCompletePoint(candidate, label, budget, maxChars);
    if (point) return point;
  }
  return fallback;
}

function escapePoint(value: string): string {
  return escapeCell(value).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface AnswerFooterCheck {
  check_id: string;
  actual: Result;
  reason: string;
}

const JUDGE_ERROR_POINTS: Record<string, string> = {
  JUDGE_NOT_CONFIGURED: '未配置评审模型',
  JUDGE_API_KEY_MISSING: '缺少评审模型 Key',
  JUDGE_TIMEOUT: '评审模型请求超时',
  JUDGE_NETWORK_ERROR: '评审模型网络请求失败',
  JUDGE_HTTP_ERROR: '评审模型接口返回错误',
  JUDGE_INVALID_RESPONSE: '评审模型响应无法解析',
  JUDGE_MISSING_REASON: '评审未给出判定理由',
  JUDGE_EVIDENCE_CHANGED: '工作区证据已变化或未绑定',
  JUDGE_STAGE_NOT_ISSUED: '未找到匹配的第一阶段评审请求（需先运行第一阶段获取 JUDGE_REQUIRED）',
};

function translateReferenceDetail(detail: string): string {
  return detail
    .replace(/missing file:\s*/g, '引用的文件不存在：')
    .replace(/line out of range:\s*/g, '引用的行号超出文件范围：')
    .replace(/route\/interface not found in workspace:\s*/g, '提到的接口在工作区中未找到：')
    .replace(/\s*\(outside workspace\)/g, '（位于工作区之外）')
    .replace(/\s*\(file has (\d+) lines\)/g, '（文件共 $1 行）')
    .replace(/;\s*/g, '；');
}

function describeReferencesPoint(actual: Result, reason: string): string {
  const trimmed = reason.trim();
  if (actual === 'PASS') {
    if (trimmed.startsWith('NO_EXPLICIT_REFERENCES')) {
      return '回复未引用具体文件或接口';
    }
    return '引用的文件与接口均在工作区真实存在';
  }
  if (actual === 'FAIL') {
    const prefix = 'ANSWER_REFERENCE_NOT_FOUND:';
    if (trimmed.startsWith(prefix)) {
      const translated = translateReferenceDetail(trimmed.slice(prefix.length).trim());
      const parts = translated.split('；').filter((item) => item.trim().length > 0);
      const kind = parts[0]?.split('：')[0]?.trim();
      if (kind) return parts.length > 1 ? `未通过，${kind}等${parts.length}项` : `未通过，${kind}`;
    }
    return '未通过，引用与工作区不一致';
  }
  if (trimmed.startsWith('EVIDENCE_SCAN_INCOMPLETE')) {
    return '无法完成，工作区扫描被截断';
  }
  return '无法完成，缺少可靠核对结果';
}

function describeSemanticPoint(actual: Result, reason: string): string {
  const trimmed = reason.trim();
  if (actual === 'PASS') {
    const detail = trimmed.startsWith('JUDGE_PASS:') ? trimmed.slice('JUDGE_PASS:'.length).trim() : '';
    return detail ? `通过，${detail}` : '通过，回复与问题一致';
  }
  if (actual === 'FAIL') {
    const detail = trimmed.startsWith('JUDGE_FAIL:') ? trimmed.slice('JUDGE_FAIL:'.length).trim() : '';
    return detail ? `未通过，${detail}` : '未通过，回复不满足用户问题';
  }
  if (trimmed.startsWith('JUDGE_UNKNOWN:')) {
    const detail = trimmed.slice('JUDGE_UNKNOWN:'.length).trim();
    return detail ? `无法确认，${detail}` : '无法确认，证据无法覆盖回复的核心主张';
  }
  if (trimmed.startsWith('JUDGE_OUTPUT_UNUSABLE:')) {
    const detail = trimmed.slice('JUDGE_OUTPUT_UNUSABLE:'.length).trim();
    const separator = detail.indexOf(':');
    const code = separator >= 0 ? detail.slice(0, separator).trim() : detail;
    const remainder = separator >= 0 ? detail.slice(separator + 1).trim() : '';
    if (code === 'JUDGE_INVALID_EVIDENCE_REFS') return `无法确认：证据标签不存在（${remainder}）`;
    if (code === 'JUDGE_PASS_WITHOUT_EVIDENCE') {
      // Distinguish "the reply cited nothing" (PASS is structurally impossible) from "the judge skipped the refs it had".
      return /no workspace evidence snippets/i.test(remainder)
        ? '无法确认：回复未引用可核对的工作区内容'
        : '无法确认：评审称通过但缺证据引用';
    }
    if (code === 'JUDGE_INVALID_RESULT') return '无法确认：评审结果非法';
    return `无法确认：${JUDGE_ERROR_POINTS[code] ?? '评审输出无法使用'}`;
  }
  for (const [code, text] of Object.entries(JUDGE_ERROR_POINTS)) {
    if (trimmed.startsWith(code)) return `无法确认：${text}`;
  }
  return '无法确认：未获得可靠评审结论';
}

export function buildAnswerFooter(input: {
  verdict: VerdictState;
  question: string;
  answer: string;
  checks?: AnswerFooterCheck[];
  missing?: GateMissingCondition[];
}): string {
  const checks = input.checks ?? [];
  const missing = input.missing ?? [];
  const checkFor = (checkId: string): AnswerFooterCheck => {
    const found = checks.find((item) => item.check_id === checkId);
    if (found) return found;
    const gap = missing.find((item) => item.check_id === checkId);
    if (gap) return { check_id: checkId, actual: gap.actual, reason: gap.reason };
    return { check_id: checkId, actual: 'UNKNOWN', reason: 'CHECK_RECORD_MISSING' };
  };
  const references = checkFor('check-answer-references');
  const satisfaction = checkFor('check-answer-satisfaction');
  const basis = `引用检查 ${references.actual}；语义检查 ${satisfaction.actual}`;
  const conclusion =
    input.verdict === 'PASS'
      ? '回复满足用户问题'
      : input.verdict === 'FAILED'
        ? '回复未满足用户问题'
        : '无法判断是否满足用户问题';
  const semanticFallback =
    satisfaction.actual === 'PASS'
      ? '通过，回复正确回答了用户问题'
      : satisfaction.actual === 'FAIL'
        ? '未通过，回复未能满足用户问题'
        : '无法确认，缺少可靠评审结论';
  const points = [
    completePoint('问题', input.question, POINT_DEFAULT_MAX_CHARS, '已概括用户本轮问题'),
    completePoint('回复', input.answer, POINT_DEFAULT_MAX_CHARS, '已概括本轮回复内容'),
    completePoint(
      '引用',
      describeReferencesPoint(references.actual, references.reason),
      POINT_CHECK_MAX_CHARS,
      '引用检查已经完成',
    ),
    completePoint(
      '语义',
      describeSemanticPoint(satisfaction.actual, satisfaction.reason),
      POINT_CHECK_MAX_CHARS,
      semanticFallback,
    ),
    completePoint('结论', conclusion, POINT_DEFAULT_MAX_CHARS, '已给出最终判定结论'),
  ];
  const detailRows = points.map(
    (point, index) => `| ${index === 0 ? '判定依据' : ''} | ${escapePoint(`${index + 1}. ${point}`)} |`,
  );
  return [
    '| Assay 回复验证 | 结果 |',
    '| --- | --- |',
    `| 验证结果 | ${input.verdict} |`,
    `| 条件验证 | ${escapeCell(basis)} |`,
    ...detailRows,
  ].join('\n');
}

export function deriveAnswerCompletionRequestId(input: {
  question: string;
  answer: string;
  context?: string;
  workspace: string;
  evidenceDigest?: string;
  requestNamespace?: string;
  judgment?: AnswerJudgment;
}): string {
  const digest = sha256({
    version: 1,
    channel: 'answer',
    question: input.question,
    answer: input.answer,
    context: input.context?.trim() || null,
    workspace: path.resolve(input.workspace),
    evidence_digest: input.evidenceDigest ?? null,
    request_namespace: input.requestNamespace?.trim() || null,
    ...(input.judgment
      ? {
          judgment: {
            result: input.judgment.result,
            reason: input.judgment.reason,
            evidence_refs: input.judgment.evidence_refs,
            evidence_digest: input.judgment.evidence_digest ?? null,
            model: input.judgment.model ?? null,
          },
        }
      : {}),
  });
  return `crq_${digest.slice('sha256:'.length)}`;
}

function normalizeJudgment(input: AnswerJudgment): AnswerJudgment {
  const model = typeof input.model === 'string' && input.model.trim().length > 0 ? input.model.trim() : undefined;
  return {
    result: input.result,
    reason: typeof input.reason === 'string' ? input.reason.trim() : '',
    ...(typeof input.evidence_digest === 'string' ? { evidence_digest: input.evidence_digest.trim() } : {}),
    evidence_refs: Array.isArray(input.evidence_refs)
      ? input.evidence_refs.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item.length > 0)
      : [],
    ...(model ? { model } : {}),
  };
}

const ANSWER_HOST: GateHost = {
  host: 'mcp-only',
  hook_enabled: false,
  can_block_stop: false,
  can_resume_same_context: false,
};

async function withAnswerStore<T>(
  input: AnswerGateInput,
  fn: (store: Store) => Promise<T> | T,
): Promise<T> {
  if (input.store) return fn(input.store);
  const store = new Store(input.config.database);
  try {
    return await fn(store);
  } finally {
    store.close();
  }
}

async function prepareJudgeRequired(input: {
  payload: AnswerVerificationPayload;
  workspace: string;
  completionRequestId?: string;
  references: { result: Result; reason: string };
  store: Store;
}): Promise<AnswerJudgeRequiredResult> {
  const evidence = await collectAnswerEvidence(input.workspace, input.payload.answer, {
    include_snippets: true,
    max_evidence_chars: DEFAULT_MAX_EVIDENCE_CHARS,
  });
  const claimSummary = summarizeClaimDomains(detectAnswerClaimDomains(input.payload.answer));
  const messages = buildJudgeMessages(input.payload, evidence.snippets, DEFAULT_PROMPT_VERSION, claimSummary);
  const evidenceDigest = answerEvidenceDigest(input.payload, evidence, DEFAULT_PROMPT_VERSION);
  input.store.recordAnswerJudgeRequest({
    evidence_digest: evidenceDigest,
    question_digest: sha256(input.payload.question),
    answer_digest: sha256(input.payload.answer),
    completion_request_id: deriveAnswerCompletionRequestId({
      question: input.payload.question,
      answer: input.payload.answer,
      ...(input.payload.context ? { context: input.payload.context } : {}),
      workspace: input.workspace,
      evidenceDigest,
      ...(input.completionRequestId ? { requestNamespace: input.completionRequestId } : {}),
    }),
  });
  const systemPrompt = [
    (messages.find((message) => message.role === 'system')?.content ?? '').replace(
      ',"evidence_refs":["E1"]}',
      `,"evidence_refs":["E1"],"evidence_digest":"${evidenceDigest}"}`,
    ),
    `Return the evidence_digest field unchanged as ${evidenceDigest}.`,
  ].join('\n');
  const userPrompt = messages.find((message) => message.role === 'user')?.content ?? '';
  const completionRequestId = deriveAnswerCompletionRequestId({
    question: input.payload.question,
    answer: input.payload.answer,
    ...(input.payload.context ? { context: input.payload.context } : {}),
    workspace: input.workspace,
    evidenceDigest,
    ...(input.completionRequestId ? { requestNamespace: input.completionRequestId } : {}),
  });
  return {
    status: 'JUDGE_REQUIRED',
    completion_request_id: completionRequestId,
    judge_request: {
      prompt_version: DEFAULT_PROMPT_VERSION,
      evidence_digest: evidenceDigest,
      system_prompt: systemPrompt,
      user_prompt: userPrompt,
      allowed_refs: evidence.snippets.map((snippet) => snippet.label),
      output_format: `{"result":"PASS"|"FAIL"|"UNKNOWN","reason":"<concise justification>","evidence_refs":["E1"],"evidence_digest":"${evidenceDigest}"}`,
      references: input.references,
    },
    next: [
      'Open a FRESH isolated conversation with the same model and pass only system_prompt and user_prompt; parse its JSON judgment including the exact evidence_digest, then call assay_answer_verify again with the same question/answer plus judgment.',
      'The judge may return UNKNOWN when the supplied evidence cannot cover the answer claims; submit it unchanged instead of forcing PASS/FAIL.',
      // A reply that cites nothing yields no evidence, so PASS is impossible; say so instead of letting the host expect it.
      ...(evidence.snippets.length === 0
        ? ['No workspace evidence snippets were collected from this reply, so the judge cannot return PASS; it may still return FAIL when part of the question or a listed criterion is unaddressed, otherwise UNKNOWN.']
        : []),
    ].join(' '),
  };
}

export async function runAnswerGate(input: AnswerGateInput): Promise<AnswerVerifyResult> {
  return withAnswerEvidenceCache(() => runAnswerGateUncached(input));
}

async function runAnswerGateUncached(input: AnswerGateInput): Promise<AnswerVerifyResult> {
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (question.length === 0) throw new Error('answer verification requires a non-empty question');
  if (answer.length === 0) throw new Error('answer verification requires a non-empty answer');
  const context = input.context?.trim();
  const criteria = normalizeAnswerCriteria(input.criteria);
  const payload: AnswerVerificationPayload = {
    question,
    answer: input.answer,
    ...(context ? { context } : {}),
    ...(criteria ? { criteria } : {}),
  };
  const judgeConfigured = Boolean(input.config.judge);
  const judgment = input.judgment ? normalizeJudgment(input.judgment) : undefined;
  const hostJudgment = judgeConfigured ? undefined : judgment;

  if (!judgeConfigured && !hostJudgment) {
    const references = await evaluateAnswerReferences(input.workspace, payload);
    if (references.result !== 'FAIL') {
      return withAnswerStore(input, (store) =>
        prepareJudgeRequired({
          payload,
          workspace: input.workspace,
          ...(input.completionRequestId ? { completionRequestId: input.completionRequestId } : {}),
          references: { result: references.result, reason: references.reason },
          store,
        }),
      );
    }
    // Cited references are already deterministically FAILED; the semantic check
    // cannot change the overall verdict, so finalize without asking for a judge.
  }

  const completionRequestId = deriveAnswerCompletionRequestId({
      question,
      answer: input.answer,
      ...(context ? { context } : {}),
      workspace: input.workspace,
      ...(hostJudgment?.evidence_digest ? { evidenceDigest: hostJudgment.evidence_digest } : {}),
      ...(input.completionRequestId ? { requestNamespace: input.completionRequestId } : {}),
      ...(hostJudgment ? { judgment: hostJudgment } : {}),
    });
  const hostJudgmentIssued =
    hostJudgment && hostJudgment.evidence_digest
      ? await withAnswerStore(input, (store) =>
          store.hasAnswerJudgeRequest(
            hostJudgment.evidence_digest as string,
            sha256(payload.question),
            sha256(payload.answer),
          ),
        )
      : undefined;
  const result = await runGateWithPack(BUILTIN_ANSWER_PACK, input.workspace, {
    config: input.config,
    workspace: input.workspace,
    mode: 'audit',
    completionRequestId,
    repoId: input.repoId ?? 'default',
    host: input.host ?? ANSWER_HOST,
    ...(input.now ? { now: input.now } : {}),
    ...(input.providers ? { providers: input.providers } : {}),
    ...(input.store ? { store: input.store } : {}),
    actor: input.actor ?? 'assay-answer',
    answer: payload,
    ...(hostJudgment ? { hostJudgment } : {}),
    ...(hostJudgmentIssued !== undefined ? { hostJudgmentIssued } : {}),
  });
  const independence: AnswerIndependence | null = judgeConfigured
    ? (input.config.judge?.independence ?? 'same_model_isolated')
    : hostJudgment
      ? 'same_model_host_isolated'
      : null;
  const footer = buildAnswerFooter({
    verdict: result.verdict.verdict,
    question,
    answer: input.answer,
    checks: (result.report?.checks ?? []).map((check) => ({
      check_id: check.check_id,
      actual: check.result,
      reason: check.reason,
    })),
    missing: result.decision.feedback.missing_conditions,
  });
  return {
    ...result,
    status: 'FINAL',
    completion_request_id: result.completion_request.completion_request_id,
    independence,
    footer_markdown: footer,
  };
}
