import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { computePackDigest } from '@assay/core';
import { compilePackTemplate, compilePackWithDraft, type ModelDraft } from '@assay/compiler';
import { isInside } from '@assay/providers';
import { buildReportV1, renderReportV1 } from '@assay/runtime';
import type { Store } from '@assay/storage';
import type {
  AnswerGateInput,
  AnswerGateResult,
  GateRunInput,
  GateRunResult,
  GateServiceConfig,
} from '@assay/gate';
import { runAnswerGate, runGate } from '@assay/gate';
import { stringify } from 'yaml';

export type GateRunner = (input: GateRunInput) => Promise<GateRunResult>;

export interface McpContext {
  cwd: string;
  config: GateServiceConfig | null;
  store: Store | null;
  now?: () => string;
  gateRunner?: GateRunner;
  answerGateRunner?: (input: AnswerGateInput) => Promise<AnswerGateResult>;
}

export class McpToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
  }
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export const FORBIDDEN_TOOL_NAMES = [
  'pack_approve',
  'verdict_set',
  'evidence_trust_override',
  'policy_disable',
] as const;

export const MCP_TOOL_NAMES = [
  'assay_task_start',
  'assay_pack_propose',
  'assay_pack_get',
  'assay_claim_submit',
  'assay_verify',
  'assay_answer_verify',
  'assay_verdict_get',
  'assay_report_get',
] as const;

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'assay_task_start',
    description:
      'Create an Assay task for this goal. Idempotent when the task_id already exists with the same goal.',
    inputSchema: objectSchema(
      {
        goal: { type: 'string', description: 'The task goal in the user/agent words.' },
        task_id: { type: 'string', description: 'Optional stable task id.' },
        goal_revision: { type: 'integer', minimum: 1 },
      },
      ['goal'],
    ),
  },
  {
    name: 'assay_pack_propose',
    description:
      'Compile a draft Verification Pack from the task goal and workspace. The draft is not approved and cannot run until a human freezes it.',
    inputSchema: objectSchema(
      {
        task_id: { type: 'string' },
        workspace: { type: 'string' },
        forbid_lockfile_changes: { type: 'boolean' },
        criteria: { type: 'array' },
        checks: { type: 'array' },
        unverifiable: { type: 'array' },
      },
      ['task_id'],
    ),
  },
  {
    name: 'assay_pack_get',
    description: 'Read a registered Pack or the most recent proposal for it.',
    inputSchema: objectSchema(
      {
        pack_id: { type: 'string' },
        revision: { type: 'integer', minimum: 1 },
      },
      ['pack_id'],
    ),
  },
  {
    name: 'assay_claim_submit',
    description:
      'Record an Agent completion claim. Claims are always SELF_REPORTED and never count as independent evidence.',
    inputSchema: objectSchema(
      {
        task_id: { type: 'string' },
        statement: { type: 'string' },
      },
      ['task_id', 'statement'],
    ),
  },
  {
    name: 'assay_verify',
    description:
      'Run a frozen Pack against the workspace and return the verdict plus gate decision. MCP verification is always non-blocking audit mode.',
    inputSchema: objectSchema(
      {
        pack: { type: 'string', description: 'Path to the frozen Pack file.' },
        workspace: { type: 'string' },
        completion_request_id: { type: 'string' },
      },
      ['pack', 'workspace'],
    ),
  },
  {
    name: 'assay_answer_verify',
    description:
      'Verify whether a draft answer satisfies the user question before sending it. Use for EVERY final reply, including read-only Q&A, code lookup and explanations; no file changes are required. Checks cited files/routes against the workspace and runs an isolated same-model judge call. Audit-only; report the returned verdict and run_id.',
    inputSchema: objectSchema(
      {
        question: { type: 'string', description: 'The user question verbatim for this turn.' },
        answer: { type: 'string', description: 'The final answer you plan to send to the user.' },
        workspace: { type: 'string', description: 'Workspace root; defaults to the MCP server cwd.' },
        context: {
          type: 'string',
          description:
            'Optional minimal prior context (for example the previous user question) only when this question cannot be understood alone. Never pass the full conversation history or internal reasoning.',
        },
        completion_request_id: { type: 'string' },
      },
      ['question', 'answer'],
    ),
  },
  {
    name: 'assay_verdict_get',
    description: 'Read the machine verdict, human overrides, gate decision and claims for a run.',
    inputSchema: objectSchema({ run_id: { type: 'string' } }, ['run_id']),
  },
  {
    name: 'assay_report_get',
    description: 'Read the four-section report v1 for a run.',
    inputSchema: objectSchema({ run_id: { type: 'string' } }, ['run_id']),
  },
];

function requireStore(context: McpContext): Store {
  if (!context.store) {
    throw new McpToolError('ASSAY_NOT_INITIALIZED', 'assay.config.json not found; run "assay init" in the project');
  }
  return context.store;
}

function requireConfig(context: McpContext): GateServiceConfig {
  if (!context.config) {
    throw new McpToolError('ASSAY_NOT_INITIALIZED', 'assay.config.json not found; run "assay init" in the project');
  }
  return context.config;
}

async function realpathOrThrow(target: string, code: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    throw new McpToolError(code, `path does not exist: ${target}`);
  }
}

async function resolveInsideRoots(context: McpContext, input: string, what: string): Promise<string> {
  const config = requireConfig(context);
  const absolute = path.resolve(context.cwd, input);
  const resolved = await realpathOrThrow(absolute, 'PATH_NOT_FOUND');
  const info = await stat(resolved);
  if (what === 'workspace' && !info.isDirectory()) {
    throw new McpToolError('NOT_A_DIRECTORY', `workspace is not a directory: ${resolved}`);
  }
  const roots = await Promise.all(
    config.workspaceRoots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return path.resolve(root);
      }
    }),
  );
  if (!roots.some((root) => isInside(root, resolved))) {
    throw new McpToolError('OUTSIDE_WORKSPACE_ROOTS', `${what} ${resolved} is outside config.workspace_roots`);
  }
  return resolved;
}

function proposalDirectory(context: McpContext): string {
  const config = requireConfig(context);
  const base = config.database === ':memory:' ? path.join(context.cwd, '.assay') : path.dirname(config.database);
  return path.join(base, 'proposals');
}

function proposalFile(context: McpContext, packId: string, revision: number): string {
  const safe = packId.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(proposalDirectory(context), `${safe}@${revision}.json`);
}

function textResult(value: unknown, options: { isError?: boolean } = {}): McpToolResult {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: typeof value === 'string' ? undefined : value,
    ...(options.isError ? { isError: true } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function requiredString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new McpToolError('INVALID_PARAMS', `${name} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new McpToolError('INVALID_PARAMS', `${name} must be a non-empty string when provided`);
  }
  return value.trim();
}

export async function callMcpTool(
  toolName: string,
  rawArguments: unknown,
  context: McpContext,
): Promise<McpToolResult> {
  if ((FORBIDDEN_TOOL_NAMES as readonly string[]).includes(toolName)) {
    context.store?.audit('assay-mcp', 'MCP_FORBIDDEN_TOOL', toolName, {});
    return textResult(
      { error: 'FORBIDDEN_TOOL', tool: toolName, message: 'this tool is not exposed to the verified Agent' },
      { isError: true },
    );
  }
  const args = asRecord(rawArguments);
  try {
    switch (toolName) {
      case 'assay_task_start':
        return await toolTaskStart(args, context);
      case 'assay_pack_propose':
        return await toolPackPropose(args, context);
      case 'assay_pack_get':
        return await toolPackGet(args, context);
      case 'assay_claim_submit':
        return await toolClaimSubmit(args, context);
      case 'assay_verify':
        return await toolVerify(args, context);
      case 'assay_answer_verify':
        return await toolAnswerVerify(args, context);
      case 'assay_verdict_get':
        return await toolVerdictGet(args, context);
      case 'assay_report_get':
        return await toolReportGet(args, context);
      default:
        throw new McpToolError('UNKNOWN_TOOL', `unknown tool: ${toolName}`);
    }
  } catch (error) {
    if (error instanceof McpToolError) {
      return textResult({ error: error.code, message: error.message, tool: toolName }, { isError: true });
    }
    const message = error instanceof Error ? error.message : String(error);
    return textResult({ error: 'TOOL_ERROR', message, tool: toolName }, { isError: true });
  }
}

async function toolTaskStart(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  const config = requireConfig(context);
  const goal = requiredString(args, 'goal');
  const taskId = optionalString(args, 'task_id');
  const goalRevision = args.goal_revision === undefined ? 1 : Number(args.goal_revision);
  if (!Number.isInteger(goalRevision) || goalRevision < 1) {
    throw new McpToolError('INVALID_PARAMS', 'goal_revision must be a positive integer');
  }
  if (taskId) {
    const existing = store.getTask(taskId);
    if (existing) {
      if (existing.goal !== goal) {
        throw new McpToolError(
          'TASK_GOAL_MISMATCH',
          `task ${taskId} already exists with a different goal; use a new goal revision`,
        );
      }
      return textResult({ task: existing, created: false });
    }
  }
  const task = store.createTask({
    task_id: taskId,
    goal,
    goal_revision: goalRevision,
    workspace_roots: config.workspaceRoots,
    actor: 'assay-mcp',
  });
  return textResult({ task, created: true });
}

async function toolPackPropose(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  requireConfig(context);
  const taskId = requiredString(args, 'task_id');
  const task = store.getTask(taskId);
  if (!task) throw new McpToolError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
  const workspace = args.workspace
    ? await resolveInsideRoots(context, String(args.workspace), 'workspace')
    : await resolveInsideRoots(context, '.', 'workspace');
  const forbidLockfileChanges = args.forbid_lockfile_changes === true;
  const draft: ModelDraft = {};
  if (args.criteria !== undefined) {
    if (!Array.isArray(args.criteria)) throw new McpToolError('INVALID_PARAMS', 'criteria must be an array');
    draft.criteria = args.criteria as ModelDraft['criteria'];
  }
  if (args.checks !== undefined) {
    if (!Array.isArray(args.checks)) throw new McpToolError('INVALID_PARAMS', 'checks must be an array');
    draft.checks = args.checks as ModelDraft['checks'];
  }
  if (args.unverifiable !== undefined) {
    if (!Array.isArray(args.unverifiable)) throw new McpToolError('INVALID_PARAMS', 'unverifiable must be an array');
    draft.unverifiable = args.unverifiable as ModelDraft['unverifiable'];
  }
  const hasDraft = Object.keys(draft).length > 0;
  const result = hasDraft
    ? await compilePackWithDraft(
        {
          task_id: task.task_id,
          goal: task.goal,
          goal_revision: task.goal_revision,
          workspace,
          forbid_lockfile_changes: forbidLockfileChanges,
        },
        draft,
      )
    : compilePackTemplate({
        task_id: task.task_id,
        goal: task.goal,
        goal_revision: task.goal_revision,
        workspace,
        forbid_lockfile_changes: forbidLockfileChanges,
      });
  if (!result.pack) {
    return textResult({ error: 'PACK_COMPILE_FAILED', issues: result.issues }, { isError: true });
  }
  const pack = { ...result.pack, digest: computePackDigest(result.pack) };
  const file = proposalFile(context, pack.pack_id, pack.revision);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
  return textResult({
    pack,
    yaml: stringify(pack, { lineWidth: 0 }),
    coverage: result.coverage,
    proposal_file: file,
    status: 'draft',
    note: 'draft only; a human must freeze/approve the Pack before assay_verify can run it',
  });
}

async function toolPackGet(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  requireConfig(context);
  const packId = requiredString(args, 'pack_id');
  const revision = args.revision === undefined ? undefined : Number(args.revision);
  if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) {
    throw new McpToolError('INVALID_PARAMS', 'revision must be a positive integer');
  }
  if (revision !== undefined) {
    const pack = store.getPackSnapshot(packId, revision);
    if (pack) return textResult({ pack, source: 'registry' });
    const file = proposalFile(context, packId, revision);
    const proposal = await readProposal(file);
    if (proposal) return textResult({ pack: proposal, source: 'proposal' });
    throw new McpToolError('PACK_NOT_FOUND', `unknown Pack: ${packId}@${revision}`);
  }
  const latest = store.getLatestPack(packId);
  if (latest) return textResult({ pack: latest, source: 'registry' });
  const directory = proposalDirectory(context);
  let candidates: string[] = [];
  try {
    candidates = (await readdir(directory)).filter((name) => name.startsWith(`${packId.replace(/[^A-Za-z0-9._-]/g, '_')}@`));
  } catch {
    candidates = [];
  }
  if (candidates.length === 0) throw new McpToolError('PACK_NOT_FOUND', `unknown Pack: ${packId}`);
  candidates.sort((left, right) => {
    const leftRevision = Number(left.split('@').at(-1)?.replace(/\.json$/, ''));
    const rightRevision = Number(right.split('@').at(-1)?.replace(/\.json$/, ''));
    return (Number.isFinite(leftRevision) ? leftRevision : 0) - (Number.isFinite(rightRevision) ? rightRevision : 0);
  });
  const proposal = await readProposal(path.join(directory, candidates.at(-1) as string));
  if (!proposal) throw new McpToolError('PACK_NOT_FOUND', `unknown Pack: ${packId}`);
  return textResult({ pack: proposal, source: 'proposal' });
}

async function readProposal(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

async function toolClaimSubmit(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  const taskId = requiredString(args, 'task_id');
  const statement = requiredString(args, 'statement');
  const claim = store.addClaim({ task_id: taskId, statement });
  return textResult({
    claim,
    note: 'SELF_REPORTED only; claims never count as independent evidence or change the verdict',
  });
}

async function toolVerify(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const config = requireConfig(context);
  const packPath = await resolveInsideRoots(context, requiredString(args, 'pack'), 'pack');
  const workspace = await resolveInsideRoots(context, requiredString(args, 'workspace'), 'workspace');
  const completionRequestId = optionalString(args, 'completion_request_id');
  const gateRunner = context.gateRunner ?? runGate;
  const result = await gateRunner({
    config,
    packPath,
    workspace,
    mode: 'audit',
    completionRequestId,
    host: {
      host: 'mcp-only',
      hook_enabled: false,
      can_block_stop: false,
      can_resume_same_context: false,
    },
  });
  return textResult({
    run_id: result.run_id,
    verdict: result.verdict.verdict,
    coverage: result.verdict.coverage,
    decision: result.decision,
    reused: result.reused,
    note: 'MCP verification is audit-only and does not block the host',
  });
}

async function toolAnswerVerify(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const config = requireConfig(context);
  const question = requiredString(args, 'question');
  const answer = requiredString(args, 'answer');
  const workspace = await resolveInsideRoots(
    context,
    args.workspace === undefined ? '.' : requiredString(args, 'workspace'),
    'workspace',
  );
  const priorContext = optionalString(args, 'context');
  const completionRequestId = optionalString(args, 'completion_request_id');
  const runner = context.answerGateRunner ?? runAnswerGate;
  const result = await runner({
    config,
    workspace,
    question,
    answer,
    ...(priorContext ? { context: priorContext } : {}),
    ...(completionRequestId ? { completionRequestId } : {}),
    ...(context.store ? { store: context.store } : {}),
  });
  return textResult({
    run_id: result.run_id,
    completion_request_id: result.completion_request_id,
    verdict: result.verdict.verdict,
    coverage: result.verdict.coverage,
    decision: result.decision,
    reused: result.reused,
    independence: result.independence,
    note: 'Answer verification is audit-only and does not block the host; report verdict and run_id in the final reply.',
  });
}

async function toolVerdictGet(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  const runId = requiredString(args, 'run_id');
  const verdict = store.getVerdict(runId);
  if (!verdict) throw new McpToolError('VERDICT_NOT_FOUND', `no verdict for run ${runId}`);
  return textResult({
    verdict,
    overrides: store.listOverrides(runId),
    completion_request: store.getCompletionRequestForRun(runId),
    claims: store.listClaims(verdict.task_id),
  });
}

async function toolReportGet(args: Record<string, unknown>, context: McpContext): Promise<McpToolResult> {
  const store = requireStore(context);
  const runId = requiredString(args, 'run_id');
  const report = store.getReport(runId);
  if (!report) throw new McpToolError('RUN_NOT_FOUND', `unknown run: ${runId}`);
  const model = buildReportV1({
    run: {
      run_id: report.run.id,
      task_id: report.run.task_id,
      goal_revision: report.run.goal_revision,
      pack_id: report.run.pack_id,
      pack_revision: report.run.pack_revision,
      pack_digest: report.run.pack_digest,
      mode: report.run.mode,
      started_at: report.run.started_at,
      finished_at: report.run.finished_at,
    },
    pack: report.pack,
    verdict: report.verdict,
    checks: report.checks,
    overrides: store.listOverrides(runId),
  });
  return textResult({
    report: model,
    rendered: renderReportV1(model),
    completion_request: store.getCompletionRequestForRun(runId),
  });
}