import { readFileSync } from 'node:fs';
import type { TranscriptTurn } from './types.js';

export const READ_ONLY_TOOL_NAMES = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'WebSearch',
  'WebFetch',
  'TodoRead',
]);

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function transcriptText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .map((item) => asRecord(item))
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => (item.text as string).trim())
    .filter((text) => text.length > 0)
    .join('\n');
}

function transcriptToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asRecord(item))
    .filter((item) => item.type === 'tool_use' && typeof item.name === 'string')
    .map((item) => item.name as string);
}

/**
 * Extract the last user/assistant turn from a Claude-Code-shaped JSONL
 * transcript. Hosts that share that shape (Qoder CN, WorkBuddy, Codex) reuse it.
 */
export function extractTranscriptTurn(transcriptPath: string | undefined): TranscriptTurn | null {
  if (!transcriptPath) return null;
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  let lastUser = '';
  const assistantParts: string[] = [];
  let turnTools: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = asRecord(JSON.parse(trimmed) as unknown);
    } catch {
      continue;
    }
    const message = asRecord(parsed.message);
    const role = typeof message.role === 'string' ? message.role : typeof parsed.type === 'string' ? parsed.type : '';
    const content = message.content ?? parsed.content;
    const text = transcriptText(content);
    if (role === 'user') {
      const isMetaPrompt =
        parsed.isMeta === true ||
        (text.startsWith('<system-reminder>') && text.endsWith('</system-reminder>'));
      if (isMetaPrompt) continue;
      if (text.length === 0) continue;
      lastUser = text;
      assistantParts.length = 0;
      turnTools = [];
    } else if (role === 'assistant') {
      turnTools.push(...transcriptToolNames(content));
      if (text.length > 0) assistantParts.push(text);
    }
  }
  const lastAssistant = assistantParts.join('\n\n');
  if (lastUser.length === 0 || lastAssistant.length === 0) return null;
  return {
    question: lastUser,
    answer: lastAssistant,
    readOnly: turnTools.every((name) => READ_ONLY_TOOL_NAMES.has(name)),
  };
}
