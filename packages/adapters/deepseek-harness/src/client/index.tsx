import { createJumpHandlerController, createToastSource } from './jump';
import { LOCALES, NS, createFallbackTranslate, zh, type Translate } from './locales';
import { WorkbenchToastOverlay } from './Overlay';
import { AssaySettingsPage } from './SettingsPage';
import { WORKBENCH_STYLE_ID, installWorkbenchStyles } from './styles';
import { WorkbenchPage } from './WorkbenchPage';

const PANEL_ID = 'assay-workbench';
const FALLBACK_T = createFallbackTranslate(zh);

export const name = 'assay-dsh-plugin';
export const inject = ['slots', 'locale'];

export function WorkbenchIcon(props: { size?: number; active?: boolean }): unknown {
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 20;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ display: 'block', flex: 'none' }}
    >
      <path d="M12 3.2 19 6v5.1c0 4.2-2.8 7.3-7 9.7-4.2-2.4-7-5.5-7-9.7V6l7-2.8Z" />
      <path d="m8.8 11.9 2.2 2.2 4.2-4.4" />
    </svg>
  );
}

export function apply(ctx: any): void {
  const slots = ctx?.slots;
  if (slots === undefined || slots === null || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    return;
  }
  const locale = ctx?.locale;
  const t: Translate =
    locale !== undefined && locale !== null && typeof locale.bind === 'function' ? locale.bind(NS) : FALLBACK_T;
  const hasEffect = typeof ctx?.effect === 'function';

  if (locale !== undefined && locale !== null && typeof locale.register === 'function' && hasEffect) {
    ctx.effect(() => locale.register(NS, LOCALES), 'assay: workbench locale');
  }
  if (hasEffect) {
    ctx.effect(() => installWorkbenchStyles(), `assay: workbench styles (${WORKBENCH_STYLE_ID})`);
  }

  const toastSource = createToastSource();
  const jumpController = createJumpHandlerController(ctx, toastSource.notify);
  if (hasEffect) {
    ctx.effect(
      () => () => {
        jumpController.dispose();
        toastSource.dismiss();
      },
      'assay: workbench runtime',
    );
  }

  slots.inject('shell.overlay', () =>
    slots.register(
      {
        name: 'shell.overlay',
        id: 'assay-workbench-toast',
        locale: NS,
        inject: () => ({ hooks: { toast: toastSource.hooks.toast }, dismiss: toastSource.dismiss }),
      },
      WorkbenchToastOverlay,
    ),
  );

  slots.inject('main', () =>
    slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ onJumpToRecord: jumpController.jump }),
      },
      WorkbenchPage,
    ),
  );

  slots.inject('plugins.bundle.config', () =>
    slots.register(
      {
        name: 'plugins.bundle.config',
        key: 'assay-dsh-plugin',
        locale: NS,
      },
      AssaySettingsPage,
    ),
  );

  slots.inject('sidebar.panellist', () =>
    slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        locale: NS,
        label: () => t('panel'),
      },
      WorkbenchIcon,
    ),
  );
}

export { WorkbenchPage, WorkbenchIcon as AssayWorkbenchIcon };
