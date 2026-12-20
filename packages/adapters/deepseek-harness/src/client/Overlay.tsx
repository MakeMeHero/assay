import { useEffect } from 'react';
import type { WorkbenchToastState } from './jump';
import { IconAlertCircle, IconCheckCircle, IconInfo, IconWarning, IconX } from './icons';
import type { Translate } from './locales';

export interface ToastOverlayProps {
  useToast?: <T>(selector: (state: WorkbenchToastState | null) => T) => T;
  dismiss?: (seq?: number) => void;
  t: Translate;
}

function ToneIcon({ tone }: { tone: WorkbenchToastState['tone'] }) {
  if (tone === 'success') return <IconCheckCircle size={17} />;
  if (tone === 'warning') return <IconWarning size={17} />;
  if (tone === 'error') return <IconAlertCircle size={17} />;
  return <IconInfo size={17} />;
}

export function WorkbenchToastOverlay(props: ToastOverlayProps) {
  const { t, dismiss } = props;
  const toast =
    typeof props.useToast === 'function'
      ? props.useToast((state) => state)
      : null;
  const seq = toast?.seq ?? null;
  const durationMs = toast?.durationMs ?? 0;

  useEffect(() => {
    if (seq === null || !(durationMs > 0) || typeof dismiss !== 'function') return undefined;
    const timer = setTimeout(() => {
      dismiss(seq);
    }, durationMs);
    return () => {
      clearTimeout(timer);
    };
  }, [seq, durationMs, dismiss]);

  if (!toast) return null;
  const close = () => {
    if (typeof dismiss === 'function') dismiss(toast.seq);
  };
  const runAction = () => {
    if (typeof toast.action === 'function') {
      try {
        toast.action();
      } catch {
        close();
      }
    }
  };
  return (
    <div
      className={`assay-wb-toast assay-wb-toast-${toast.tone}`}
      role={toast.tone === 'error' || toast.tone === 'warning' ? 'alert' : 'status'}
      aria-live={toast.tone === 'error' || toast.tone === 'warning' ? 'assertive' : 'polite'}
    >
      <span className="assay-wb-toast-icon">
        <ToneIcon tone={toast.tone} />
      </span>
      <span className="assay-wb-toast-text">{toast.message}</span>
      {toast.action !== null && toast.actionLabel !== null ? (
        <button type="button" className="assay-wb-toast-action" onClick={runAction}>
          {toast.actionLabel}
        </button>
      ) : null}
      <button type="button" className="assay-wb-toast-close" aria-label={t('toast.dismiss')} onClick={close}>
        <IconX size={14} />
      </button>
    </div>
  );
}
