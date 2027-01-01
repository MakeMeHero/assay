import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isInside } from '@assay/providers';
import type { ResolvedConfig } from './config.js';
import { UsageError } from './args.js';

export async function resolveWorkspace(input: string, cwd: string, roots: string[]): Promise<string> {
  const absolute = path.resolve(cwd, input);
  let resolved: string;
  try {
    resolved = await realpath(absolute);
  } catch (error) {
    throw new UsageError(`workspace does not exist: ${absolute}`);
  }
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new UsageError(`workspace is not a directory: ${resolved}`);

  const realRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return path.resolve(root);
      }
    }),
  );
  if (!realRoots.some((root) => isInside(root, resolved))) {
    throw new UsageError(`workspace ${resolved} is outside config.workspace_roots`);
  }
  return resolved;
}

export function printIssues(issues: Array<{ path: string; message: string; keyword?: string }>): void {
  for (const issue of issues) {
    process.stderr.write(`  ${issue.path}: ${issue.message}${issue.keyword ? ` [${issue.keyword}]` : ''}\n`);
  }
}

export function describeConfig(config: ResolvedConfig): string {
  return [
    `  config:       ${config.path}`,
    `  database:     ${config.database}`,
    `  evidence_dir: ${config.evidenceDir}`,
    `  roots:        ${config.workspaceRoots.join(', ')}`,
    ...(config.answerCriteria
      ? [`  criteria:     ${config.answerCriteria.length} standing acceptance point(s) for answer verify`]
      : []),
  ].join('\n');
}
