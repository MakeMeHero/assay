import { readdir, readFile, stat } from 'node:fs/promises';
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
}

const FILE_EXTENSIONS =
  'ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|py|go|java|kt|rb|rs|cs|php|vue|svelte|html|css|scss|sql|toml|sh|ps1|txt';
const CITATION_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])((?:\\.{1,2}[\\\\/])?(?:[A-Za-z0-9_@.-]+[\\\\/])+[A-Za-z0-9_.-]+\\.(?:${FILE_EXTENSIONS}))(?::(\\d+)(?:-(\\d+))?)?`,
  'g',
);
const ROUTE_PATTERN = /^\/[A-Za-z0-9_\-./{}:]+$/;
const ROUTE_FILE_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})$`, 'i');
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const METHOD_ROUTE_PATTERN = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[A-Za-z0-9_\-./{}:]+)/g;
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

function extractRouteClaims(text: string, spans: string[]): AnswerRouteClaim[] {
  const claims: AnswerRouteClaim[] = [];
  const seen = new Set<string>();
  const add = (raw: string, token: string): void => {
    if (!ROUTE_PATTERN.test(token) || token.length < 2) return;
    if (ROUTE_FILE_PATTERN.test(token)) return;
    if (seen.has(token)) return;
    seen.add(token);
    claims.push({ raw, token });
  };
  for (const span of spans) add(`\`${span}\``, span);
  for (const match of text.matchAll(METHOD_ROUTE_PATTERN)) {
    const token = match[1] ?? '';
    add(match[0], token);
  }
  return claims;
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

async function listWorkspaceFiles(workspace: string): Promise<string[]> {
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
        if (files.length >= MAX_SCAN_FILES) return files;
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
  const maxChars = options.max_evidence_chars ?? DEFAULT_MAX_EVIDENCE_CHARS;
  const workspacePath = path.resolve(workspace);
  const realWorkspace = await realpathOrResolve(workspacePath);
  const normalizedText = normalizeAnswerText(answer);
  const citations = extractCitations(normalizedText);
  const spans = extractCodeSpans(normalizedText);
  const routeClaims = extractRouteClaims(normalizedText, spans);
  const symbols = extractSymbols(spans, citations, routeClaims);
  const rawSnippets: RawSnippet[] = [];
  const missingFiles: string[] = [];
  const outOfRangeLines: string[] = [];
  const seenFileLines = new Set<string>();

  for (const citation of citations) {
    const resolved = path.isAbsolute(citation.path)
      ? path.resolve(citation.path)
      : path.resolve(workspacePath, citation.path);
    if (!isInside(workspacePath, resolved)) {
      missingFiles.push(`${citation.path} (outside workspace)`);
      continue;
    }
    let info;
    try {
      const realTarget = await realpathOrResolve(resolved);
      if (!isInside(realWorkspace, realTarget)) {
        missingFiles.push(`${citation.path} (outside workspace)`);
        continue;
      }
      info = await stat(realTarget);
    } catch {
      missingFiles.push(citation.path);
      continue;
    }
    if (!info.isFile()) {
      missingFiles.push(citation.path);
      continue;
    }
    const lines = await readLines(resolved);
    if (!lines) {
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
    const key = `${citation.path}:${start}:${end}`;
    if (seenFileLines.has(key)) continue;
    seenFileLines.add(key);
    rawSnippets.push({
      file: citation.path,
      start_line: start,
      end_line: end,
      text: snippetText(lines, start, end),
    });
  }

  const routeNeedles = routeClaims.map((claim) => ({ claim, needle: routeNeedle(claim.token) }));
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
    const files = await listWorkspaceFiles(workspacePath);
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
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        for (const route of routeNeedles) {
          if (line.includes(route.needle)) {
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
    citations,
    route_claims: routeClaims,
    symbols,
    snippets: finalized.snippets,
    missing_files: [...new Set(missingFiles)],
    out_of_range_lines: outOfRangeLines,
    missing_routes: missingRoutes,
    files_scanned: filesScanned,
    scan_truncated: scanTruncated,
    snippets_truncated: finalized.truncated,
  };
}
