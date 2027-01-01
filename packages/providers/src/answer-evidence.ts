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
  /** The sentence proposes creating this file instead of stating that it exists. */
  proposal?: true;
}

export interface AnswerRouteClaim {
  raw: string;
  token: string;
  method?: string;
  /** The sentence proposes adding this route instead of stating that it exists. */
  proposal?: true;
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
  /** Routes that start at a router mount the scanner cannot resolve; neither grounded nor contradicted. */
  unverified_routes: string[];
  /** Files and routes the answer proposes to create; they are allowed not to exist yet. */
  proposed_paths: string[];
  outside_workspace_files: string[];
  files_scanned: number;
  scan_truncated: boolean;
  snippets_truncated: boolean;
}

export const ANSWER_CRITERIA_LIMITS = { maxItems: 20, maxChars: 300 } as const;

/**
 * Normalizes user-supplied acceptance points: trims, drops blanks, de-duplicates
 * while preserving order. Returns undefined when nothing usable remains.
 */
export function normalizeAnswerCriteria(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new TypeError('criteria must be an array of non-empty strings');
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new TypeError('criteria must be an array of non-empty strings');
    const text = item.trim();
    if (text.length === 0) continue;
    if (text.length > ANSWER_CRITERIA_LIMITS.maxChars) {
      throw new TypeError(`each criterion must be at most ${ANSWER_CRITERIA_LIMITS.maxChars} characters`);
    }
    if (!out.includes(text)) out.push(text);
  }
  if (out.length > ANSWER_CRITERIA_LIMITS.maxItems) {
    throw new TypeError(`criteria must contain at most ${ANSWER_CRITERIA_LIMITS.maxItems} items`);
  }
  return out.length > 0 ? out : undefined;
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
    ...(payload.criteria && payload.criteria.length > 0 ? { criteria: payload.criteria } : {}),
    evidence,
  });
}

export interface CollectAnswerEvidenceOptions {
  max_evidence_chars?: number;
  include_snippets?: boolean;
  strict_outside_workspace?: boolean;
}

// Longer prefixes must come first: jsonl/json before js, tsx/tsv before ts, jsx before js,
// hpp before h, cpp before c. Otherwise ".hpp" is matched as ".h" and the citation path is truncated.
const FILE_EXTENSIONS =
  'jsonl|json|tsx|tsv|ts|jsx|js|mjs|cjs|yaml|yml|md|py|go|java|kt|rb|rs|cs|php|vue|svelte|html|scss|css|sql|toml|sh|ps1|txt|log|tap|lock|xml|svg|csv|proto|gradle|properties|ini|cfg|conf|bat|cmd|snap|hpp|hxx|cpp|cc|h|c|swift|dart|lua|pl|nix|exs|ex|erl|hs|ml';
const DOT_FILE_NAMES = 'gitignore|gitattributes|gitmodules|npmrc|editorconfig|env(?:\\.[A-Za-z0-9_]+)?';
const PATH_SEGMENT = '[\\p{L}\\p{N}_@.~+\\-]+';
const CITATION_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}_@./\\\\~-])((?:[A-Za-z]:[\\\\/]|/)?(?:\\.{1,2}[\\\\/])?(?:${PATH_SEGMENT}[\\\\/])*(?:${PATH_SEGMENT}\\.(?:${FILE_EXTENSIONS})|\\.(?:${DOT_FILE_NAMES})))(?::(\\d+)(?:-(\\d+))?)?`,
  'gu',
);
const ROUTE_PATTERN = /^\/[A-Za-z0-9_\-./{}:[\]<>()*]+$/;
const ROUTE_FILE_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})$`, 'i');
// Filesystem locations that can appear in code spans but are never HTTP routes.
const FILESYSTEM_PATH_PREFIX = /^\/(?:dev|proc|sys|tmp|var|usr|etc|opt|home|Users|mnt|media|srv|run|bin|sbin|lib|boot)\//;
// A bare path (no HTTP method) is a verifiable API route only under these prefixes; `/admin/users`
// is a UI page whose existence backend sources cannot confirm or refute.
const API_PATH_PREFIX = /^\/(?:api|apis|rest|rpc|trpc|graphql|webhooks?|v\d+|healthz?|metrics)(?:\/|$)/i;
// Ports, line ranges and column numbers that follow a path but are not line claims.
const PORT_RANGE = { min: 1024, max: 65535 };
// Home and environment locations are outside the workspace by construction.
const OUTSIDE_PATH_PREFIX = /^(?:~|\$|%)[~/$(%{A-Za-z_]/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const METHOD_ROUTE_PATTERN = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[A-Za-z0-9_\-./{}:[\]<>()*]+)/g;
const CODE_SPAN_PATTERN = /`([^`\n]{1,200})`/g;
// Scheme-less URLs ("github.com/org/repo/src/foo.ts") name files in other repositories.
const URL_PATH_CHARS = "[^\\s)`'\"<>，。；：、！？]";
const BARE_URL_PATTERN = new RegExp(
  `(?<![\\w./\\\\-])(?:[A-Za-z0-9-]+\\.)+(?:com|org|net|io|dev|app|cn|co|ai|info|me|sh|so|edu|gov|tech|xyz|cc|tv|ru|jp|uk|de|fr|in|us|biz|top|site|online|cloud)(?:\\/${URL_PATH_CHARS}*)*`,
  'gi',
);
const HTTP_URL_PATTERN = new RegExp(`https?:\\/\\/${URL_PATH_CHARS}+`, 'gi');
// A sentence that proposes a file or route does not claim it exists now.
const PROPOSAL_PATTERN =
  /建议|推荐|不妨|考虑(?:新增|创建|添加|引入)|下一步|计划|将要|未来|尚未|还没|可以(?:新增|创建|添加|新建|引入|实现|生成|拆成|独立)|需要(?:新增|创建|添加|新建)|先(?:新增|创建|添加|新建)|再(?:新增|创建|添加|新建)|新增|创建|新建|添加|引入一个|\b(?:suggest|recommend|should|could|would|propose|plan to|to add|to create|new (?:file|route|endpoint|api|module)|let's add|let’s add|we add|we'll add)\b/i;
// Statements that pin a reference to existing code ("鉴权逻辑在 `x.ts` 里") win over proposal
// wording in the same sentence.
const ASSERTIVE_PATTERN =
  /位于|定义在|存在于|已在|已存在|现有|写在|实现在|声明在|配置在|就是|详见|在\s*`[^`]{1,200}`|\b(?:is defined|is located|exists in|lives in|currently|already)\b/i;
const SENTENCE_BOUNDARY = /[。！？；;\n]/;
// CJK prose glued to a path without a space: "判定在packages/gate/src/decide.ts中".
const LEADING_CJK_RUN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+(?=[A-Za-z0-9_.])/u;
const IGNORED_DIRS = new Set(['node_modules', '.git', '.assay', 'dist', 'coverage', '.next', 'tmp', '.tmp']);
// Route and symbol search only needs sources and config; lockfiles, maps and minified bundles
// would spend the scan budget without ever defining a route.
const SCAN_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'java', 'kt', 'rb', 'rs', 'cs', 'php', 'vue', 'svelte', 'html',
  'json', 'yaml', 'yml', 'toml', 'sql', 'sh', 'ps1', 'xml', 'gradle', 'properties', 'ini', 'cfg', 'conf', 'md',
]);
const SKIP_SCAN_FILE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$|\.(?:min\.js|map)$/i;
const ROUTE_LITERAL_PATTERN = /(["'`])(\/[A-Za-z0-9_\-./:{}*[\]<>()@]+)\1/g;
// A route glued to a base URL inside a template literal: `${baseUrl}/chat/completions`.
const ROUTE_TAIL_PATTERN = /(?:\$\{[^}]*\}|["'`][^'"`\n]*?)(\/[A-Za-z0-9_\-./:{}*]+)(?=["'`])/g;
const MOUNT_PATTERNS = [
  /\.use\(\s*(["'`])(\/[^"'`]*)\1/g,
  /\.mount\(\s*(["'`])(\/[^"'`]*)\1/g,
  /\.nest\(\s*(["'`])(\/[^"'`]*)\1/g,
  /\.route\(\s*(["'`])(\/[^"'`]*)\1/g,
  /\bprefix\s*=\s*(["'`])(\/[^"'`]*)\1/g,
  /\burl_prefix\s*=\s*(["'`])(\/[^"'`]*)\1/g,
  /@(?:RequestMapping|Controller|GetMapping|PostMapping)\(\s*(["'`])(\/[^"'`]*)\1/g,
  /\bpath\s*=\s*(["'`])(\/[^"'`]*)\1/g,
];
// File-based routers: app/api/orders/route.ts, pages/api/orders.ts, src/routes/orders.tsx.
const FILE_ROUTE_PATTERN =
  /(?:^|\/)(?:app|pages\/api|src\/app|src\/pages\/api|src\/routes)\/(.+?)(?:\/route\.?[cm]?[jt]sx?|\/page\.?[cm]?[jt]sx?|\.[cm]?[jt]sx?)$/i;
const MAX_ROUTE_DEFINITIONS = 20000;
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
const MAX_SCAN_FILES = 10000;
const MAX_CITATION_INDEX_FILES = 20000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
// Symbol-only scans only feed the judge snippets (they cannot fail the reference
// check), so they get a smaller budget and skip documentation/config files.
const MAX_SYMBOL_SCAN_FILES = 4000;
const MAX_SYMBOL_SCAN_BYTES = 8 * 1024 * 1024;
const SYMBOL_SCAN_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'java', 'kt', 'rb', 'rs', 'cs', 'php', 'vue', 'svelte', 'html',
  'sql', 'sh', 'ps1',
]);
const MAX_SYMBOLS = 12;
const MAX_SNIPPETS = 24;
const DEFAULT_MAX_EVIDENCE_CHARS = 12000;
const EVIDENCE_CACHE_TTL_MS = 10_000;
const EVIDENCE_CACHE_MAX = 8;

interface AnswerEvidenceCache {
  entries: Map<string, { at: number; promise: Promise<AnswerEvidenceResult> }>;
}

let activeEvidenceCache: AnswerEvidenceCache | null = null;

/**
 * Scope the in-process evidence cache to one verification step. The same answer
 * is scanned by the reference check, the judge prompt and judge validation; they
 * share one scan, while a later step (after a workspace edit) rescans fresh.
 */
export async function withAnswerEvidenceCache<T>(fn: () => Promise<T>): Promise<T> {
  const previous = activeEvidenceCache;
  activeEvidenceCache = { entries: new Map() };
  try {
    return await fn();
  } finally {
    activeEvidenceCache = previous;
  }
}

interface RawSnippet {
  file: string;
  start_line: number;
  end_line: number;
  text: string;
}

function normalizeAnswerText(answer: string): string {
  return answer.replace(HTTP_URL_PATTERN, ' ').replace(BARE_URL_PATTERN, ' ');
}

/** The sentence (prose or line) containing `index`, used to tell proposals from statements. */
function sentenceAround(text: string, index: number): string {
  let start = index;
  while (start > 0 && !SENTENCE_BOUNDARY.test(text[start - 1] ?? '')) start -= 1;
  let end = index;
  while (end < text.length && !SENTENCE_BOUNDARY.test(text[end] ?? '')) end += 1;
  return text.slice(start, end);
}

function isProposalContext(text: string, index: number): boolean {
  const sentence = sentenceAround(text, index);
  return PROPOSAL_PATTERN.test(sentence) && !ASSERTIVE_PATTERN.test(sentence);
}

// Code spans with spaces are usually commands or expressions, not paths.
const COMMAND_WORDS = new Set([
  'npx', 'npm', 'yarn', 'pnpm', 'bun', 'node', 'deno', 'git', 'python', 'python3', 'pip', 'pip3', 'uv', 'docker', 'cd', 'export',
  'import', 'const', 'let', 'var', 'async', 'await', 'function', 'return', 'if', 'for', 'while', 'class', 'type', 'interface',
  'echo', 'mkdir', 'touch', 'rm', 'cp', 'mv', 'ls', 'cat', 'curl', 'wget', 'pytest', 'jest', 'vitest', 'tsc', 'assay', 'powershell',
  'bash', 'sh', 'cargo', 'go', 'java', 'make', 'gcc', 'run', 'use', 'see',
]);
const SPAN_PATH_PATTERN = /^(.+?\.[A-Za-z0-9]{1,6})(?::(\d+)(?:-(\d+))?)?$/;
const SPAN_EXPRESSION = /(?:\s--|\s&&|\s\|\||\s\||[=(){};<>]|\$\w)/;

/** A path with spaces or CJK words inside one code span: `my project 符验/src/index.js`. */
function spanPathCandidate(span: string): { path: string; line?: number; line_end?: number } | null {
  if (!/\s/.test(span) || span.startsWith('/') || SPAN_EXPRESSION.test(span)) return null;
  const first = span.split(/\s/)[0]?.toLowerCase() ?? '';
  if (COMMAND_WORDS.has(first) || first.startsWith('-') || first.startsWith('.')) return null;
  const match = SPAN_PATH_PATTERN.exec(span);
  const file = match?.[1];
  if (!file || !file.includes('/') || !ROUTE_FILE_PATTERN.test(file)) return null;
  return {
    path: file,
    ...(match[2] ? { line: Number(match[2]) } : {}),
    ...(match[3] ? { line_end: Number(match[3]) } : {}),
  };
}

function extractCitations(text: string): AnswerFileCitation[] {
  const citations: AnswerFileCitation[] = [];
  const seen = new Set<string>();
  const push = (raw: string, normalized: string, line?: number, lineEnd?: number, index = 0): void => {
    const key = `${normalized}:${line ?? ''}:${lineEnd ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    citations.push({
      raw,
      path: normalized,
      ...(line !== undefined && Number.isInteger(line) && line > 0 ? { line } : {}),
      ...(lineEnd !== undefined && Number.isInteger(lineEnd) && lineEnd > 0 ? { line_end: lineEnd } : {}),
      ...(isProposalContext(text, index) ? { proposal: true as const } : {}),
    });
  };
  // Whole-span paths win over the fragments the path regex would carve out of them.
  const covered: Array<[number, number]> = [];
  for (const match of text.matchAll(CODE_SPAN_PATTERN)) {
    const span = (match[1] ?? '').trim();
    const candidate = spanPathCandidate(span);
    if (!candidate) continue;
    const start = match.index ?? 0;
    covered.push([start, start + match[0].length]);
    push(match[0], candidate.path.replaceAll('\\', '/').replace(/^\.\//, ''), candidate.line, candidate.line_end, start);
  }
  for (const match of text.matchAll(CITATION_PATTERN)) {
    const rawPath = match[1] ?? '';
    if (rawPath.length === 0) continue;
    if (rawPath.includes('node_modules/') || rawPath.includes('://')) continue;
    const index = match.index ?? 0;
    if (covered.some(([start, end]) => index >= start && index < end)) continue;
    const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
    const line = match[2] ? Number(match[2]) : undefined;
    const lineEnd = match[3] ? Number(match[3]) : undefined;
    push(match[0], normalized, line, lineEnd, index);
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
// not an HTTP route. Only API-prefixed spans are treated as route claims;
// method-prefixed forms (`GET /health`) stay authoritative.
function isCodeSpanRouteClaim(token: string): boolean {
  if (FILESYSTEM_PATH_PREFIX.test(token)) return false;
  if (token.split('/').filter((segment) => segment.length > 0).length < 2) return false;
  return API_PATH_PREFIX.test(token);
}

function extractRouteClaims(text: string): AnswerRouteClaim[] {
  const claims: AnswerRouteClaim[] = [];
  const seen = new Set<string>();
  const add = (raw: string, token: string, index: number, method?: string): void => {
    if (!ROUTE_PATTERN.test(token) || token.length < 2) return;
    if (ROUTE_FILE_PATTERN.test(token)) return;
    const key = `${method ?? ''}:${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    claims.push({ raw, token, ...(method ? { method } : {}), ...(isProposalContext(text, index) ? { proposal: true as const } : {}) });
  };
  for (const match of text.matchAll(CODE_SPAN_PATTERN)) {
    const span = (match[1] ?? '').trim();
    if (!isCodeSpanRouteClaim(span)) continue;
    const withMethod = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i.exec(span);
    if (withMethod) add(`\`${span}\``, withMethod[2] ?? '', match.index ?? 0, (withMethod[1] ?? '').toUpperCase());
    else add(`\`${span}\``, span, match.index ?? 0);
  }
  for (const match of text.matchAll(METHOD_ROUTE_PATTERN)) {
    const token = match[2] ?? '';
    add(match[0], token, match.index ?? 0, match[1]);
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

/**
 * Normalize a route into comparable segments. Every parameter spelling (:id, {id}, <id>, [id],
 * *...) becomes ":param"; route groups and query strings are dropped.
 */
function routeSegments(route: string): string[] {
  return route
    .split('?')[0]
    ?.split('/')
    .filter((segment) => segment.length > 0 && !/^\([^)]*\)$/.test(segment))
    .map((segment) => (/^(?:[:{}<\[]|^\*$|\(\*\))/.test(segment) ? ':param' : segment)) ?? [];
}

/** A claim matches a definition when every segment is equal or a parameter on either side. */
function routeMatches(claim: string[], definition: string[]): boolean {
  if (claim.length === 0 || claim.length !== definition.length) return false;
  return claim.every(
    (segment, index) => segment === ':param' || definition[index] === ':param' || segment === definition[index],
  );
}

/** True when the claim sits under a router mount, so a sub-router could serve it. */
function underPrefix(prefix: string[], claim: string[]): boolean {
  return (
    prefix.length > 0 &&
    prefix.length < claim.length &&
    prefix.every((segment, index) => segment === ':param' || claim[index] === ':param' || segment === claim[index])
  );
}

/** Exported HTTP method handlers of a file-based route module (Next.js `export function GET`). */
function fileRouteMethods(source: string): Set<string> {
  const verbs = new Set<string>();
  for (const match of source.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|const|let)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)) {
    verbs.add(match[1] ?? '');
  }
  return verbs;
}

/** Route path served by a file-based router file, or null when the file is not one. */
function fileRouteFromPath(relative: string): string[] | null {
  const match = FILE_ROUTE_PATTERN.exec(relative);
  if (!match) return null;
  const rest = (match[1] ?? '').split('/').filter((segment) => segment.length > 0 && !/^\([^)]*\)$/.test(segment));
  const segments = rest.map((segment) => (/^\[+\.\.\./.test(segment) ? '…' : /^\[.*\]$/.test(segment) ? ':param' : segment));
  return /^(?:src\/)?pages\/api\//.test(relative) ? ['api', ...segments] : segments;
}

function fileRouteMatches(claim: string[], definition: string[]): boolean {
  const catchAll = definition.indexOf('…');
  if (catchAll === -1) return routeMatches(claim, definition);
  return (
    claim.length > catchAll &&
    definition
      .slice(0, catchAll)
      .every((segment, index) => segment === ':param' || claim[index] === ':param' || segment === claim[index])
  );
}

interface RouteSnippetWindow {
  start_line: number;
  end_line: number;
}

interface RouteDefinition {
  segments: string[];
  file: string;
  line: number;
  methods: Set<string>;
  window: RouteSnippetWindow;
}

interface RouteMount {
  segments: string[];
  file: string;
  line: number;
  window: RouteSnippetWindow;
}

interface FileRoute {
  segments: string[];
  file: string;
  methods: Set<string>;
  window: RouteSnippetWindow;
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
    const lines = buffer.toString('utf8').split(/\r?\n/);
    // A trailing newline ends the last line; it does not start another one.
    if (lines.length > 0 && lines.at(-1) === '') lines.pop();
    return lines;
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

function isScannable(relative: string): boolean {
  if (SKIP_SCAN_FILE.test(relative)) return false;
  return SCAN_EXTENSIONS.has(path.extname(relative).slice(1).toLowerCase());
}

/**
 * Collect workspace evidence for an answer. When called inside
 * `withAnswerEvidenceCache`, identical answer/workspace/options requests within
 * that step reuse a single workspace scan; nothing is cached across steps.
 */
export async function collectAnswerEvidence(
  workspace: string,
  answer: string,
  options: CollectAnswerEvidenceOptions = {},
): Promise<AnswerEvidenceResult> {
  const includeSnippets = options.include_snippets ?? true;
  const maxChars = options.max_evidence_chars ?? DEFAULT_MAX_EVIDENCE_CHARS;
  const strictOutsideWorkspace = options.strict_outside_workspace === true;
  const normalized = {
    include_snippets: includeSnippets,
    max_evidence_chars: maxChars,
    strict_outside_workspace: strictOutsideWorkspace,
  };
  const cache = activeEvidenceCache;
  if (!cache) {
    return collectAnswerEvidenceUncached(workspace, answer, normalized);
  }
  const key = sha256({
    workspace: path.resolve(workspace),
    answer,
    ...normalized,
  });
  const now = Date.now();
  for (const [entryKey, entry] of cache.entries) {
    if (now - entry.at > EVIDENCE_CACHE_TTL_MS) cache.entries.delete(entryKey);
  }
  const cached = cache.entries.get(key);
  if (cached) return cached.promise;
  const promise = collectAnswerEvidenceUncached(workspace, answer, normalized).catch((error: unknown) => {
    cache.entries.delete(key);
    throw error;
  });
  cache.entries.set(key, { at: now, promise });
  while (cache.entries.size > EVIDENCE_CACHE_MAX) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
  return promise;
}

async function collectAnswerEvidenceUncached(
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
  const allRouteClaims = extractRouteClaims(normalizedText);
  // A proposed file or route is allowed not to exist yet; it is reported, never verified.
  const proposalClaims = allRouteClaims.filter((claim) => claim.proposal === true);
  const routeClaims = allRouteClaims.filter((claim) => claim.proposal !== true);
  const symbols = extractSymbols(spans, citations, routeClaims);
  const rawSnippets: RawSnippet[] = [];
  const missingFiles: string[] = [];
  const outOfRangeLines: string[] = [];
  const outsideWorkspaceFiles: string[] = [];
  const proposedPaths = proposalClaims.map((claim) => claim.token);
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
    // Accept both the canonical workspace and its caller-supplied alias; then verify
    // the nearest existing ancestor as well so missing leaves cannot escape via links.
    const realTarget = await realpathOrResolve(target);
    if (!isInside(realWorkspace, realTarget) && !isInside(workspacePath, path.resolve(target))) return 'outside';
    if (!isInside(realWorkspace, realTarget)) return 'outside';
    try {
      const info = await stat(realTarget);
      return info.isFile() ? { realTarget } : 'missing';
    } catch {
      return 'missing';
    }
  };

  const resolveCandidate = async (
    citation: AnswerFileCitation,
    reportedPath: string,
    candidatePath: string,
  ): Promise<CitationResolution | null> => {
    const absolute = path.isAbsolute(candidatePath);
    const resolved = absolute ? path.resolve(candidatePath) : path.resolve(workspacePath, candidatePath);
    // Bare filenames without a directory are frequently prose like "Node.js";
    // only treat them as claims when they resolve or carry an explicit line.
    const rootLevel = !candidatePath.includes('/');
    const lenientRoot = rootLevel && citation.line === undefined;

    const direct = await inspectTarget(resolved);
    if (absolute && direct === 'missing') {
      // Citation regexes capture only the first line number, so a real external file
      // with :line:column suffixes must also be recognized before calling it fabricated.
      let existingExternal: string | null = null;
      try {
        if ((await stat(resolved)).isFile()) existingExternal = resolved;
      } catch {
        // The concrete external path does not exist.
      }
      if (existingExternal) return { kind: 'outside' };
      const sentence = sentenceAround(normalizedText, normalizedText.indexOf(citation.raw));
      if (!/报错|错误|异常|stack\s*trace|\b(?:error|exception)\b/i.test(sentence)) {
        return { kind: 'missing', detail: `${reportedPath} (outside workspace, does not exist)` };
      }
      return { kind: 'skipped' };
    }
    if (direct === 'outside') {
      // A quoted stack-trace location is diagnostic text rather than an evidence citation.
      const sentence = sentenceAround(normalizedText, normalizedText.indexOf(citation.raw));
      if (/报错|错误|异常|stack\s*trace|\b(?:error|exception)\b/i.test(sentence)) {
        return { kind: 'skipped' };
      }
      if (strictOutsideWorkspace) return { kind: 'missing', detail: `${reportedPath} (outside workspace)` };
      if (absolute) {
        try {
          if ((await stat(resolved)).isFile()) return { kind: 'outside' };
        } catch {
          // The concrete external path does not exist.
        }
        return { kind: 'missing', detail: `${reportedPath} (outside workspace, does not exist)` };
      }
      return { kind: 'outside' };
    }
    if (direct !== 'missing') return { kind: 'resolved', file: reportedPath, target: direct.realTarget };

    if (!absolute) {
      // Shorthand citations such as `hosts.ts:578-585` or `locale/en.json`
      // often name a workspace file relative to another directory. Match them
      // by path suffix before treating them as missing.
      const matches = await suffixMatches(candidatePath);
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
    return null;
  };

  const resolveCitation = async (citation: AnswerFileCitation): Promise<CitationResolution> => {
    // Home and environment locations are outside the workspace by construction.
    if (OUTSIDE_PATH_PREFIX.test(citation.path)) return { kind: 'outside' };
    const outcomes: Array<CitationResolution | null> = [await resolveCandidate(citation, citation.path, citation.path)];
    // CJK prose glued to the path without a space ("判定在packages/gate/src/decide.ts中"):
    // the sentence, not the file, owns the leading run.
    const trimmed = citation.path.replace(LEADING_CJK_RUN, '');
    if (trimmed !== citation.path) {
      const outcome = await resolveCandidate(citation, trimmed, trimmed);
      if (outcome?.kind === 'resolved') citation.path = trimmed;
      outcomes.push(outcome);
    }
    for (const outcome of outcomes) if (outcome !== null) return outcome;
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
      if (citation.proposal) {
        if (!proposedPaths.includes(citation.path)) proposedPaths.push(citation.path);
        skippedCitations.add(citation);
        continue;
      }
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
      if (citation.proposal) {
        skippedCitations.add(citation);
        continue;
      }
      missingFiles.push(`${citation.path} (unreadable or binary)`);
      continue;
    }
    const total = lines.length;
    if (citation.line !== undefined) {
      const lineEnd = citation.line_end ?? citation.line;
      const inRange = citation.line >= 1 && lineEnd >= citation.line && lineEnd <= total;
      if (!inRange) {
        // ":8080" after a path is a port, not a line, when the file is too short to hold it.
        if (citation.line_end === undefined && citation.line >= PORT_RANGE.min && citation.line <= PORT_RANGE.max) {
          delete citation.line;
        } else if (citation.proposal) {
          skippedCitations.add(citation);
          continue;
        } else {
          outOfRangeLines.push(`${citation.path}:${String(citation.line)}${citation.line_end ? `-${String(citation.line_end)}` : ''} (file has ${total} lines)`);
          continue;
        }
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

  if (includeSnippets) {
    const domains = detectAnswerClaimDomains(answer);
    rawSnippets.push(...collectGitSnippets(workspacePath, domains));
  }
  const symbolMatchers = symbols.map((symbol) => ({
    symbol,
    pattern: new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`),
    matches: [] as Array<{ file: string; line: number; text: string }>,
  }));
  const scansRoutes = routeClaims.length > 0;
  const scansFiles = scansRoutes || symbolMatchers.length > 0;
  const maxScanFiles = scansRoutes ? MAX_SCAN_FILES : MAX_SYMBOL_SCAN_FILES;
  const maxTotalBytes = scansRoutes ? MAX_TOTAL_BYTES : MAX_SYMBOL_SCAN_BYTES;
  const routeDefinitions: RouteDefinition[] = [];
  const routeMounts: RouteMount[] = [];
  const fileRoutes: FileRoute[] = [];
  let filesScanned = 0;
  let totalBytes = 0;
  let scanTruncated = false;

  if (scansFiles) {
    const indexed = citationIndex as string[] | null;
    const files =
      indexed !== null && indexed.length < MAX_CITATION_INDEX_FILES ? indexed : await listWorkspaceFiles(workspacePath, MAX_CITATION_INDEX_FILES);
    let scannable = 0;
    for (const relative of files) {
      if (!isScannable(relative)) continue;
      if (!scansRoutes && !SYMBOL_SCAN_EXTENSIONS.has(path.extname(relative).slice(1).toLowerCase())) continue;
      scannable += 1;
      if (scannable > maxScanFiles) {
        scanTruncated = true;
        break;
      }
      const absolute = path.join(workspacePath, relative);
      let info;
      try {
        info = await stat(absolute);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      if (totalBytes + info.size > maxTotalBytes) {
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
      const text = buffer.toString('utf8');
      const lines = text.split(/\r?\n/);
      const fileRoute = scansRoutes ? fileRouteFromPath(relative) : null;
      if (fileRoute) {
        fileRoutes.push({
          segments: fileRoute,
          file: relative,
          methods: fileRouteMethods(text),
          window: { start_line: 1, end_line: Math.min(lines.length, 30) },
        });
      }
      const codeLine = lines.map((line) => !isPureCommentLine(line));
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (!codeLine[index]) continue;
        // Route literals need a slash inside a quote; template literals may keep the slash after `${...}`.
        if (scansRoutes && line.includes('/') && /["'`]/.test(line)) {
          let methods: Set<string> | null = null;
          // The path a router is mounted at is a prefix, not a route of its own.
          const mountLiterals = new Set<string>();
          for (const pattern of MOUNT_PATTERNS) {
            for (const match of line.matchAll(pattern)) {
              mountLiterals.add(match[2] ?? '');
              if (routeMounts.length >= MAX_ROUTE_DEFINITIONS) break;
              routeMounts.push({
                segments: routeSegments(match[2] ?? ''),
                file: relative,
                line: index,
                window: { start_line: Math.max(1, index - 2), end_line: Math.min(lines.length, index + 4) },
              });
            }
          }
          for (const match of line.matchAll(ROUTE_LITERAL_PATTERN)) {
            if (routeDefinitions.length >= MAX_ROUTE_DEFINITIONS) break;
            if (mountLiterals.has(match[2] ?? '')) continue;
            methods ??= windowMethodVerbs(lines, index, codeLine);
            routeDefinitions.push({
              segments: routeSegments(match[2] ?? ''),
              file: relative,
              line: index,
              methods,
              window: { start_line: Math.max(1, index - 2), end_line: Math.min(lines.length, index + 4) },
            });
          }
          for (const match of line.matchAll(ROUTE_TAIL_PATTERN)) {
            if (routeDefinitions.length >= MAX_ROUTE_DEFINITIONS) break;
            const literal = match[1] ?? '';
            if (mountLiterals.has(literal) || line.includes(`'${literal}'`) || line.includes(`"${literal}"`)) continue;
            methods ??= windowMethodVerbs(lines, index, codeLine);
            routeDefinitions.push({
              segments: routeSegments(literal),
              file: relative,
              line: index,
              methods,
              window: { start_line: Math.max(1, index - 2), end_line: Math.min(lines.length, index + 4) },
            });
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
      // Symbol-only scans only need a couple of occurrences per symbol; stop as
      // soon as every symbol has enough evidence instead of walking the repo.
      if (!scansRoutes && symbolMatchers.every((matcher) => matcher.matches.length >= 2)) break;
    }
  }

  const methodAllowed = (claim: AnswerRouteClaim, methods: Set<string>): boolean =>
    !claim.method || methods.size === 0 || methods.has(claim.method);
  const snippetOf = (file: string, window: { start_line: number; end_line: number }): void => {
    if (!includeSnippets || rawSnippets.length >= MAX_SNIPPETS) return;
    rawSnippets.push({ file, start_line: window.start_line, end_line: window.end_line, text: '' });
  };
  const missingRoutes: string[] = [];
  const unverifiedRoutes: string[] = [];
  for (const claim of routeClaims) {
    const claimSegments = routeSegments(claim.token);
    const direct = routeDefinitions.find(
      (definition) => routeMatches(claimSegments, definition.segments) && methodAllowed(claim, definition.methods),
    );
    const viaFile = direct
      ? undefined
      : fileRoutes.find(
          (definition) => fileRouteMatches(claimSegments, definition.segments) && methodAllowed(claim, definition.methods),
        );
    let viaMount: { mount: RouteMount; definition: RouteDefinition } | null = null;
    if (!direct && !viaFile) {
      for (const mount of routeMounts) {
        if (!underPrefix(mount.segments, claimSegments)) continue;
        const rest = claimSegments.slice(mount.segments.length);
        const definition = routeDefinitions.find(
          (item) => routeMatches(rest, item.segments) && methodAllowed(claim, item.methods),
        );
        if (definition) {
          viaMount = { mount, definition };
          break;
        }
      }
    }
    const hit = direct ?? viaFile ?? viaMount?.definition;
    if (hit) {
      snippetOf(hit.file, hit.window);
      if (viaMount) snippetOf(viaMount.mount.file, viaMount.mount.window);
      continue;
    }
    // A known route extended with extra segments (`/api/users/:id` + `/permissions/audit-log`, or a
    // mounted `/api` + `/orders` + `/:id`) is a hallucination of that route, not a mount the
    // scanner failed to follow.
    const knownProperPrefix = (prefix: string[]): boolean =>
      prefix.length > 0 && prefix.length < claimSegments.length && underPrefix(prefix, claimSegments);
    const extendsKnownRoute =
      routeDefinitions.some((definition) => knownProperPrefix(definition.segments)) ||
      fileRoutes.some((definition) => !definition.segments.includes('…') && knownProperPrefix(definition.segments)) ||
      routeMounts.some((mount) =>
        routeDefinitions.some((definition) => knownProperPrefix([...mount.segments, ...definition.segments])),
      );
    // Otherwise a path under a router mount or a file-router catch-all may be composed in a way
    // the scanner cannot follow: that is unresolved, not contradicted.
    const plausible =
      !extendsKnownRoute &&
      (routeMounts.some((mount) => underPrefix(mount.segments, claimSegments)) ||
        fileRoutes.some((definition) => {
          const fixed = definition.segments.filter((segment) => segment !== '…');
          return definition.segments.includes('…') && underPrefix(fixed, claimSegments);
        }));
    if (plausible) unverifiedRoutes.push(claim.token);
    else missingRoutes.push(claim.token);
  }

  // Snippets queued above carry positions only; fill them from their sources.
  for (const snippet of rawSnippets) {
    if (snippet.text.length > 0) continue;
    const lines = await readLines(path.join(workspacePath, snippet.file));
    if (!lines) continue;
    snippet.start_line = Math.max(1, Math.min(snippet.start_line, lines.length));
    snippet.end_line = Math.max(snippet.start_line, Math.min(lines.length, snippet.end_line));
    snippet.text = snippetText(lines, snippet.start_line, snippet.end_line);
  }

  const dedupedSnippets: RawSnippet[] = [];
  const seenSnippets = new Set<string>();
  for (const snippet of rawSnippets) {
    if (snippet.text.length === 0) continue;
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
    missing_routes: [...new Set(missingRoutes)],
    unverified_routes: [...new Set(unverifiedRoutes)],
    proposed_paths: [...new Set(proposedPaths)],
    outside_workspace_files: [...new Set(outsideWorkspaceFiles)],
    files_scanned: filesScanned,
    scan_truncated: scanTruncated,
    snippets_truncated: finalized.truncated,
  };
}
