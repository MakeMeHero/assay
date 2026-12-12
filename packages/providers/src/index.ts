export * from './file-provider.js';
export * from './git-provider.js';
export * from './http-provider.js';
export * from './path-safety.js';
export * from './process-runner.js';
export * from './redact.js';
export * from './test-provider.js';

import type { EvidenceProvider } from '@assay/core';
import { FileProvider } from './file-provider.js';
import { GitProvider } from './git-provider.js';
import { HttpProvider } from './http-provider.js';
import { TestProvider } from './test-provider.js';

export function createDefaultProviders(): Map<string, EvidenceProvider> {
  const providers: EvidenceProvider[] = [
    new FileProvider(),
    new GitProvider(),
    new TestProvider(),
    new HttpProvider(),
  ];
  return new Map(providers.map((provider) => [provider.name, provider]));
}
