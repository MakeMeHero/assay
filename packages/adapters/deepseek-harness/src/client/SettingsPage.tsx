import { useEffect, useRef, useState } from 'react';
import { createFallbackTranslate, zh, type Translate } from './locales';
import {
  AssaySettingsRequestError,
  decodeModelVal,
  describeSettingsError,
  encodeModelVal,
  fetchAssaySettings,
  findCatalogModel,
  formatModelOption,
  formatSelectionText,
  formatSettingsError,
  saveAssaySettings,
  validateSettingsForm,
  type AssaySettingsSaveInput,
  type AssaySettingsView,
  type JudgeCatalogFailure,
  type JudgeCatalogGroup,
  type ModelSelection,
} from './settings-helpers';

export interface AssaySettingsPageProps {
  view?: string;
  t?: Translate;
}

interface SettingsCatalogState {
  groups: JudgeCatalogGroup[];
  defaultSelection: ModelSelection | null;
  failures: JudgeCatalogFailure[];
  catalogError: string;
}

const FALLBACK_T = createFallbackTranslate(zh);

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'AbortError' || record.code === 'ABORT_ERR';
}

function catalogFromView(view: AssaySettingsView): SettingsCatalogState {
  return {
    groups: view.groups,
    defaultSelection: view.defaultSelection,
    failures: view.failures,
    catalogError: view.catalogError,
  };
}

export function AssaySettingsPage(props: AssaySettingsPageProps) {
  const t = props.t ?? FALLBACK_T;
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [useExternalJudge, setUseExternalJudge] = useState(false);
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const [catalog, setCatalog] = useState<SettingsCatalogState>({
    groups: [],
    defaultSelection: null,
    failures: [],
    catalogError: '',
  });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const mountedRef = useRef(true);

  const applyView = (view: AssaySettingsView): void => {
    setUseExternalJudge(view.useExternalJudge);
    setSelection(view.selection);
    setCatalog(catalogFromView(view));
  };

  useEffect(() => {
    mountedRef.current = true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let cancelled = false;
    setStatus('loading');
    setLoadError('');
    fetchAssaySettings(controller?.signal)
      .then((view) => {
        if (cancelled || !mountedRef.current) return;
        applyView(view);
        setFeedback(null);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled || !mountedRef.current || isAbortError(error)) return;
        setLoadError(describeSettingsError(error, t('settings.error.load')));
        setStatus('error');
      });
    return () => {
      cancelled = true;
      mountedRef.current = false;
      controller?.abort();
    };
  }, [reloadToken]);

  const handleRefreshModels = async (): Promise<void> => {
    if (saving || catalogLoading) return;
    setCatalogLoading(true);
    setFeedback(null);
    try {
      const view = await fetchAssaySettings();
      if (!mountedRef.current) return;
      setCatalog(catalogFromView(view));
      const total = view.groups.reduce((sum, group) => sum + group.models.length, 0);
      setFeedback({ kind: 'success', text: t('settings.modelsRefreshed', { count: total }) });
    } catch (error) {
      if (!mountedRef.current) return;
      setFeedback({
        kind: 'error',
        text: t('settings.error.loadModels', { detail: describeSettingsError(error, t('error.unknown')) }),
      });
    } finally {
      if (mountedRef.current) setCatalogLoading(false);
    }
  };

  const handleSubmit = async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const input: AssaySettingsSaveInput = { useExternalJudge, selection };
    const validation = validateSettingsForm(input);
    if (!validation.ok) {
      setFeedback({ kind: 'error', text: formatSettingsError(validation, t) });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const result = await saveAssaySettings(input);
      if (!mountedRef.current) return;
      applyView(result.value);
      const detail = result.connectivity?.detail;
      setFeedback({
        kind: 'success',
        text: result.value.useExternalJudge && detail !== undefined
          ? t('settings.savedWithConnectivity', { detail })
          : t('settings.saved'),
      });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof AssaySettingsRequestError) {
        setFeedback({ kind: 'error', text: formatSettingsError({ code: error.code, message: error.message }, t) });
      } else {
        setFeedback({
          kind: 'error',
          text: formatSettingsError({
            code: 'save-failed',
            message: describeSettingsError(error, t('error.unknown')),
          }, t),
        });
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  if (status === 'loading') {
    return (
      <div className="assay-settings-root" data-assay-settings="loading">
        <div className="assay-settings-state" role="status">{t('settings.loading')}</div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="assay-settings-root" data-assay-settings="error">
        <div className="assay-settings-state is-error" role="alert">
          <span>{t('settings.loadError')}{loadError.length > 0 ? `：${loadError}` : ''}</span>
          <button
            type="button"
            className="assay-settings-secondary"
            onClick={() => setReloadToken((value) => value + 1)}
          >
            {t('settings.retry')}
          </button>
        </div>
      </div>
    );
  }

  const groups = catalog.groups;
  const selectionKey = selection !== null ? encodeModelVal(selection.provider, selection.model) : '';
  const defText = catalog.defaultSelection !== null
    ? formatSelectionText(catalog.defaultSelection, groups)
    : t('settings.defaultModelUnset');
  const effective = selection ?? catalog.defaultSelection;
  const selectedModelEntry = selection !== null
    ? findCatalogModel(groups, selection.provider, selection.model)
    : null;
  const efforts = selectedModelEntry !== null && selectedModelEntry.reasoning !== null
    ? selectedModelEntry.reasoning.efforts
    : [];
  const defaultEffort = selectedModelEntry !== null && selectedModelEntry.reasoning !== null
    ? selectedModelEntry.reasoning.defaultEffort
    : '';
  const totalModels = groups.reduce((sum, group) => sum + group.models.length, 0);
  const modelOptions = [
    <option key="__default__" value="">
      {t('settings.modelDefault', { model: defText })}
    </option>,
    ...groups.map((group) => (
      <optgroup
        key={group.id}
        label={group.name !== group.id ? `${group.name} · ${group.id}` : group.name}
      >
        {group.models.map((m) => (
          <option key={`${group.id}:${m.id}`} value={encodeModelVal(group.id, m.id)}>
            {formatModelOption(m)}
          </option>
        ))}
      </optgroup>
    )),
  ];
  if (selection !== null && selectedModelEntry === null) {
    modelOptions.push(
      <option key="__saved_missing__" value={selectionKey}>
        {t('settings.savedNotInCatalog', { model: `${selection.provider}/${selection.model}` })}
      </option>,
    );
  }
  const effortOptions = [
    <option key="__effort_default__" value="">
      {defaultEffort
        ? `${t('settings.effortDefault')}（${defaultEffort}）`
        : t('settings.effortDefault')}
    </option>,
    ...efforts.map((eff) => (
      <option key={eff.id} value={eff.id}>
        {eff.name !== eff.id ? `${eff.name}（${eff.id}）` : eff.name}
      </option>
    )),
  ];

  return (
    <form className="assay-settings-root" data-assay-settings="ready" onSubmit={handleSubmit} noValidate>
      <div className="assay-settings-header">
        <h4 className="assay-settings-title">{t('settings.title')}</h4>
        <p className="assay-settings-desc">{t('settings.description')}</p>
      </div>
      <div className="assay-settings-toggle-row">
        <div className="assay-settings-toggle-copy">
          <span id="assay-settings-toggle-label" className="assay-settings-toggle-label">
            {t('settings.toggleLabel')}
          </span>
          <span className="assay-settings-toggle-hint">
            {useExternalJudge ? t('settings.toggleOnHint') : t('settings.toggleOffHint')}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={useExternalJudge}
          aria-labelledby="assay-settings-toggle-label"
          className={`assay-settings-switch${useExternalJudge ? ' is-on' : ''}`}
          disabled={saving}
          onClick={() => {
            setUseExternalJudge(!useExternalJudge);
            setFeedback(null);
          }}
        >
          <span className="assay-settings-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      {useExternalJudge ? (
        <div className="assay-settings-fields" data-assay-settings-fields="1">
          <div className="assay-settings-field">
            <div className="assay-settings-model-head">
              <label htmlFor="assay-settings-model" className="assay-settings-label">
                {t('settings.modelLabel')}
              </label>
              <button
                type="button"
                className="assay-settings-refresh"
                disabled={saving || catalogLoading}
                onClick={handleRefreshModels}
              >
                {catalogLoading ? t('settings.modelsRefreshing') : t('settings.modelsRefresh')}
              </button>
            </div>
            {catalogLoading && groups.length === 0 ? (
              <span className="assay-settings-hint" role="status">{t('settings.modelsLoading')}</span>
            ) : null}
            <select
              id="assay-settings-model"
              className="assay-settings-input assay-settings-select"
              value={selectionKey}
              disabled={saving || catalogLoading}
              onChange={(event: any) => {
                const value = String(event.target.value ?? '');
                setSelection(value ? decodeModelVal(value) : null);
                setFeedback(null);
              }}
            >
              {modelOptions}
            </select>
            <span className="assay-settings-hint">
              {t('settings.modelHint', { count: totalModels, groups: groups.length })}
            </span>
            {effective !== null ? (
              <div className="assay-settings-effective">
                {t('settings.effectiveModel', { model: formatSelectionText(effective, groups) })}
              </div>
            ) : null}
            {!catalogLoading && groups.length === 0 ? (
              <div className="assay-settings-warn" role="status">{t('settings.noModelsHint')}</div>
            ) : null}
            {catalog.catalogError ? (
              <div className="assay-settings-warn" role="alert">
                {t('settings.catalogError', { detail: catalog.catalogError })}
              </div>
            ) : null}
            {catalog.failures.length > 0 ? (
              <div className="assay-settings-warn">
                {t('settings.providerFailures', {
                  detail: catalog.failures
                    .slice(0, 3)
                    .map((f) => `${f.name || f.id} (${f.message})`)
                    .join('; '),
                })}
              </div>
            ) : null}
          </div>
          {selection !== null && efforts.length > 0 ? (
            <label className="assay-settings-field" htmlFor="assay-settings-effort">
              <span className="assay-settings-label">{t('settings.effortLabel')}</span>
              <select
                id="assay-settings-effort"
                className="assay-settings-input assay-settings-select"
                value={selection.reasoningEffort ?? ''}
                disabled={saving || catalogLoading}
                onChange={(event: any) => {
                  const effort = String(event.target.value ?? '').trim();
                  setSelection((prev) => prev === null
                    ? null
                    : {
                        provider: prev.provider,
                        model: prev.model,
                        ...(effort ? { reasoningEffort: effort } : {}),
                      });
                  setFeedback(null);
                }}
              >
                {effortOptions}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      <div className="assay-settings-actions">
        <button type="submit" className="assay-settings-save" disabled={saving}>
          {saving
            ? useExternalJudge
              ? t('settings.saving')
              : t('settings.savingOff')
            : t('settings.save')}
        </button>
        {feedback === null ? null : (
          <span
            className={`assay-settings-feedback is-${feedback.kind}`}
            role={feedback.kind === 'error' ? 'alert' : 'status'}
          >
            {feedback.text}
          </span>
        )}
      </div>
    </form>
  );
}
