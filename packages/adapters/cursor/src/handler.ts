import {
  handleHostHook,
  type HookAdapterResult,
  type HookAdapterRuntime,
} from '@assay/adapter-hook-host';
import { CURSOR_HOOK_PROFILE } from './profile.js';

export type CursorHookResult = HookAdapterResult;

/**
 * Handle a Cursor hook event. Cursor payloads do not reliably name the event,
 * so callers pass the event name explicitly (e.g. `stop`).
 */
export async function handleCursorHook(
  event: Record<string, unknown>,
  runtime: HookAdapterRuntime,
  options: { event?: string } = {},
): Promise<CursorHookResult> {
  return handleHostHook(event, CURSOR_HOOK_PROFILE, runtime, {
    ...(options.event === undefined ? {} : { eventOverride: options.event }),
  });
}
