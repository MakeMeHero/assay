export * from './file-provider.js';
export * from './git-baseline.js';
export * from './git-provider.js';
export * from './answer-evidence.js';
export * from './answer-provider.js';
export * from './llm-judge-provider.js';
export * from './http-provider.js';
export * from './path-safety.js';
export * from './process-runner.js';
export * from './redact.js';
export * from './test-provider.js';
export * from './browser-provider.js';
export * from './database-provider.js';
export * from './database-safety.js';
export * from './enterprise-api-provider.js';
export * from './kubernetes-provider.js';

import type { EvidenceProvider } from '@assay/core';
import { FileProvider } from './file-provider.js';
import { GitProvider } from './git-provider.js';
import { AnswerProvider } from './answer-provider.js';
import { LlmJudgeProvider } from './llm-judge-provider.js';
import { HttpProvider } from './http-provider.js';
import { TestProvider } from './test-provider.js';
import { BrowserProvider } from './browser-provider.js';
import { DatabaseProvider } from './database-provider.js';
import { EnterpriseApiProvider } from './enterprise-api-provider.js';
import { KubernetesProvider } from './kubernetes-provider.js';

/** P0 core providers; always available and required by doctor. */
export const CORE_PROVIDER_NAMES = ['file', 'git', 'test', 'http'] as const;

export function createCoreProviders(): Map<string, EvidenceProvider> {
  const providers: EvidenceProvider[] = [
    new FileProvider(),
    new GitProvider(),
    new TestProvider(),
    new HttpProvider(),
  ];
  return new Map(providers.map((provider) => [provider.name, provider]));
}

export function createDefaultProviders(): Map<string, EvidenceProvider> {
  const providers = createCoreProviders();
  for (const provider of [
    new BrowserProvider(),
    new DatabaseProvider(),
    new EnterpriseApiProvider(),
    new KubernetesProvider(),
    new AnswerProvider(),
    new LlmJudgeProvider(),
  ] as EvidenceProvider[]) {
    providers.set(provider.name, provider);
  }
  return providers;
}
