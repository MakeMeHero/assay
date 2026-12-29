/**
 * SQL text guard for the read-only database provider.
 *
 * SQL syntax is never treated as the security boundary. The guard exists only
 * to reject write-shaped statements before they reach the database, while the
 * connection-level controls (read-only open, query_only, SQL statement guard)
 * remain the enforced boundary.
 */

const FORBIDDEN = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'UPSERT',
  'CREATE',
  'DROP',
  'ALTER',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
  'INTO',
  'LOAD_EXTENSION',
  'READFILE',
  'WRITEFILE',
  'ZIPFILE',
  'FTS3_TOKENIZER',
  'SQLITE_DBPAGE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  // RELEASE is a statement-start command already unreachable under the ^(SELECT|WITH)
  // anchor and single-statement guard; keeping it as a bare token blocked columns named "release".
];

export function stripSqlLiterals(sql: string): string {
  let output = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      output += ' ';
      index += 1;
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') index += 1;
      output += ' ';
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index += 2;
      output += ' ';
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

export interface SqlGuardResult {
  ok: boolean;
  reason: string | null;
}

export function assertReadOnlySql(sql: string): SqlGuardResult {
  const stripped = stripSqlLiterals(sql).trim();
  if (stripped.length === 0) return { ok: false, reason: 'SQL must not be empty' };
  const withoutTrailing = stripped.replace(/;\s*$/, '');
  if (withoutTrailing.includes(';')) {
    return { ok: false, reason: 'multi-statement SQL is rejected' };
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutTrailing)) {
    return { ok: false, reason: 'only SELECT or WITH queries are accepted' };
  }
  const upper = withoutTrailing.toUpperCase();
  for (const token of FORBIDDEN) {
    const pattern = new RegExp(`(^|[^A-Z0-9_])${token}([^A-Z0-9_]|$)`);
    if (pattern.test(upper)) {
      return { ok: false, reason: `write-shaped token is rejected: ${token}` };
    }
  }
  return { ok: true, reason: null };
}

const SENSITIVE_COLUMN = /(password|passwd|secret|token|api[_-]?key|authorization|private[_-]?key)/i;

export function isSensitiveColumn(column: string): boolean {
  return SENSITIVE_COLUMN.test(column);
}