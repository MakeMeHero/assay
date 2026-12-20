import test from 'node:test';
import assert from 'node:assert/strict';
import { CLAUDE_HOOK_PROFILE } from '../../claude-code/src/index.js';
import { CODEX_HOOK_PROFILE } from '../../codex/src/index.js';
import { CURSOR_HOOK_PROFILE } from '../../cursor/src/index.js';
import { QODER_CN_HOOK_PROFILE } from '../../qoder-cn/src/index.js';
import { WORKBUDDY_HOOK_PROFILE } from '../../workbuddy/src/index.js';
import { createHookContractAdapter } from './contract-kit.js';

const profiles = [
  CLAUDE_HOOK_PROFILE,
  CODEX_HOOK_PROFILE,
  CURSOR_HOOK_PROFILE,
  QODER_CN_HOOK_PROFILE,
  WORKBUDDY_HOOK_PROFILE,
] as const;

function comparable(observation: {
  verdict: string | null;
  action: string;
  enforced: boolean;
  completion_status: string | null;
  same_context_continued: boolean;
  active_verification: boolean;
  feedback: {
    summary: string;
    missing_conditions: Array<{
      check_id: string;
      criterion_id: string;
      expected: string;
      actual: string;
      execution_status: string;
      reason: string;
    }>;
  } | null;
}) {
  return {
    verdict: observation.verdict,
    action: observation.action,
    enforced: observation.enforced,
    completion_status: observation.completion_status,
    same_context_continued: observation.same_context_continued,
    active_verification: observation.active_verification,
    feedback: observation.feedback
      ? {
          summary: observation.feedback.summary,
          missing_conditions: observation.feedback.missing_conditions.map((condition) => ({
            check_id: condition.check_id,
            criterion_id: condition.criterion_id,
            expected: condition.expected,
            actual: condition.actual,
            execution_status: condition.execution_status,
            reason: condition.reason,
          })),
        }
      : null,
  };
}

for (const scenario of ['normal-pass', 'failed-return', 'unknown-review'] as const) {
  test(`new L2 hook adapters agree on controlled fixture: ${scenario}`, async () => {
    const observations = [];
    for (const profile of profiles) {
      const adapter = createHookContractAdapter(profile);
      const observation = await adapter.run(scenario);
      observations.push({ host: profile.host, value: comparable(observation) });
    }
    const [baseline, ...rest] = observations;
    assert.ok(baseline);
    for (const item of rest) {
      assert.deepEqual(
        item.value,
        baseline.value,
        `${item.host} diverged from ${baseline.host} on ${scenario}`,
      );
    }
  });
}
