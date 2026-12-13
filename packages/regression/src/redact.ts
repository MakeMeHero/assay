import os from 'node:os';
import path from 'node:path';
import type { RedactionRecord, RedactionRuleCount } from '@assay/core';

export interface RedactionOptions {
  workspace?: string | null;
  extraPaths?: string[];
  extraRules?: Array<{ rule: string; pattern: RegExp; replacement: string }>;
}

interface Rule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pathVariants(value: string): string[] {
  const normalized = path.resolve(value);
  // Keep the raw spelling as well: a Windows path captured in a fixture must
  // still be redactable when the exporter runs on Linux (and vice versa).
  const variants = new Set<string>([
    value,
    value.replaceAll('\\', '/'),
    normalized,
    normalized.replaceAll('\\', '/'),
  ]);
  if (process.platform === 'win32') {
    variants.add(normalized.toLowerCase());
    variants.add(value.toLowerCase());
  }
  return [...variants].filter((item) => item.length > 0).sort((left, right) => right.length - left.length);
}

/**
 * Redaction runs before evidence or samples leave the project. It removes
 * absolute workspace/user paths and common secret shapes. It never changes
 * result-bearing evidence values such as check ids, counts or verdicts.
 */
export function buildRedactionRules(options: RedactionOptions = {}): Rule[] {
  const rules: Rule[] = [];
  const paths = [
    ...(options.workspace ? [options.workspace] : []),
    ...(options.extraPaths ?? []),
  ];
  for (const [index, value] of paths.entries()) {
    if (!value || value.trim().length === 0) continue;
    for (const variant of pathVariants(value)) {
      rules.push({
        name: index === 0 ? 'workspace_path' : `external_path_${index}`,
        pattern: new RegExp(escapeRegExp(variant), 'g'),
        replacement: index === 0 ? '<workspace>' : '<external>',
      });
    }
  }
  const home = os.homedir();
  if (home) {
    for (const variant of pathVariants(home)) {
      rules.push({ name: 'home_path', pattern: new RegExp(escapeRegExp(variant), 'g'), replacement: '<home>' });
    }
  }
  rules.push(
    {
      name: 'api_key',
      pattern: /\b(sk|pk|rk|api|key)[-_][A-Za-z0-9_-]{16,}\b/g,
      replacement: '<redacted-api-key>',
    },
    {
      name: 'bearer_token',
      pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
      replacement: 'Bearer <redacted-token>',
    },
    {
      name: 'password_assignment',
      pattern: /\b(password|passwd|secret|token)\s*[:=]\s*["']?[^\s"',}]{6,}/gi,
      replacement: '$1=<redacted>',
    },
    {
      name: 'private_key_block',
      pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      replacement: '<redacted-private-key>',
    },
    ...(options.extraRules ?? []).map((item) => ({
      name: item.rule,
      pattern: item.pattern,
      replacement: item.replacement,
    })),
  );
  return rules;
}

export interface RedactValueResult {
  value: unknown;
  rules: RedactionRuleCount[];
}

export function redactValue(value: unknown, rules: Rule[]): RedactValueResult {
  const counts = new Map<string, number>();
  const redactString = (text: string): string => {
    let output = text;
    for (const rule of rules) {
      output = output.replace(rule.pattern, (...args) => {
        const previous = counts.get(rule.name) ?? 0;
        counts.set(rule.name, previous + 1);
        return typeof args[0] === 'string' ? rule.replacement : rule.replacement;
      });
    }
    return output;
  };
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redactString(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') {
      const output: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(item as Record<string, unknown>)) {
        output[redactString(key)] = walk(nested);
      }
      return output;
    }
    return item;
  };
  return {
    value: walk(value),
    rules: [...counts.entries()]
      .map(([rule, count]) => ({ rule, count }))
      .sort((left, right) => left.rule.localeCompare(right.rule)),
  };
}

export function redactRecord(
  rules: RedactionRuleCount[],
  recordRef: string,
): RedactionRecord {
  return {
    status: 'completed',
    record_ref: recordRef,
    rules,
  };
}

export function mergeRuleCounts(...groups: RedactionRuleCount[][]): RedactionRuleCount[] {
  const counts = new Map<string, number>();
  for (const group of groups) {
    for (const item of group) counts.set(item.rule, (counts.get(item.rule) ?? 0) + item.count);
  }
  return [...counts.entries()]
    .map(([rule, count]) => ({ rule, count }))
    .sort((left, right) => left.rule.localeCompare(right.rule));
}