import path from 'node:path';
import {
  computePackDigest,
  sha256,
  type AnswerVerificationPayload,
  type EvidenceProvider,
  type JudgeConfig,
  type VerificationPack,
} from '@assay/core';
import { validatePackDocument } from '@assay/schemas';
import type { Store } from '@assay/storage';
import type { GateHost } from './types.js';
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
    revision: 1,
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
        description: '同模型隔离评审的独立程度限制',
        reason: '同模型隔离评审只能降低共同盲区，不能完全消除；需要更强保证时改用 independent_model',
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

export interface AnswerGateInput {
  config: GateServiceConfig;
  workspace: string;
  question: string;
  answer: string;
  context?: string;
  completionRequestId?: string;
  host?: GateHost;
  repoId?: string;
  now?: () => string;
  providers?: Map<string, EvidenceProvider>;
  store?: Store;
  actor?: string;
}

export interface AnswerGateResult extends GateRunResult {
  completion_request_id: string;
  independence: JudgeConfig['independence'] | null;
}

export function deriveAnswerCompletionRequestId(input: {
  question: string;
  answer: string;
  context?: string;
  workspace: string;
}): string {
  const digest = sha256({
    version: 1,
    channel: 'answer',
    question: input.question,
    answer: input.answer,
    context: input.context?.trim() || null,
    workspace: path.resolve(input.workspace),
  });
  return `crq_${digest.slice('sha256:'.length)}`;
}

const ANSWER_HOST: GateHost = {
  host: 'mcp-only',
  hook_enabled: false,
  can_block_stop: false,
  can_resume_same_context: false,
};

export async function runAnswerGate(input: AnswerGateInput): Promise<AnswerGateResult> {
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (question.length === 0) throw new Error('answer verification requires a non-empty question');
  if (answer.length === 0) throw new Error('answer verification requires a non-empty answer');
  const context = input.context?.trim();
  const payload: AnswerVerificationPayload = {
    question,
    answer: input.answer,
    ...(context ? { context } : {}),
  };
  const completionRequestId =
    input.completionRequestId?.trim() ||
    deriveAnswerCompletionRequestId({ question, answer: input.answer, ...(context ? { context } : {}), workspace: input.workspace });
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
  });
  return {
    ...result,
    completion_request_id: result.completion_request.completion_request_id,
    independence: input.config.judge ? input.config.judge.independence ?? 'same_model_isolated' : null,
  };
}
