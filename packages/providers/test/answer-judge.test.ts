import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AnswerJudgment, Check, ProviderContext, VerificationPack } from '@assay/core';
import {
  DEFAULT_PROMPT_VERSION,
  LlmJudgeProvider,
  answerEvidenceDigest,
  buildJudgeMessages,
  collectAnswerEvidence,
  parseJudgeOutput,
  validateHostJudgment,
} from '../src/index.js';

function makePack(): VerificationPack {
  return {
    spec_version: '0.1.0',
    pack_id: 'answer-judge',
    revision: 1,
    task_id: 'answer-judge',
    task_goal: 'judge test',
    contract_id: 'answer-judge-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {},
    evidence_policy: { max_payload_bytes: 262144, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'enforce', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'tester',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

test('judge prompt v2 allows UNKNOWN when evidence cannot observe the claims', () => {
  assert.equal(DEFAULT_PROMPT_VERSION, 'answer-judge-v2');
  const messages = buildJudgeMessages({ question: 'q', answer: 'a' }, [], DEFAULT_PROMPT_VERSION);
  const system = messages[0]?.content ?? '';
  assert.match(system, /"result":"PASS"\|"FAIL"\|"UNKNOWN"/);
  assert.match(system, /Do NOT return FAIL merely because evidence is insufficient/);
  assert.match(system, /UNKNOWN when the supplied evidence cannot observe/);
  assert.match(messages[1]?.content ?? '', /\(no workspace evidence snippets were collected\)/);
});

test('judge prompt adds a claim coverage section only when claims exist', () => {
  const withClaims = buildJudgeMessages(
    { question: 'q', answer: 'a' },
    [],
    DEFAULT_PROMPT_VERSION,
    ['git 提交或仓库状态'],
  );
  assert.match(withClaims[1]?.content ?? '', /\[Claim coverage\]/);
  assert.match(withClaims[1]?.content ?? '', /git 提交或仓库状态/);
  const withoutClaims = buildJudgeMessages({ question: 'q', answer: 'a' }, [], DEFAULT_PROMPT_VERSION);
  assert.doesNotMatch(withoutClaims[1]?.content ?? '', /\[Claim coverage\]/);
});

test('parseJudgeOutput accepts UNKNOWN with empty evidence refs', () => {
  const parsed = parseJudgeOutput(
    '{"result":"UNKNOWN","reason":"git 操作无法从工作区证据观察","evidence_refs":[]}',
    new Set(['E1']),
  );
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.verdict?.result, 'UNKNOWN');
  assert.deepEqual(parsed.verdict?.evidence_refs, []);
});

test('parseJudgeOutput still rejects invalid evidence refs for UNKNOWN', () => {
  const parsed = parseJudgeOutput(
    '{"result":"UNKNOWN","reason":"missing git evidence","evidence_refs":["E9"]}',
    new Set(['E1']),
  );
  assert.match(parsed.error ?? '', /^JUDGE_INVALID_EVIDENCE_REFS/);
});

test('parseJudgeOutput keeps PASS strict and FAIL ref-free', () => {
  const pass = parseJudgeOutput(
    '{"result":"PASS","reason":"evidence supports it","evidence_refs":["E1"]}',
    new Set(['E1']),
  );
  assert.equal(pass.verdict?.result, 'PASS');
  const passNoRefs = parseJudgeOutput('{"result":"PASS","reason":"ok","evidence_refs":[]}', new Set(['E1']));
  assert.equal(passNoRefs.error, 'JUDGE_PASS_WITHOUT_EVIDENCE');
  const fail = parseJudgeOutput(
    '{"result":"FAIL","reason":"E1 contradicts the answer","evidence_refs":["E1"]}',
    new Set(['E1']),
  );
  assert.equal(fail.verdict?.result, 'FAIL');
});

test('validateHostJudgment accepts UNKNOWN with a matching digest', () => {
  const judgment: AnswerJudgment = {
    result: 'unknown' as AnswerJudgment['result'],
    reason: 'git 操作不在工作区证据内',
    evidence_refs: [],
    evidence_digest: 'digest-1',
  };
  const parsed = validateHostJudgment(judgment, new Set(['E1']), 'digest-1');
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.verdict?.result, 'UNKNOWN');
});

test('validateHostJudgment rejects digest mismatches and strict PASS violations', () => {
  const changed = validateHostJudgment(
    { result: 'UNKNOWN', reason: 'r', evidence_refs: [], evidence_digest: 'other' },
    new Set(['E1']),
    'digest-1',
  );
  assert.equal(changed.error, 'JUDGE_EVIDENCE_CHANGED');
  const passNoRefs = validateHostJudgment(
    { result: 'PASS', reason: 'r', evidence_refs: [], evidence_digest: 'digest-1' },
    new Set(['E1']),
    'digest-1',
  );
  assert.equal(passNoRefs.error, 'JUDGE_PASS_WITHOUT_EVIDENCE');
  const badRef = validateHostJudgment(
    { result: 'PASS', reason: 'r', evidence_refs: ['E9'], evidence_digest: 'digest-1' },
    new Set(['E1']),
    'digest-1',
  );
  assert.match(badRef.error ?? '', /^JUDGE_INVALID_EVIDENCE_REFS/);
});

test('LlmJudgeProvider maps a host UNKNOWN judgment to an UNKNOWN check output', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-judge-'));
  try {
    const answerPayload = { question: '这次提交做了什么？', answer: '已提交 abc1234。' };
    const evidence = await collectAnswerEvidence(workspace, answerPayload.answer, {
      include_snippets: true,
      max_evidence_chars: 12000,
    });
    const digest = answerEvidenceDigest(answerPayload, evidence, DEFAULT_PROMPT_VERSION);
    const ctx: ProviderContext = {
      workspace,
      allowed_roots: [workspace],
      pack_dir: workspace,
      run_id: 'run_test',
      task_id: 'answer-judge',
      pack: makePack(),
      signal: new AbortController().signal,
      now: () => '2026-01-01T00:00:00Z',
      answer: answerPayload,
      hostJudgment: {
        result: 'UNKNOWN',
        reason: 'git 操作无法从工作区证据观察',
        evidence_refs: [],
        evidence_digest: digest,
      },
    };
    const provider = new LlmJudgeProvider();
    const output = await provider.collect({} as Check, ctx);
    assert.equal(output.result, 'UNKNOWN');
    assert.equal(output.execution_status, 'COMPLETED');
    assert.match(output.reason, /^JUDGE_UNKNOWN: git 操作无法从工作区证据观察$/);
    const observation = output.observations?.[0];
    assert.equal(observation?.payload && (observation.payload as Record<string, unknown>).judge_result, 'UNKNOWN');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('LlmJudgeProvider rejects a stale evidence digest from the host', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'assay-answer-judge-'));
  try {
    const answerPayload = { question: 'q', answer: '已提交 abc1234。' };
    const ctx: ProviderContext = {
      workspace,
      allowed_roots: [workspace],
      pack_dir: workspace,
      run_id: 'run_test',
      task_id: 'answer-judge',
      pack: makePack(),
      signal: new AbortController().signal,
      now: () => '2026-01-01T00:00:00Z',
      answer: answerPayload,
      hostJudgment: {
        result: 'UNKNOWN',
        reason: 'r',
        evidence_refs: [],
        evidence_digest: 'stale-digest',
      },
    };
    const provider = new LlmJudgeProvider();
    const output = await provider.collect({} as Check, ctx);
    assert.equal(output.result, 'UNKNOWN');
    assert.match(output.reason, /^JUDGE_OUTPUT_UNUSABLE: JUDGE_EVIDENCE_CHANGED/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
