import { useEffect, useState } from 'react';
import { createFallbackTranslate, zh, type Translate } from './locales';
import {
  AssaySettingsRequestError,
  describeSettingsError,
  fetchAssaySettings,
  formatSettingsError,
  saveAssaySettings,
  validateSettingsForm,
  type AssaySettingsSaveInput,
  type AssaySettingsView,
} from './settings-helpers';

export interface AssaySettingsPageProps {
  view?: string;
  t?: Translate;
}

const FALLBACK_T = createFallbackTranslate(zh);

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'AbortError' || record.code === 'ABORT_ERR';
}

export function AssaySettingsPage(props: AssaySettingsPageProps) {
  const t = props.t ?? FALLBACK_T;
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [useExternalJudge, setUseExternalJudge] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiKeyConfigured, setApiKeyConfigured] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const applyView = (view: AssaySettingsView): void => {
    setUseExternalJudge(view.useExternalJudge);
    setBaseUrl(view.baseUrl);
    setModel(view.model);
    setApiKeyConfigured(view.apiKeyConfigured);
    setApiKey('');
    setShowApiKey(false);
  };

  useEffect(() => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let cancelled = false;
    setStatus('loading');
    setLoadError('');
    fetchAssaySettings(controller?.signal)
      .then((view) => {
        if (cancelled) return;
        applyView(view);
        setFeedback(null);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled || isAbortError(error)) return;
        setLoadError(describeSettingsError(error, t('settings.error.load')));
        setStatus('error');
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [reloadToken]);

  const handleSubmit = async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const input: AssaySettingsSaveInput = {
      useExternalJudge,
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
      model: model.trim(),
    };
    const validation = validateSettingsForm(input, apiKeyConfigured);
    if (!validation.ok) {
      setFeedback({ kind: 'error', text: formatSettingsError(validation, t) });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const result = await saveAssaySettings(input);
      applyView(result.value);
      const detail = result.connectivity?.detail;
      setFeedback({
        kind: 'success',
        text: result.value.useExternalJudge && detail !== undefined
          ? t('settings.savedWithConnectivity', { detail })
          : t('settings.saved'),
      });
    } catch (error) {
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
      setSaving(false);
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
            if (useExternalJudge) setShowApiKey(false);
            setUseExternalJudge(!useExternalJudge);
            setFeedback(null);
          }}
        >
          <span className="assay-settings-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      {useExternalJudge ? (
        <div className="assay-settings-fields" data-assay-settings-fields="1">
          <label className="assay-settings-field" htmlFor="assay-settings-url">
            <span className="assay-settings-label">{t('settings.urlLabel')}</span>
            <input
              id="assay-settings-url"
              className="assay-settings-input"
              type="url"
              value={baseUrl}
              placeholder={t('settings.urlPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              onChange={(event: any) => {
                setBaseUrl(event.target.value);
                setFeedback(null);
              }}
            />
            <span className="assay-settings-hint">{t('settings.urlHint')}</span>
          </label>
          <div className="assay-settings-field">
            <label className="assay-settings-label" htmlFor="assay-settings-api-key">
              {t('settings.apiKeyLabel')}
            </label>
            <div className="assay-settings-input-wrap">
              <input
                id="assay-settings-api-key"
                className="assay-settings-input"
                type={showApiKey ? 'text' : 'password'}
                value={apiKey}
                placeholder={apiKeyConfigured ? t('settings.apiKeySavedPlaceholder') : t('settings.apiKeyPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                onChange={(event: any) => {
                  setApiKey(event.target.value);
                  setFeedback(null);
                }}
              />
              <button
                type="button"
                className="assay-settings-eye"
                aria-label={showApiKey ? t('settings.apiKeyHide') : t('settings.apiKeyShow')}
                aria-pressed={showApiKey}
                title={showApiKey ? t('settings.apiKeyHide') : t('settings.apiKeyShow')}
                disabled={saving}
                onClick={() => setShowApiKey((value) => !value)}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {showApiKey ? (
                    <>
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </>
                  ) : (
                    <>
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </>
                  )}
                </svg>
              </button>
            </div>
            <span className="assay-settings-hint">
              {apiKeyConfigured ? t('settings.apiKeySavedHint') : t('settings.apiKeyHint')}
            </span>
          </div>
          <label className="assay-settings-field" htmlFor="assay-settings-model">
            <span className="assay-settings-label">{t('settings.modelLabel')}</span>
            <input
              id="assay-settings-model"
              className="assay-settings-input"
              type="text"
              value={model}
              placeholder={t('settings.modelPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              onChange={(event: any) => {
                setModel(event.target.value);
                setFeedback(null);
              }}
            />
          </label>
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
