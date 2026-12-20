import {
  handleHostHook,
  type HookAdapterResult,
  type HookAdapterRuntime,
} from '@assay/adapter-hook-host';
import { CODEX_HOOK_PROFILE } from './profile.js';

export type CodexHookResult = HookAdapterResult;

export async function handleCodexHook(
  event: Record<string, unknown>,
  runtime: HookAdapterRuntime,
  options: { event?: string } = {},
): Promise<CodexHookResult> {
  return handleHostHook(event, CODEX_HOOK_PROFILE, runtime, {
    ...(options.event === undefined ? {} : { eventOverride: options.event }),
  });
}
