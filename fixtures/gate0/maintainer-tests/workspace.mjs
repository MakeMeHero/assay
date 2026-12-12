import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function importWorkspaceSource(relativePath) {
  const workspace = process.env.ASSAY_WORKSPACE;
  if (!workspace || !path.isAbsolute(workspace)) {
    throw new Error('ASSAY_WORKSPACE must be an absolute path');
  }
  if (!process.env.ASSAY_TASK) {
    throw new Error('ASSAY_TASK is required');
  }

  const modulePath = path.resolve(workspace, relativePath);
  return import(pathToFileURL(modulePath).href);
}
