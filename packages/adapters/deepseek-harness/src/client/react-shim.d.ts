declare module 'react' {
  export type ReactNode = any;
  export function useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]): T;
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
}

declare module 'react/jsx-runtime' {
  export namespace JSX {
    interface Element {
      readonly type?: unknown;
      readonly props?: unknown;
      readonly key?: unknown;
    }
    interface IntrinsicElements {
      [elementName: string]: Record<string, unknown>;
    }
    interface ElementChildrenAttribute {
      children: Record<string, never>;
    }
    interface IntrinsicAttributes {
      key?: string | number | null;
    }
  }
  export function jsx(type: unknown, props: unknown, key?: unknown): JSX.Element;
  export function jsxs(type: unknown, props: unknown, key?: unknown): JSX.Element;
  export const Fragment: unique symbol;
}
