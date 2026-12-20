import {
  handleHostHook,
  renderBlockReason,
  type HookAdapterResult,
  type HookAdapterRuntime,
} from '@assay/adapter-hook-host';
import { CLAUDE_HOOK_PROFILE } from './profile.js';
import type { ClaudeHookEvent } from './types.js';

export type AdapterRuntime = HookAdapterRuntime;
export type ClaudeHookResult = HookAdapterResult;

export async function handleClaudeHook(event: ClaudeHookEvent, runtime: AdapterRuntime): Promise<ClaudeHookResult> {
  return handleHostHook(event as Record<string, unknown>, CLAUDE_HOOK_PROFILE, runtime);
}

export { renderBlockReason };
