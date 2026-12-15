import { loadConfig } from './config.js';
import { UsageError, type ParsedArgs } from './args.js';
import { resolveWorkspace } from './support.js';
import { verdictExit } from './commands-manage.js';
import { runAnswerGate } from '@assay/gate';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString('utf8');
}

interface AnswerInputDocument {
  question: string;
  answer: string;
  context?: string;
  workspace?: string;
  completion_request_id?: string;
}

function parseAnswerInput(raw: string): AnswerInputDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new UsageError(`answer verify expects JSON on stdin: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError('answer verify input must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const question = typeof record.question === 'string' ? record.question.trim() : '';
  const answer = typeof record.answer === 'string' ? record.answer.trim() : '';
  if (question.length === 0) throw new UsageError('answer verify requires a non-empty "question"');
  if (answer.length === 0) throw new UsageError('answer verify requires a non-empty "answer"');
  const optional = (key: string): string | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new UsageError(`answer verify field "${key}" must be a non-empty string when provided`);
    }
    return value.trim();
  };
  const context = optional('context');
  const workspace = optional('workspace');
  const completionRequestId = optional('completion_request_id');
  return {
    question,
    answer,
    ...(context ? { context } : {}),
    ...(workspace ? { workspace } : {}),
    ...(completionRequestId ? { completion_request_id: completionRequestId } : {}),
  };
}

export async function commandAnswerVerify(cwd: string, parsed: ParsedArgs): Promise<number> {
  const config = loadConfig(cwd);
  const input = parseAnswerInput(await readStdin());
  const workspaceArgument = parsed.flags.get('workspace') ?? input.workspace ?? '.';
  const workspace = await resolveWorkspace(workspaceArgument, cwd, config.workspaceRoots);
  const result = await runAnswerGate({
    config: {
      database: config.database,
      evidenceDir: config.evidenceDir,
      workspaceRoots: config.workspaceRoots,
      ...(config.judge ? { judge: config.judge } : {}),
    },
    workspace,
    question: input.question,
    answer: input.answer,
    ...(input.context ? { context: input.context } : {}),
    ...(input.completion_request_id ? { completionRequestId: input.completion_request_id } : {}),
    actor: 'assay-cli',
  });
  const decision = result.decision;
  if (parsed.booleans.has('json')) {
    process.stdout.write(
      `${JSON.stringify({
        run_id: result.run_id,
        completion_request_id: result.completion_request_id,
        reused: result.reused,
        verdict: decision.verdict,
        workspace_fingerprint: result.verdict.evidence_scope.workspace_fingerprint,
        independence: result.independence,
        decision,
      })}\n`,
    );
    return verdictExit(decision.verdict);
  }
  process.stdout.write(`run_id:             ${result.run_id}\n`);
  process.stdout.write(`completion_request: ${result.completion_request_id}\n`);
  process.stdout.write(`verdict:            ${decision.verdict}\n`);
  process.stdout.write(`action:             ${decision.action}\n`);
  process.stdout.write(`independence:       ${result.independence ?? 'judge not configured'}\n`);
  process.stdout.write(`completion_status:  ${decision.completion_status}\n`);
  process.stdout.write(`summary:            ${decision.feedback.summary}\n`);
  for (const condition of decision.feedback.missing_conditions) {
    process.stdout.write(
      `  - ${condition.check_id}: expected ${condition.expected}, actual ${condition.actual}/${condition.execution_status}; ${condition.reason}\n`,
    );
  }
  process.stdout.write(`next:               ${decision.feedback.next_action}\n`);
  return verdictExit(decision.verdict);
}
