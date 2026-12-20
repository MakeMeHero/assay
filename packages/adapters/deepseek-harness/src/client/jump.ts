import {
  findTurnElement,
  resolveJumpTarget,
  type JumpTarget,
  type TurnElementLike,
  type TurnQueryRootLike,
  type WorkbenchRecord,
} from './helpers';
import type { Translate } from './locales';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastInput {
  tone?: ToastTone;
  message: string;
  durationMs?: number;
  actionLabel?: string | null;
  action?: (() => void) | null;
}

export interface WorkbenchToastState {
  seq: number;
  tone: ToastTone;
  message: string;
  durationMs: number;
  actionLabel: string | null;
  action: (() => void) | null;
}

export interface ObservableLike<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export interface ToastSource {
  readonly hooks: { readonly toast: ObservableLike<WorkbenchToastState | null> };
  readonly notify: (input: ToastInput) => number;
  readonly dismiss: (seq?: number) => void;
}

const TOAST_DURATION: Record<ToastTone, number> = {
  info: 3500,
  success: 3200,
  warning: 6500,
  error: 7000,
};

export function createToastSource(): ToastSource {
  let state: WorkbenchToastState | null = null;
  let seq = 0;
  const listeners = new Set<() => void>();
  const publish = (next: WorkbenchToastState | null): void => {
    state = next;
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // a failing subscriber must not block other subscribers
      }
    }
  };
  return {
    hooks: {
      toast: {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    },
    notify: (input) => {
      const tone: ToastTone = input.tone ?? 'info';
      seq += 1;
      const durationMs =
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
          ? input.durationMs
          : TOAST_DURATION[tone];
      publish({
        seq,
        tone,
        message: input.message,
        durationMs,
        actionLabel: input.actionLabel ?? null,
        action: typeof input.action === 'function' ? input.action : null,
      });
      return seq;
    },
    dismiss: (expectedSeq) => {
      if (state === null) return;
      if (expectedSeq !== undefined && state.seq !== expectedSeq) return;
      publish(null);
    },
  };
}

export interface JumpDocumentLike extends TurnQueryRootLike {
  documentElement?: unknown;
  body?: unknown;
  querySelectorAll(selector: string): ArrayLike<TurnElementLike>;
}

export interface MutationObserverLike {
  observe(target: unknown, options: Record<string, unknown>): void;
  disconnect(): void;
}

export type MutationObserverFactory = (callback: () => void) => MutationObserverLike;

export type JumpOutcome = 'found' | 'timeout' | 'cancelled';

export interface TurnJumpOptions {
  turn: number;
  timeoutMs?: number;
  highlightMs?: number;
  document?: JumpDocumentLike;
  MutationObserverCtor?: MutationObserverFactory;
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  onSuccess?: (element: TurnElementLike) => void;
  onTimeout?: () => void;
  loadHistory?: () => Promise<void> | void;
}

export interface TurnJumpHandle {
  readonly outcome: Promise<JumpOutcome>;
  cancel(): void;
}

const HIGHLIGHT_CLASS = 'assay-wb-jump-highlight';

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function startTurnJump(options: TurnJumpOptions): TurnJumpHandle {
  const timeoutMs = options.timeoutMs ?? 8000;
  const highlightMs = options.highlightMs ?? 2600;
  const doc = options.document ?? (typeof document !== 'undefined' ? (document as unknown as JumpDocumentLike) : undefined);
  let state: 'pending' | JumpOutcome = 'pending';
  let resolveOutcome!: (value: JumpOutcome) => void;
  const outcome = new Promise<JumpOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  let observer: MutationObserverLike | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let frameId: number | null = null;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduled = false;

  const stopFrame = (): void => {
    if (frameId !== null) {
      try {
        options.cancelAnimationFrame?.(frameId);
      } catch {
        // ignore cancellation errors
      }
      frameId = null;
    }
    if (frameTimer !== null) {
      clearTimeout(frameTimer);
      frameTimer = null;
    }
    scheduled = false;
  };

  const cleanupWatchers = (): void => {
    if (observer !== null) {
      try {
        observer.disconnect();
      } catch {
        // ignore disconnect errors
      }
      observer = null;
    }
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    stopFrame();
  };

  const highlightElement = (element: TurnElementLike): void => {
    try {
      if (doc !== undefined) {
        const previous = doc.querySelectorAll(`.${HIGHLIGHT_CLASS}`);
        for (let index = 0; index < previous.length; index += 1) {
          previous[index]?.classList?.remove(HIGHLIGHT_CLASS);
        }
      }
    } catch {
      // ignore stale highlight cleanup failures
    }
    try {
      element.classList?.add(HIGHLIGHT_CLASS);
    } catch {
      // ignore highlight failures
    }
    try {
      if (typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
      }
    } catch {
      try {
        element.scrollIntoView?.();
      } catch {
        // ignore scroll failures
      }
    }
    if (highlightMs > 0) {
      highlightTimer = setTimeout(() => {
        highlightTimer = null;
        try {
          element.classList?.remove(HIGHLIGHT_CLASS);
        } catch {
          // ignore highlight cleanup failures
        }
      }, highlightMs);
    }
  };

  const scan = (): boolean => {
    if (state !== 'pending' || doc === undefined) return false;
    const element = findTurnElement(doc, options.turn);
    if (element === null) return false;
    state = 'found';
    cleanupWatchers();
    highlightElement(element);
    try {
      options.onSuccess?.(element);
    } catch {
      // callbacks must not break jump settlement
    }
    resolveOutcome('found');
    return true;
  };

  const scheduleScan = (): void => {
    if (state !== 'pending' || scheduled) return;
    scheduled = true;
    if (typeof options.requestAnimationFrame === 'function') {
      frameId = options.requestAnimationFrame(() => {
        frameId = null;
        scheduled = false;
        scan();
      });
    } else if (typeof requestAnimationFrame === 'function') {
      frameId = requestAnimationFrame(() => {
        frameId = null;
        scheduled = false;
        scan();
      });
    } else {
      frameTimer = setTimeout(() => {
        frameTimer = null;
        scheduled = false;
        scan();
      }, 0);
    }
  };

  const cancel = (): void => {
    if (state !== 'pending') return;
    state = 'cancelled';
    cleanupWatchers();
    resolveOutcome('cancelled');
  };

  if (state === 'pending' && doc !== undefined) scan();

  if (state === 'pending') {
    const observerCtor =
      options.MutationObserverCtor ??
      (typeof MutationObserver !== 'undefined'
        ? (MutationObserver as unknown as MutationObserverFactory)
        : undefined);
    const target = doc?.documentElement ?? doc?.body ?? null;
    if (observerCtor !== undefined && target !== null && target !== undefined) {
      try {
        observer = observerCtor(() => {
          scheduleScan();
        });
        observer.observe(target, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['hidden', 'data-chat-turn', 'data-chat-flow-kind'],
        });
      } catch {
        observer = null;
      }
    }
    if (observer === null) {
      pollTimer = setInterval(() => {
        scan();
      }, 150);
    }
    timeoutTimer = setTimeout(() => {
      if (state !== 'pending') return;
      state = 'timeout';
      cleanupWatchers();
      try {
        options.onTimeout?.();
      } catch {
        // callbacks must not break jump settlement
      }
      resolveOutcome('timeout');
    }, timeoutMs);
    if (typeof options.loadHistory === 'function') {
      try {
        const pending = options.loadHistory();
        if (pending !== undefined && pending !== null && typeof (pending as Promise<void>).catch === 'function') {
          (pending as Promise<void>).catch(() => {});
        }
      } catch {
        // history loading is best effort
      }
    }
  }

  return { outcome, cancel };
}

export interface JumpContextLike {
  get?(name: string): unknown;
  sessions?: unknown;
  uiWorkspace?: unknown;
}

export function createHistoryLoader(
  ctx: JumpContextLike | null | undefined,
  sessionId: string,
  turnStartSeq: number | null,
): (() => Promise<void>) | null {
  if (typeof turnStartSeq !== 'number' || !Number.isInteger(turnStartSeq) || turnStartSeq < 0) return null;
  return async () => {
    let reference: {
      ready?: Promise<unknown>;
      binding?: { session?: { loadThrough?: (seq: number) => Promise<void> } };
      session?: { loadThrough?: (seq: number) => Promise<void> };
      release?: () => void;
    } | null = null;
    try {
      const sessions = (typeof ctx?.get === 'function' ? ctx.get('sessions') : ctx?.sessions) as {
        retain?: (id: string, options: Record<string, unknown>) => typeof reference;
      } | undefined;
      if (sessions === undefined || sessions === null || typeof sessions.retain !== 'function') return;
      reference = sessions.retain(sessionId, { source: 'assayWorkbench', connection: true });
      if (reference === null || reference === undefined) return;
      if (reference.ready !== undefined && typeof reference.ready.then === 'function') {
        await reference.ready;
      }
      const session = reference.binding?.session ?? reference.session;
      if (session !== undefined && typeof session.loadThrough === 'function') {
        await session.loadThrough(turnStartSeq);
      }
    } catch {
      // best-effort history loading; the DOM observer remains the source of truth
    } finally {
      try {
        reference?.release?.();
      } catch {
        // ignore release failures
      }
    }
  };
}

export interface JumpHandlerController {
  readonly jump: (record: Pick<WorkbenchRecord, 'session_id' | 'turn' | 'turn_start_seq'>, t: Translate) => void;
  readonly dispose: () => void;
}

export interface JumpHandlerOptions {
  timeoutMs?: number;
  highlightMs?: number;
  document?: JumpDocumentLike;
  MutationObserverCtor?: MutationObserverFactory;
}

export function createJumpHandlerController(
  ctx: JumpContextLike | null | undefined,
  notify: ToastSource['notify'],
  options: JumpHandlerOptions = {},
): JumpHandlerController {
  let generation = 0;
  let activeJump: TurnJumpHandle | null = null;

  const cancelActive = (): void => {
    if (activeJump !== null) {
      activeJump.cancel();
      activeJump = null;
    }
  };

  const handleJump = (
    record: Pick<WorkbenchRecord, 'session_id' | 'turn' | 'turn_start_seq'>,
    t: Translate,
  ): void => {
    const target = resolveJumpTarget(record);
    if (target.kind === 'none') {
      notify({ tone: 'warning', message: t('toast.jumpNoSession') });
      return;
    }
    if (target.kind === 'session') {
      const uiWorkspace = (typeof ctx?.get === 'function' ? ctx.get('uiWorkspace') : ctx?.uiWorkspace) as {
        openSession?: (sessionId: string) => void;
      } | undefined;
      const openSession = typeof uiWorkspace?.openSession === 'function' ? uiWorkspace.openSession.bind(uiWorkspace) : null;
      if (openSession === null) {
        notify({ tone: 'error', message: t('toast.jumpUnsupported') });
        return;
      }
      try {
        openSession(target.sessionId);
      } catch {
        notify({ tone: 'error', message: t('toast.jumpOpenFailed') });
        return;
      }
      notify({ tone: 'info', message: t('toast.jumpSessionOnly'), durationMs: 4500 });
      return;
    }
    const runLocator = (openFirst: boolean): void => {
      generation += 1;
      const myGeneration = generation;
      cancelActive();
      if (openFirst) {
        const uiWorkspace = (typeof ctx?.get === 'function' ? ctx.get('uiWorkspace') : ctx?.uiWorkspace) as {
          openSession?: (sessionId: string) => void;
        } | undefined;
        const openSession = typeof uiWorkspace?.openSession === 'function' ? uiWorkspace.openSession.bind(uiWorkspace) : null;
        if (openSession === null) {
          notify({ tone: 'error', message: t('toast.jumpUnsupported') });
          return;
        }
        try {
          openSession(target.sessionId);
        } catch {
          notify({ tone: 'error', message: t('toast.jumpOpenFailed') });
          return;
        }
      }
      notify({ tone: 'info', message: t('toast.jumpOpening', { turn: target.turn as number }), durationMs: 2200 });
      let completed = false;
      const historyLoader = createHistoryLoader(ctx, target.sessionId, target.turnStartSeq);
      const handle = startTurnJump({
        turn: target.turn as number,
        timeoutMs: options.timeoutMs,
        highlightMs: options.highlightMs,
        document: options.document,
        MutationObserverCtor: options.MutationObserverCtor,
        loadHistory: historyLoader ?? undefined,
        onSuccess: () => {
          completed = true;
          if (myGeneration !== generation) return;
          activeJump = null;
          notify({
            tone: 'success',
            message: t('toast.jumpLocated', { turn: target.turn as number }),
            durationMs: 3000,
          });
        },
        onTimeout: () => {
          completed = true;
          if (myGeneration !== generation) return;
          activeJump = null;
          notify({
            tone: 'warning',
            message: t('toast.jumpNotFound', { turn: target.turn as number }),
            durationMs: 9000,
            actionLabel: t('toast.jumpRetry'),
            action: () => {
              if (myGeneration === generation) runLocator(false);
            },
          });
        },
      });
      if (!completed && myGeneration === generation) activeJump = handle;
    };
    runLocator(true);
  };

  return {
    jump: handleJump,
    dispose: () => {
      generation += 1;
      cancelActive();
    },
  };
}

export type { JumpTarget };
