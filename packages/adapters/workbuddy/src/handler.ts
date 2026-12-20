import {
  handleHostHook,
  type HookAdapterResult,
  type HookAdapterRuntime,
} from '@assay/adapter-hook-host';
import { WORKBUDDY_HOOK_PROFILE } from './profile.js';

export type WorkBuddyHookResult = HookAdapterResult;

export async function handleWorkBuddyHook(
  event: Record<string, unknown>,
  runtime: HookAdapterRuntime,
): Promise<WorkBuddyHookResult> {
  return handleHostHook(event, WORKBUDDY_HOOK_PROFILE, runtime);
}
