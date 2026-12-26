import { createFallbackTranslate, zh, type Translate } from './locales';

export const ASSAY_SETTINGS_ENDPOINT = 'api/assay-settings';

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface JudgeReasoningMeta {
  efforts: Array<{ id: string; name: string }>;
  defaultEffort: string;
}

export interface JudgeCatalogModel {
  id: string;
  name: string;
  description: string;
  reasoning: JudgeReasoningMeta | null;
}

export interface JudgeCatalogGroup {
  id: string;
  name: string;
  models: JudgeCatalogModel[];
}

export interface JudgeCatalogFailure {
  id: string;
  name: string;
  message: string;
}

export interface AssaySettingsView {
  useExternalJudge: boolean;
  selection: ModelSelection | null;
  defaultSelection: ModelSelection | null;
  groups: JudgeCatalogGroup[];
  failures: JudgeCatalogFailure[];
  catalogError: string;
}

export interface AssaySettingsSaveInput {
  useExternalJudge: boolean;
  selection: ModelSelection | null;
}

export interface AssaySettingsSaveResult {
  value: AssaySettingsView;
  connectivity?: { ok: boolean; detail?: string } | undefined;
}

export interface SettingsValidationError {
  ok: false;
  code: 'invalid-request';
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

export function normalizeModelSelectionValue(value: unknown): ModelSelection | null {
  if (!isRecord(value)) return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (provider.length === 0 || model.length === 0) return null;
  const out: ModelSelection = { provider, model };
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim().length > 0) {
    out.reasoningEffort = value.reasoningEffort.trim();
  }
  return out;
}

function normalizeReasoningValue(value: unknown): JudgeReasoningMeta | null {
  if (!isRecord(value) || !Array.isArray(value.efforts)) return null;
  const efforts = value.efforts
    .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === 'string' && item.id.length > 0)
    .map((item) => ({
      id: item.id as string,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : (item.id as string),
    }));
  if (efforts.length === 0) return null;
  return { efforts, defaultEffort: typeof value.defaultEffort === 'string' ? value.defaultEffort : '' };
}

function normalizeGroups(value: unknown): JudgeCatalogGroup[] {
  if (!Array.isArray(value)) return [];
  const groups: JudgeCatalogGroup[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === 'string' && m.id.length > 0)
      .map((m) => ({
        id: m.id as string,
        name: typeof m.name === 'string' && m.name.length > 0 ? m.name : (m.id as string),
        description: typeof m.description === 'string' ? m.description : '',
        reasoning: normalizeReasoningValue(m.reasoning),
      }));
    if (models.length > 0) {
      groups.push({
        id: entry.id,
        name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
        models,
      });
    }
  }
  return groups;
}

function normalizeView(value: unknown): AssaySettingsView {
  if (!isRecord(value)) throw new AssaySettingsRequestError('invalid-response', 'invalid settings response');
  return {
    useExternalJudge: value.useExternalJudge === true,
    selection: normalizeModelSelectionValue(value.selection),
    defaultSelection: normalizeModelSelectionValue(value.defaultSelection),
    groups: normalizeGroups(value.groups),
    failures: Array.isArray(value.failures)
      ? value.failures.filter(isRecord).map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          name: typeof item.name === 'string' ? item.name : '',
          message: typeof item.message === 'string' ? item.message : '',
        }))
      : [],
    catalogError: typeof value.catalogError === 'string' ? value.catalogError : '',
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

export function encodeModelVal(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

export function decodeModelVal(value: string): { provider: string; model: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch {
    // fall through to null for malformed option values
  }
  return null;
}

export function findCatalogModel(
  groups: readonly JudgeCatalogGroup[],
  provider: string,
  model: string,
): JudgeCatalogModel | null {
  for (const group of groups) {
    if (group.id !== provider) continue;
    const found = group.models.find((item) => item.id === model);
    if (found !== undefined) return found;
  }
  return null;
}

export function formatModelOption(model: JudgeCatalogModel): string {
  return model.name && model.name !== model.id ? `${model.name}（${model.id}）` : model.id;
}

export function formatSelectionText(sel: ModelSelection | null, groups: readonly JudgeCatalogGroup[]): string {
  if (sel === null) return '';
  const base = `${sel.provider}/${sel.model}`;
  const found = findCatalogModel(groups, sel.provider, sel.model);
  return found !== null && found.name && found.name !== found.id ? `${base} · ${found.name}` : base;
}

export function validateSettingsForm(
  input: AssaySettingsSaveInput,
): { ok: true } | SettingsValidationError {
  if (!input.useExternalJudge) return { ok: true };
  if (input.selection !== null && normalizeModelSelectionValue(input.selection) === null) {
    return { ok: false, code: 'invalid-request', message: 'invalid selection' };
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
    case 'missing-model':
      return t('settings.error.missingModel');
    case 'model-not-found':
      return t('settings.error.modelNotFound');
    case 'catalog-unavailable':
      return t('settings.error.catalogUnavailable', { detail: detail ?? t('error.unknown') });
    case 'invalid-request':
      return detail === undefined ? t('settings.error.invalidRequest') : t('settings.error.invalidRequestDetail', { detail });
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
