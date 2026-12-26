import { readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { sha256, type AnswerVerificationPayload } from '@assay/core';
import { isInside, realpathOrResolve } from './path-safety.js';

export interface AnswerFileCitation {
  raw: string;
  path: string;
  line?: number;
  line_end?: number;
}

export interface AnswerRouteClaim {
  raw: string;
  token: string;
  method?: string;
}

export interface AnswerEvidenceSnippet {
  label: string;
  file: string;
  start_line: number;
  end_line: number;
  text: string;
}

export interface AnswerEvidenceResult {
  citations: AnswerFileCitation[];
  route_claims: AnswerRouteClaim[];
  symbols: string[];
  snippets: AnswerEvidenceSnippet[];
  missing_files: string[];
  out_of_range_lines: string[];
  missing_routes: string[];
  outside_workspace_files: string[];
  files_scanned: number;
  scan_truncated: boolean;
  snippets_truncated: boolean;
}

export function answerEvidenceDigest(
  payload: AnswerVerificationPayload,
  evidence: AnswerEvidenceResult,
  promptVersion: string,
): string {
  return sha256({
    prompt_version: promptVersion,
    question: payload.question,
    answer: payload.answer,
    context: payload.context ?? null,
    evidence,
  });
}

export interface CollectAnswerEvidenceOptions {
  max_evidence_chars?: number;
  include_snippets?: boolean;
  strict_outside_workspace?: boolean;
}

// Longer prefixes must come first: jsonl/json before js, tsx before ts, jsx before js.
// Otherwise ".json" is matched as ".js" and the citation path is truncated.
const FILE_EXTENSIONS =
  'jsonl|json|tsx|ts|jsx|js|mjs|cjs|yaml|yml|md|py|go|java|kt|rb|rs|cs|php|vue|svelte|html|scss|css|sql|toml|sh|ps1|txt|log|tap|lock';
const DOT_FILE_NAMES = 'gitignore|gitattributes|gitmodules|npmrc|editorconfig|env(?:\\.[A-Za-z0-9_]+)?';
const PATH_SEGMENT = '[\\p{L}\\p{N}_@.~+\\-]+';
const CITATION_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}_@./\\\\~-])((?:[A-Za-z]:[\\\\/]|/)?(?:\\.{1,2}[\\\\/])?(?:${PATH_SEGMENT}[\\\\/])*(?:${PATH_SEGMENT}\\.(?:${FILE_EXTENSIONS})|\\.(?:${DOT_FILE_NAMES})))(?::(\\d+)(?:-(\\d+))?)?`,
  'gu',
);
const ROUTE_PATTERN = /^\/[A-Za-z0-9_\-./{}:]+$/;
const ROUTE_FILE_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})$`, 'i');
// Filesystem locations that can appear in code spans but are never HTTP routes.
const FILESYSTEM_PATH_PREFIX = /^\/(?:dev|proc|sys|tmp|var|usr|etc|opt|home|Users|mnt|media|srv|run|bin|sbin|lib|boot)\//;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const METHOD_ROUTE_PATTERN = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[A-Za-z0-9_\-./{}:]+)/g;
const CODE_SPAN_PATTERN = /`([^`\n]{1,200})`/g;
const IGNORED_DIRS = new Set(['node_modules', '.git', '.assay', 'dist', 'coverage', '.next', 'tmp', '.tmp']);
const IGNORED_SYMBOLS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'JSON',
  'HTTP',
  'HTTPS',
  'API',
  'URL',
  'null',
  'true',
  'false',
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'status',
  'result',
  'verdict',
  'run_id',
  'PASS',
  'FAIL',
  'FAILED',
  'UNKNOWN',
]);
const MAX_SCAN_FILES = 4000;
const MAX_CITATION_INDEX_FILES = 20000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_SYMBOLS = 12;
const MAX_SNIPPETS = 24;
const DEFAULT_MAX_EVIDENCE_CHARS = 12000;

interface RawSnippet {
  file: string;
  start_line: number;
  end_line: number;
  text: string;
}

function normalizeAnswerText(answer: string): string {
  return answer.replace(/https?:\/\/[^\s)`'"<>]+/gi, ' ');
}

function extractCitations(text: string): AnswerFileCitation[] {
  const citations: AnswerFileCitation[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CITATION_PATTERN)) {
    const rawPath = match[1] ?? '';
    if (rawPath.length === 0) continue;
    if (rawPath.includes('node_modules/') || rawPath.includes('://')) continue;
    const raw = match[0];
    const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
    const line = match[2] ? Number(match[2]) : undefined;
    const lineEnd = match[3] ? Number(match[3]) : undefined;
    const key = `${normalized}:${line ?? ''}:${lineEnd ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({
      raw,
      path: normalized,
      ...(line !== undefined && Number.isInteger(line) && line > 0 ? { line } : {}),
      ...(lineEnd !== undefined && Number.isInteger(lineEnd) && lineEnd > 0 ? { line_end: lineEnd } : {}),
    });
  }
  return citations;
}

function extractCodeSpans(text: string): string[] {
  const spans: string[] = [];
  for (const match of text.matchAll(CODE_SPAN_PATTERN)) {
    const span = (match[1] ?? '').trim();
    if (span.length > 0) spans.push(span);
  }
  return spans;
}

// A bare code span such as `/egm-review` is usually a slash command or a path,
// not an HTTP route. Only multi-segment, non-filesystem spans are treated as
// route claims; method-prefixed forms (`GET /health`) stay authoritative.
function isCodeSpanRouteClaim(token: string): boolean {
  if (FILESYSTEM_PATH_PREFIX.test(token)) return false;
  return token.split('/').filter((segment) => segment.length > 0).length >= 2;
}

function extractRouteClaims(text: string, spans: string[]): AnswerRouteClaim[] {
  const claims: AnswerRouteClaim[] = [];
  const seen = new Set<string>();
  const add = (raw: string, token: string, method?: string): void => {
    if (!ROUTE_PATTERN.test(token) || token.length < 2) return;
    if (ROUTE_FILE_PATTERN.test(token)) return;
    const key = `${method ?? ''}:${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    claims.push({ raw, token, ...(method ? { method } : {}) });
  };
  for (const span of spans) {
    if (isCodeSpanRouteClaim(span)) {
      const withMethod = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i.exec(span);
      if (withMethod) add(`\`${span}\``, withMethod[2] ?? '', (withMethod[1] ?? '').toUpperCase());
      else add(`\`${span}\``, span);
    }
  }
  for (const match of text.matchAll(METHOD_ROUTE_PATTERN)) {
    const token = match[2] ?? '';
    add(match[0], token, match[1]);
  }
  return claims;
}

function isPureCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('<!--')) return true;
  if (/^\*(?:\s|$)/.test(trimmed)) return true;
  if (trimmed.startsWith('#') && !trimmed.includes('(') && !trimmed.includes('=')) return true;
  return false;
}

function lineMatchesRouteNeedle(line: string, needle: string): boolean {
  let from = 0;
  while (from <= line.length) {
    const at = line.indexOf(needle, from);
    if (at === -1) return false;
    const before = at > 0 ? line[at - 1] : '';
    const afterIdx = at + needle.length;
    const after = afterIdx < line.length ? line[afterIdx] : '';
    if (!/[A-Za-z0-9_]/.test(before ?? '') && !/[A-Za-z0-9_-]/.test(after ?? '')) return true;
    from = at + 1;
  }
  return false;
}

function methodVerbsInLine(line: string): Set<string> {
  const verbs = new Set<string>();
  for (const m of line.matchAll(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)) verbs.add(m[1] ?? '');
  for (const m of line.matchAll(/\.(get|post|put|patch|delete|head|options)\s*\(/gi)) verbs.add((m[1] ?? '').toUpperCase());
  for (const m of line.matchAll(/\bmethod\s*:\s*['"](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"]/gi)) {
    verbs.add((m[1] ?? '').toUpperCase());
  }
  return verbs;
}

function windowMethodVerbs(lines: string[], lineIndex: number, codeLine: boolean[]): Set<string> {
  const own = methodVerbsInLine(lines[lineIndex] ?? '');
  if (own.size > 0) return own;
  // Bare path string on its own line (e.g. multiline route config): use nearest preceding code line only.
  for (let i = lineIndex - 1; i >= Math.max(0, lineIndex - 3); i -= 1) {
    if (!codeLine[i]) continue;
    const above = (lines[i] ?? '').trim();
    if (!above) continue;
    return methodVerbsInLine(above);
  }
  return own;
}

function extractSymbols(spans: string[], citations: AnswerFileCitation[], routes: AnswerRouteClaim[]): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const span of spans) {
    if (!IDENTIFIER_PATTERN.test(span)) continue;
    if (span.length < 3 || span.length > 64) continue;
    if (IGNORED_SYMBOLS.has(span)) continue;
    if (citations.some((citation) => citation.path.endsWith(span))) continue;
    if (routes.some((route) => route.token === span)) continue;
    if (seen.has(span)) continue;
    seen.add(span);
    symbols.push(span);
    if (symbols.length >= MAX_SYMBOLS) break;
  }
  return symbols;
}

function routeNeedle(token: string): string {
  const stripped = token.replace(/(?:\/:[A-Za-z0-9_]+|\/\{[^}]*\}).*$/, '');
  return stripped.length >= 2 ? stripped : token;
}

export interface AnswerClaimDomains {
  git_operation: boolean;
  commit_hashes: string[];
  ignore_paths: string[];
  run_ids: string[];
}

const GIT_OPERATION_PATTERN =
  /(?:已提交|提交成功|提交完成|已推送|git\s+(?:commit|push|rm|status|check-ignore|ls-files)\b|\bcommit(?:ted)?\b|\bHEAD\b)/i;
const COMMIT_HASH_PATTERN = /\b[0-9a-f]{7,40}\b/gi;
const RUN_ID_PATTERN = /\brun_[0-9a-f]{32}\b/g;
const HASH_CONTEXT_PATTERN = /(?:提交|commit|head|hash|revision|sha|推送|push|分支)/i;

function pathLikeSpans(spans: string[]): string[] {
  const paths: string[] = [];
  for (const span of spans) {
    if (span.length < 2 || span.length > 160) continue;
    if (!/^[\p{L}\p{N}_.@\\/:~-]+$/u.test(span)) continue;
    if (!/(?:[\\/]|^\.)/.test(span)) continue;
    // Keep a trailing slash: `git check-ignore` only applies directory-only
    // rules like `.assay-evidence/` when the queried path ends with '/'.
    const normalized = span.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!normalized || normalized.includes('//')) continue;
    if (!paths.includes(normalized)) paths.push(normalized);
    if (paths.length >= 5) break;
  }
  return paths;
}

/** Detect operational claims that workspace file citations cannot observe on their own. */
export function detectAnswerClaimDomains(answer: string): AnswerClaimDomains {
  const spans = extractCodeSpans(answer);
  const citationSpans = new Set(extractCitations(normalizeAnswerText(answer)).map((citation) => citation.raw));
  const pathSpans = spans.filter((span) => !citationSpans.has(span));
  const runIds = [...new Set([...answer.matchAll(RUN_ID_PATTERN)].map((match) => match[0]))];
  const hashes = new Set<string>();
  for (const match of answer.matchAll(COMMIT_HASH_PATTERN)) {
    const hex = match[0];
    if (runIds.some((runId) => runId.includes(hex))) continue;
    const start = match.index ?? 0;
    const before = answer.slice(Math.max(0, start - 24), start);
    const inSpan = spans.some((span) => span.includes(hex));
    if (!inSpan && !HASH_CONTEXT_PATTERN.test(before)) continue;
    hashes.add(hex);
  }
  const ignorePaths = pathLikeSpans(pathSpans);
  return {
    git_operation: GIT_OPERATION_PATTERN.test(answer) || hashes.size > 0 || ignorePaths.length > 0,
    commit_hashes: [...hashes],
    ignore_paths: ignorePaths,
    run_ids: runIds,
  };
}

export function summarizeClaimDomains(domains: AnswerClaimDomains): string[] {
  const parts: string[] = [];
  if (domains.commit_hashes.length > 0) parts.push(`git 提交哈希 ${domains.commit_hashes.join('、')}`);
  else if (domains.git_operation) parts.push('git 提交或仓库状态');
  if (domains.ignore_paths.length > 0) parts.push(`路径忽略或跟踪状态 ${domains.ignore_paths.join('、')}`);
  if (domains.run_ids.length > 0) parts.push(`Assay run 记录 ${domains.run_ids.join('、')}`);
  return parts;
}

interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGitCommand(workspace: string, args: string[]): GitCommandResult {
  const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (result.error) return { ok: false, stdout: '', stderr: result.error.message };
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trimEnd(),
    stderr: (result.stderr ?? '').trimEnd(),
  };
}

const GIT_SNIPPET_LIMIT = 1600;

function collectGitSnippets(workspace: string, domains: AnswerClaimDomains): RawSnippet[] {
  const relevant = domains.git_operation || domains.commit_hashes.length > 0 || domains.ignore_paths.length > 0;
  if (!relevant) return [];
  const makeSnippet = (lines: string[]): RawSnippet => {
    const numbered = lines.map((line, index) => `${index + 1}: ${line}`);
    return {
      file: 'git:observed',
      start_line: 1,
      end_line: numbered.length,
      text: numbered.join('\n'),
    };
  };
  const inRepo = runGitCommand(workspace, ['rev-parse', '--is-inside-work-tree']);
  if (!inRepo.ok || inRepo.stdout !== 'true') {
    return [makeSnippet(['git: 工作区不在 git 仓库内，无法观察提交或忽略状态'])];
  }
  const lines: string[] = [];
  const head = runGitCommand(workspace, ['log', '-1', '--format=%h %s']);
  lines.push('$ git log -1 --format=%h %s');
  lines.push(head.ok ? head.stdout || '(no commits)' : `(failed: ${head.stderr.slice(0, 120)})`);
  for (const hash of domains.commit_hashes.slice(0, 3)) {
    const type = runGitCommand(workspace, ['cat-file', '-t', hash]);
    lines.push(`$ git cat-file -t ${hash}`);
    if (type.ok && type.stdout === 'commit') {
      const info = runGitCommand(workspace, ['log', '-1', '--format=%h %s', hash]);
      lines.push(info.ok ? info.stdout : `(failed: ${info.stderr.slice(0, 120)})`);
    } else {
      lines.push(`(object not found: ${hash})`);
    }
  }
  const status = runGitCommand(workspace, ['status', '--porcelain']);
  lines.push('$ git status --porcelain');
  if (!status.ok) {
    lines.push(`(failed: ${status.stderr.slice(0, 120)})`);
  } else {
    const statusLines = status.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    lines.push(statusLines.length === 0 ? '(clean)' : statusLines.slice(0, 10).join('\n'));
    if (statusLines.length > 10) lines.push(`...(共 ${statusLines.length} 项变更)`);
  }
  const branch = runGitCommand(workspace, ['status', '-sb']);
  lines.push('$ git status -sb');
  if (!branch.ok) {
    lines.push(`(failed: ${branch.stderr.slice(0, 120)})`);
  } else {
    lines.push(branch.stdout.split(/\r?\n/)[0] ?? '(unknown)');
  }
  const ahead = runGitCommand(workspace, ['rev-list', '--count', '@{u}..HEAD']);
  lines.push('$ git rev-list --count @{u}..HEAD');
  lines.push(ahead.ok ? `ahead ${ahead.stdout}` : '(no upstream configured)');
  for (const target of domains.ignore_paths.slice(0, 4)) {
    const ignored = runGitCommand(workspace, ['check-ignore', '-v', '--', target]);
    lines.push(`$ git check-ignore -v -- ${target}`);
    lines.push(ignored.ok && ignored.stdout ? ignored.stdout : '(not ignored)');
    const tracked = runGitCommand(workspace, ['ls-files', '--', target]);
    lines.push(`$ git ls-files -- ${target}`);
    if (!tracked.ok) {
      lines.push(`(failed: ${tracked.stderr.slice(0, 120)})`);
    } else {
      const trackedLines = tracked.stdout.split(/\r?\n/).filter((line) => line.length > 0);
      lines.push(trackedLines.length === 0 ? '(no tracked files)' : trackedLines.slice(0, 10).join('\n'));
      if (trackedLines.length > 10) lines.push(`...(共 ${trackedLines.length} 个跟踪文件)`);
    }
  }
  const text = lines.join('\n');
  if (text.length <= GIT_SNIPPET_LIMIT) return [makeSnippet(lines)];
  const clipped = text.slice(0, GIT_SNIPPET_LIMIT).split('\n');
  return [makeSnippet(clipped)];
}

function snippetText(lines: string[], startLine: number, endLine: number): string {
  const output: string[] = [];
  for (let index = startLine; index <= endLine; index += 1) {
    output.push(`${index}: ${lines[index - 1] ?? ''}`);
  }
  return output.join('\n');
}

async function readLines(file: string): Promise<string[] | null> {
  try {
    const buffer = await readFile(file);
    if (buffer.subarray(0, 4096).includes(0)) return null;
    return buffer.toString('utf8').split(/\r?\n/);
  } catch {
    return null;
  }
}

async function listWorkspaceFiles(workspace: string, maxFiles: number = MAX_SCAN_FILES): Promise<string[]> {
  const files: string[] = [];
  const queue: string[] = [''];
  while (queue.length > 0) {
    const relative = queue.shift() as string;
    const absolute = relative.length === 0 ? workspace : path.join(workspace, relative);
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const child = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) queue.push(child);
      } else if (entry.isFile()) {
        files.push(child);
        if (files.length >= maxFiles) return files;
      }
    }
  }
  return files;
}

function finalizeSnippets(raw: RawSnippet[], maxChars: number): { snippets: AnswerEvidenceSnippet[]; truncated: boolean } {
  const snippets: AnswerEvidenceSnippet[] = [];
  let used = 0;
  let truncated = false;
  for (const item of raw) {
    if (snippets.length >= MAX_SNIPPETS) {
      truncated = true;
      break;
    }
    const remaining = maxChars - used;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    let text = item.text;
    if (text.length > remaining) {
      text = text.slice(0, remaining);
      truncated = true;
    }
    used += text.length;
    snippets.push({
      label: `E${snippets.length + 1}`,
      file: item.file,
      start_line: item.start_line,
      end_line: item.end_line,
      text,
    });
  }
  return { snippets, truncated };
}

export async function collectAnswerEvidence(
  workspace: string,
  answer: string,
  options: CollectAnswerEvidenceOptions = {},
): Promise<AnswerEvidenceResult> {
  const includeSnippets = options.include_snippets ?? true;
  const strictOutsideWorkspace = options.strict_outside_workspace === true;
  const maxChars = options.max_evidence_chars ?? DEFAULT_MAX_EVIDENCE_CHARS;
  const realWorkspace = await realpathOrResolve(workspace);
  const workspacePath = realWorkspace;
  const normalizedText = normalizeAnswerText(answer);
  const citations = extractCitations(normalizedText);
  const spans = extractCodeSpans(normalizedText);
  const routeClaims = extractRouteClaims(normalizedText, spans);
  const symbols = extractSymbols(spans, citations, routeClaims);
  const rawSnippets: RawSnippet[] = [];
  const missingFiles: string[] = [];
  const outOfRangeLines: string[] = [];
  const outsideWorkspaceFiles: string[] = [];
  const seenFileLines = new Set<string>();
  const skippedCitations = new Set<AnswerFileCitation>();
  let citationIndex: string[] | null = null;

  const suffixMatches = async (citedPath: string): Promise<string[]> => {
    if (citationIndex === null) citationIndex = await listWorkspaceFiles(workspacePath, MAX_CITATION_INDEX_FILES);
    const needle = citedPath.replaceAll('\\', '/').replace(/^\.\//, '');
    const lowerNeedle = process.platform === 'win32' ? needle.toLowerCase() : needle;
    return citationIndex.filter((file) => {
      const candidate = process.platform === 'win32' ? file.toLowerCase() : file;
      return candidate === lowerNeedle || candidate.endsWith(`/${lowerNeedle}`);
    });
  };

  type CitationResolution =
    | { kind: 'resolved'; file: string; target: string }
    | { kind: 'outside' }
    | { kind: 'missing'; detail?: string }
    | { kind: 'skipped' };

  const inspectTarget = async (
    target: string,
  ): Promise<{ realTarget: string } | 'outside' | 'missing'> => {
    const realTarget = await realpathOrResolve(target);
    if (!isInside(realWorkspace, realTarget)) return 'outside';
    try {
      const info = await stat(realTarget);
      return info.isFile() ? { realTarget } : 'missing';
    } catch {
      return 'missing';
    }
  };

  const resolveCitation = async (citation: AnswerFileCitation): Promise<CitationResolution> => {
    const absolute = path.isAbsolute(citation.path);
    const resolved = absolute ? path.resolve(citation.path) : path.resolve(workspacePath, citation.path);
    // Bare filenames without a directory are frequently prose like "Node.js";
    // only treat them as claims when they resolve or carry an explicit line.
    const rootLevel = !citation.path.includes('/');
    const lenientRoot = rootLevel && citation.line === undefined;

    const direct = await inspectTarget(resolved);
    if (direct === 'outside') {
      if (strictOutsideWorkspace) return { kind: 'missing', detail: `${citation.path} (outside workspace)` };
      return { kind: 'outside' };
    }
    if (direct !== 'missing') return { kind: 'resolved', file: citation.path, target: direct.realTarget };

    if (!absolute) {
      // Shorthand citations such as `hosts.ts:578-585` or `locale/en.json`
      // often name a workspace file relative to another directory. Match them
      // by path suffix before treating them as missing.
      const matches = await suffixMatches(citation.path);
      if (matches.length === 1) {
        const file = matches[0] as string;
        const matched = await inspectTarget(path.resolve(workspacePath, file));
        if (matched !== 'outside' && matched !== 'missing') {
          return { kind: 'resolved', file, target: matched.realTarget };
        }
      } else if (matches.length > 1) {
        if (citation.line !== undefined) {
          const lineEnd = citation.line_end ?? citation.line;
          for (const file of matches) {
            const matched = await inspectTarget(path.resolve(workspacePath, file));
            if (matched === 'outside' || matched === 'missing') continue;
            const lines = await readLines(matched.realTarget);
            if (lines && lines.length >= lineEnd) return { kind: 'resolved', file, target: matched.realTarget };
          }
        }
        // Ambiguous shorthand that cannot be pinned to one file is not a
        // contradiction of the workspace; skip it instead of failing.
        return { kind: 'skipped' };
      }
    }

    if (lenientRoot) return { kind: 'skipped' };
    return { kind: 'missing' };
  };

  for (const citation of citations) {
    const resolution = await resolveCitation(citation);
    if (resolution.kind === 'outside') {
      outsideWorkspaceFiles.push(citation.path);
      skippedCitations.add(citation);
      continue;
    }
    if (resolution.kind === 'skipped') {
      skippedCitations.add(citation);
      continue;
    }
    if (resolution.kind === 'missing') {
      missingFiles.push(resolution.detail ?? citation.path);
      continue;
    }
    const { file, target: realTarget } = resolution;
    const lines = await readLines(realTarget);
    if (!lines) {
      if (!citation.path.includes('/') && citation.line === undefined) {
        skippedCitations.add(citation);
        continue;
      }
      missingFiles.push(`${citation.path} (unreadable or binary)`);
      continue;
    }
    const total = lines.length;
    if (citation.line !== undefined) {
      if (citation.line < 1 || citation.line > total) {
        outOfRangeLines.push(`${citation.path}:${citation.line} (file has ${total} lines)`);
        continue;
      }
      const lineEnd = citation.line_end ?? citation.line;
      if (lineEnd < citation.line || lineEnd > total) {
        outOfRangeLines.push(`${citation.path}:${citation.line}-${lineEnd} (file has ${total} lines)`);
        continue;
      }
    }
    if (!includeSnippets) continue;
    const start = citation.line !== undefined ? Math.max(1, citation.line - 5) : 1;
    const end =
      citation.line !== undefined
        ? Math.min(total, (citation.line_end ?? citation.line) + 10)
        : Math.min(total, 120);
    const key = `${file}:${start}:${end}`;
    if (seenFileLines.has(key)) continue;
    seenFileLines.add(key);
    rawSnippets.push({
      file,
      start_line: start,
      end_line: end,
      text: snippetText(lines, start, end),
    });
  }

  const routeNeedles = routeClaims.map((claim) => ({ claim, needle: routeNeedle(claim.token) }));
  if (includeSnippets) {
    const domains = detectAnswerClaimDomains(answer);
    rawSnippets.push(...collectGitSnippets(workspacePath, domains));
  }
  const routeFound = new Map<string, boolean>();
  const symbolMatchers = symbols.map((symbol) => ({
    symbol,
    pattern: new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`),
    matches: [] as Array<{ file: string; line: number; text: string }>,
  }));
  const scansFiles = routeNeedles.length > 0 || symbolMatchers.length > 0;
  let filesScanned = 0;
  let totalBytes = 0;
  let scanTruncated = false;

  if (scansFiles) {
    const indexed = citationIndex as string[] | null;
    const files =
      indexed !== null && indexed.length < MAX_SCAN_FILES ? indexed : await listWorkspaceFiles(workspacePath);
    if (files.length >= MAX_SCAN_FILES) scanTruncated = true;
    for (const relative of files) {
      const absolute = path.join(workspacePath, relative);
      let info;
      try {
        info = await stat(absolute);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      if (totalBytes + info.size > MAX_TOTAL_BYTES) {
        scanTruncated = true;
        break;
      }
      filesScanned += 1;
      let buffer: Buffer;
      try {
        buffer = await readFile(absolute);
      } catch {
        continue;
      }
      totalBytes += buffer.length;
      if (buffer.subarray(0, 4096).includes(0)) continue;
      const lines = buffer.toString('utf8').split(/\r?\n/);
      const codeLine = lines.map((line) => !isPureCommentLine(line));
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!codeLine[index]) continue;
        for (const route of routeNeedles) {
          if (!lineMatchesRouteNeedle(line, route.needle)) continue;
          if (route.claim.method) {
            const verbs = windowMethodVerbs(lines, index, codeLine);
            if (verbs.size > 0 && !verbs.has(route.claim.method)) continue;
          }
          {
            routeFound.set(route.claim.token, true);
            if (includeSnippets && rawSnippets.length < MAX_SNIPPETS) {
              const start = Math.max(1, index - 2);
              const end = Math.min(lines.length, index + 4);
              rawSnippets.push({
                file: relative,
                start_line: start,
                end_line: end,
                text: snippetText(lines, start, end),
              });
            }
          }
        }
        for (const matcher of symbolMatchers) {
          if (matcher.matches.length >= 2) continue;
          if (matcher.pattern.test(line)) {
            matcher.matches.push({ file: relative, line: index + 1, text: line });
            if (includeSnippets && rawSnippets.length < MAX_SNIPPETS) {
              const start = Math.max(1, index - 3);
              const end = Math.min(lines.length, index + 5);
              rawSnippets.push({
                file: relative,
                start_line: start,
                end_line: end,
                text: snippetText(lines, start, end),
              });
            }
          }
        }
      }
    }
  }

  const missingRoutes = routeNeedles
    .filter((route) => !routeFound.get(route.claim.token))
    .map((route) => route.claim.token);

  const dedupedSnippets: RawSnippet[] = [];
  const seenSnippets = new Set<string>();
  for (const snippet of rawSnippets) {
    const key = `${snippet.file}:${snippet.start_line}:${snippet.end_line}`;
    if (seenSnippets.has(key)) continue;
    seenSnippets.add(key);
    dedupedSnippets.push(snippet);
  }
  const finalized = includeSnippets
    ? finalizeSnippets(dedupedSnippets, maxChars)
    : { snippets: [], truncated: false };

  return {
    citations: citations.filter((citation) => !skippedCitations.has(citation)),
    route_claims: routeClaims,
    symbols,
    snippets: finalized.snippets,
    missing_files: [...new Set(missingFiles)],
    out_of_range_lines: outOfRangeLines,
    missing_routes: missingRoutes,
    outside_workspace_files: [...new Set(outsideWorkspaceFiles)],
    files_scanned: filesScanned,
    scan_truncated: scanTruncated,
    snippets_truncated: finalized.truncated,
  };
}
