import { createFallbackTranslate, zh, type Translate } from './locales';

export const ASSAY_SETTINGS_ENDPOINT = 'api/assay-settings';

export interface AssaySettingsView {
  useExternalJudge: boolean;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
}

export interface AssaySettingsSaveInput {
  useExternalJudge: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface AssaySettingsSaveResult {
  value: AssaySettingsView;
  connectivity?: { ok: boolean; detail?: string } | undefined;
}

export interface SettingsValidationError {
  ok: false;
  code: 'invalid-url' | 'missing-model' | 'missing-api-key';
  message: string;
}

const FALLBACK_T = createFallbackTranslate(zh);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveEndpoint(): string {
  try {
    if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
      return new URL(ASSAY_SETTINGS_ENDPOINT, document.baseURI).toString();
    }
  } catch {
    // fall through to the relative endpoint
  }
  return ASSAY_SETTINGS_ENDPOINT;
}

export class AssaySettingsRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AssaySettingsRequestError';
    this.code = code;
  }
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return fallback;
}

function normalizeView(value: unknown): AssaySettingsView {
  if (!isRecord(value)) throw new AssaySettingsRequestError('invalid-response', 'invalid settings response');
  return {
    useExternalJudge: value.useExternalJudge === true,
    baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
    model: typeof value.model === 'string' ? value.model : '',
    apiKeyConfigured: value.apiKeyConfigured === true,
  };
}

async function postSettings(body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(resolveEndpoint(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok || !isRecord(parsed) || parsed.ok !== true) {
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
    const code = typeof error?.code === 'string' ? error.code : 'request-failed';
    const message = typeof error?.message === 'string' && error.message.length > 0
      ? error.message
      : `HTTP ${String(response.status)}`;
    throw new AssaySettingsRequestError(code, message);
  }
  return parsed;
}

export async function fetchAssaySettings(signal?: AbortSignal): Promise<AssaySettingsView> {
  const parsed = await postSettings({ action: 'load' }, signal);
  return normalizeView(parsed.value);
}

export async function saveAssaySettings(
  input: AssaySettingsSaveInput,
  signal?: AbortSignal,
): Promise<AssaySettingsSaveResult> {
  const parsed = await postSettings({ action: 'save', settings: input }, signal);
  const value = normalizeView(parsed.value);
  const connectivity = isRecord(parsed.connectivity)
    ? {
        ok: parsed.connectivity.ok === true,
        ...(typeof parsed.connectivity.detail === 'string' ? { detail: parsed.connectivity.detail } : {}),
      }
    : undefined;
  return { value, ...(connectivity === undefined ? {} : { connectivity }) };
}

export function validateSettingsForm(
  input: AssaySettingsSaveInput,
  apiKeyConfigured: boolean,
): { ok: true } | SettingsValidationError {
  if (!input.useExternalJudge) return { ok: true };
  const baseUrl = input.baseUrl.trim();
  let validUrl = baseUrl.length > 0;
  if (validUrl) {
    try {
      const url = new URL(baseUrl);
      validUrl =
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.username.length === 0 &&
        url.password.length === 0;
    } catch {
      validUrl = false;
    }
  }
  if (!validUrl) return { ok: false, code: 'invalid-url', message: 'URL must be a valid http(s) URL without credentials' };
  if (input.model.trim().length === 0) return { ok: false, code: 'missing-model', message: 'model is required' };
  if (input.apiKey.trim().length === 0 && !apiKeyConfigured) {
    return { ok: false, code: 'missing-api-key', message: 'API key is required' };
  }
  return { ok: true };
}

export function formatSettingsError(
  error: { code?: unknown; message?: unknown } | null | undefined,
  t: Translate = FALLBACK_T,
): string {
  const code = typeof error?.code === 'string' ? error.code : '';
  const detail = typeof error?.message === 'string' && error.message.trim().length > 0
    ? error.message.trim()
    : undefined;
  switch (code) {
    case 'invalid-url':
      return t('settings.error.invalidUrl');
    case 'missing-model':
      return t('settings.error.missingModel');
    case 'missing-api-key':
      return t('settings.error.missingApiKey');
    case 'invalid-api-key':
      return t('settings.error.invalidApiKey');
    case 'invalid-request':
      return t('settings.error.invalidRequest');
    case 'connectivity-failed':
      return t('settings.error.connectivity', { detail: detail ?? t('error.unknown') });
    case 'save-failed':
      return t('settings.error.saveFailed', { detail: detail ?? t('error.unknown') });
    default:
      return detail === undefined ? t('error.unknown') : t('settings.error.saveFailed', { detail });
  }
}

export function describeSettingsError(error: unknown, fallback: string): string {
  return errorMessageOf(error, fallback);
}
