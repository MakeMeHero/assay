import {
  handleHostHook,
  type HookAdapterResult,
  type HookAdapterRuntime,
} from '@assay/adapter-hook-host';
import { QODER_CN_HOOK_PROFILE } from './profile.js';

export type QoderCnHookResult = HookAdapterResult;

export async function handleQoderCnHook(
  event: Record<string, unknown>,
  runtime: HookAdapterRuntime,
): Promise<QoderCnHookResult> {
  return handleHostHook(event, QODER_CN_HOOK_PROFILE, runtime);
}
