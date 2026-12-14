import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  canonicalJson,
  sha256,
  type BrowserProviderConfig,
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { isPrivateAddress, normalizeOrigin, sanitizeUrl, evaluatePointer } from './http-provider.js';

export type BrowserSessionMode = 'fresh' | 'reuse';

export interface BrowserSessionSpec {
  mode: BrowserSessionMode;
  profile?: string;
}

export interface BrowserDomAssertion {
  selector: string;
  visible?: boolean;
  text_equals?: string;
  text_contains?: string;
  count?: number;
}

export interface BrowserNetworkEntry {
  method: string;
  url: string;
  status: number;
  resource_type: string;
  encoded_bytes: number;
}

export interface BrowserScreenshot {
  base64: string;
  bytes: number;
  masked_selectors: string[];
}

export interface BrowserPage {
  readonly driver: string;
  url(): string;
  title(): Promise<string>;
  text(selector: string): Promise<string>;
  isVisible(selector: string): Promise<boolean>;
  count(selector: string): Promise<number>;
  network(): BrowserNetworkEntry[];
  screenshot(maskSelectors: string[]): Promise<BrowserScreenshot>;
  sessionInfo(): { session_id: string; profile: string | null; reused: boolean };
  close(): Promise<void>;
}

export interface BrowserDriver {
  readonly name: string;
  open(input: { url: string; session: BrowserSessionSpec; signal: AbortSignal }): Promise<BrowserPage>;
  health(): Promise<ProviderHealth>;
}

export class BrowserSelectorError extends Error {
  readonly code = 'SELECTOR_NOT_FOUND';
  constructor(message: string) {
    super(message);
    this.name = 'BrowserSelectorError';
  }
}

export class BrowserSessionError extends Error {
  readonly code = 'SESSION_NOT_FOUND';
  constructor(message: string) {
    super(message);
    this.name = 'BrowserSessionError';
  }
}

export interface MockBrowserElement {
  text: string;
  visible: boolean;
  count?: number;
}

export interface MockBrowserState {
  url: string;
  title: string;
  elements: Record<string, MockBrowserElement>;
  network?: BrowserNetworkEntry[];
  screenshot_content?: string;
}

/**
 * Deterministic in-process browser used by P6 sample sets and tests. It is
 * explicitly a simulator: it never claims to have loaded a real page.
 */
export class MockBrowserDriver implements BrowserDriver {
  readonly name = 'mock';
  private readonly states: Map<string, MockBrowserState>;
  private readonly sessions: Map<string, string>;

  constructor(options: {
    states: MockBrowserState[] | Record<string, MockBrowserState>;
    sessions?: Record<string, string>;
  }) {
    this.states = new Map(
      Array.isArray(options.states)
        ? options.states.map((state) => [state.url, state])
        : Object.entries(options.states),
    );
    this.sessions = new Map(Object.entries(options.sessions ?? {}));
  }

  async open(input: { url: string; session: BrowserSessionSpec; signal: AbortSignal }): Promise<BrowserPage> {
    if (input.signal.aborted) throw new DOMException('aborted', 'AbortError');
    const state = this.states.get(input.url) ?? this.states.get(new URL(input.url).pathname);
    if (!state) throw new BrowserSelectorError(`mock page not found: ${input.url}`);
    let sessionId: string;
    let reused = false;
    if (input.session.mode === 'reuse') {
      const profile = input.session.profile as string;
      const existing = this.sessions.get(profile);
      if (!existing) throw new BrowserSessionError(`mock session profile not found: ${profile}`);
      sessionId = existing;
      reused = true;
    } else {
      sessionId = `mock-session-${sha256(input.url).slice(7, 19)}`;
    }
    return new MockBrowserPage(this.name, state, {
      session_id: sessionId,
      profile: input.session.profile ?? null,
      reused,
    });
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'deterministic mock driver (simulated pages)' };
  }
}

class MockBrowserPage implements BrowserPage {
  readonly driver: string;
  private closed = false;
  constructor(
    driver: string,
    private readonly state: MockBrowserState,
    private readonly session: { session_id: string; profile: string | null; reused: boolean },
  ) {
    this.driver = driver;
  }

  url(): string {
    return this.state.url;
  }

  async title(): Promise<string> {
    return this.state.title;
  }

  async text(selector: string): Promise<string> {
    const element = this.state.elements[selector];
    if (!element) throw new BrowserSelectorError(`selector not found: ${selector}`);
    return element.text;
  }

  async isVisible(selector: string): Promise<boolean> {
    return this.state.elements[selector]?.visible === true;
  }

  async count(selector: string): Promise<number> {
    const element = this.state.elements[selector];
    if (!element) return 0;
    return element.count ?? 1;
  }

  network(): BrowserNetworkEntry[] {
    return [...(this.state.network ?? [])];
  }

  async screenshot(maskSelectors: string[]): Promise<BrowserScreenshot> {
    let content = this.state.screenshot_content ?? `${this.state.title}\n${Object.values(this.state.elements).map((e) => e.text).join('\n')}`;
    for (const selector of maskSelectors) {
      const element = this.state.elements[selector];
      if (element) content = content.split(element.text).join('[MASKED]');
    }
    const payload = `MOCKPNG\n${content}\nmasked=${maskSelectors.join(',')}`;
    return {
      base64: Buffer.from(payload, 'utf8').toString('base64'),
      bytes: Buffer.byteLength(payload, 'utf8'),
      masked_selectors: maskSelectors,
    };
  }

  sessionInfo(): { session_id: string; profile: string | null; reused: boolean } {
    return { ...this.session };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface CdpTarget {
  webSocketDebuggerUrl: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => this.onMessage(String(event.data)));
  }

  static async connect(url: string, signal: AbortSignal): Promise<CdpClient> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        cleanup();
        resolve();
      };
      const onError = (): void => {
        cleanup();
        reject(new Error(`cannot connect to browser DevTools socket: ${url}`));
      };
      const onAbort = (): void => {
        cleanup();
        socket.close();
        reject(new DOMException('aborted', 'AbortError'));
      };
      const cleanup = (): void => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    return new CdpClient(socket);
  }

  private onMessage(raw: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (message.method) {
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params ?? {});
      }
    }
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const list = this.listeners.get(method) ?? [];
    list.push(listener);
    this.listeners.set(method, list);
    return () => {
      const current = this.listeners.get(method) ?? [];
      this.listeners.set(method, current.filter((item) => item !== listener));
    };
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // already closed
    }
  }
}

function candidateExecutables(): string[] {
  if (process.env.ASSAY_BROWSER_EXECUTABLE) return [process.env.ASSAY_BROWSER_EXECUTABLE];
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
}

async function waitForDevToolsPort(userDataDir: string, signal: AbortSignal): Promise<{ port: number; wsPath: string }> {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    if (existsSync(file)) {
      const [portLine, wsPath] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
      const port = Number(portLine);
      if (Number.isInteger(port) && port > 0 && wsPath) return { port, wsPath };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('browser did not expose a DevTools port within 15s');
}

class CdpBrowserPage implements BrowserPage {
  readonly driver = 'cdp';
  private readonly responses: BrowserNetworkEntry[] = [];
  private closed = false;

  constructor(
    private readonly client: CdpClient,
    private readonly cdpUrl: string,
    private readonly browser: ChildProcess,
    private readonly userDataDir: string,
    private readonly removeProfileOnClose: boolean,
    private readonly session: { session_id: string; profile: string | null; reused: boolean },
  ) {}

  url(): string {
    return this.cdpUrl;
  }

  async title(): Promise<string> {
    return (await this.evaluate<string>('document.title')) ?? '';
  }

  private async evaluate<T>(expression: string): Promise<T | null> {
    const result = await this.client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: false,
    });
    const value = (result.result as { value?: unknown } | undefined)?.value;
    return (value as T | undefined) ?? null;
  }

  async text(selector: string): Promise<string> {
    const value = await this.evaluate<string | null>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : null; })()`,
    );
    if (value === null) throw new BrowserSelectorError(`selector not found: ${selector}`);
    return value;
  }

  async isVisible(selector: string): Promise<boolean> {
    return (
      (await this.evaluate<boolean>(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false;` +
          ` const rect = el.getBoundingClientRect(); const style = getComputedStyle(el);` +
          ` return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; })()`,
      )) === true
    );
  }

  async count(selector: string): Promise<number> {
    return (
      (await this.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)) ?? 0
    );
  }

  network(): BrowserNetworkEntry[] {
    return [...this.responses];
  }

  recordNetwork(entry: BrowserNetworkEntry): void {
    this.responses.push(entry);
  }

  async screenshot(maskSelectors: string[]): Promise<BrowserScreenshot> {
    for (const selector of maskSelectors) {
      if (/[{};<>]/.test(selector)) throw new ProviderConfigError(`unsafe mask selector: ${selector}`);
    }
    let injected = false;
    if (maskSelectors.length > 0) {
      const css = maskSelectors
        .map(
          (selector) =>
            `${selector}, ${selector} * { visibility: hidden !important; }\n${selector} { background: #000 !important; }`,
        )
        .join('\n');
      await this.evaluate(
        `(() => { const style = document.createElement('style'); style.id = 'assay-mask';` +
          ` style.textContent = ${JSON.stringify(css)}; document.head.appendChild(style); return true; })()`,
      );
      injected = true;
    }
    try {
      const result = await this.client.send('Page.captureScreenshot', { format: 'png' }, 20000);
      const base64 = String((result.data as string | undefined) ?? '');
      return {
        base64,
        bytes: Buffer.from(base64, 'base64').length,
        masked_selectors: maskSelectors,
      };
    } finally {
      if (injected) {
        await this.evaluate(
          `(() => { const el = document.getElementById('assay-mask'); if (el) el.remove(); return true; })()`,
        ).catch(() => undefined);
      }
    }
  }

  sessionInfo(): { session_id: string; profile: string | null; reused: boolean } {
    return { ...this.session };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.client.close();
    if (!this.browser.killed) this.browser.kill();
    if (this.removeProfileOnClose) {
      await rm(this.userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Real-browser driver over the Chrome DevTools Protocol. It launches a local
 * Chromium-family browser with a separate profile, enables read-only domains
 * (Page/Runtime/Network) and never dispatches input events.
 */
export class CdpBrowserDriver implements BrowserDriver {
  readonly name = 'cdp';

  async health(): Promise<ProviderHealth> {
    const executable = candidateExecutables().find((item) => existsSync(item));
    return {
      available: Boolean(executable),
      details: executable ? `chromium-family browser found: ${path.basename(executable)}` : 'no Chromium-family browser found',
    };
  }

  async open(input: { url: string; session: BrowserSessionSpec; signal: AbortSignal }): Promise<BrowserPage> {
    const executable = candidateExecutables().find((item) => existsSync(item));
    if (!executable) throw new ProviderConfigError('no Chromium-family browser executable found');
    const profileKey = input.session.mode === 'reuse' ? (input.session.profile ?? null) : null;
    if (input.session.mode === 'reuse' && !profileKey) {
      throw new ProviderConfigError('session reuse requires an explicit profile');
    }
    const userDataDir = profileKey
      ? path.join(tmpdir(), 'assay-browser-profiles', sha256(profileKey).slice(7, 23))
      : mkdtempSync(path.join(tmpdir(), 'assay-browser-'));
    if (profileKey) await mkdir(userDataDir, { recursive: true });
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--hide-scrollbars',
      'about:blank',
    ];
    const browser = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
    const onAbort = (): void => {
      browser.kill();
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const { port, wsPath } = await waitForDevToolsPort(userDataDir, input.signal);
      const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(input.url)}`, {
        method: 'PUT',
        signal: input.signal,
      });
      if (!response.ok) throw new Error(`cannot create browser target: HTTP ${response.status}`);
      const target = (await response.json()) as CdpTarget;
      const client = await CdpClient.connect(target.webSocketDebuggerUrl, input.signal);
      await client.send('Page.enable');
      await client.send('Runtime.enable');
      await client.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
      const page = new CdpBrowserPage(client, input.url, browser, userDataDir, profileKey === null, {
        session_id: wsPath,
        profile: profileKey,
        reused: profileKey !== null,
      });
      const requestMethods = new Map<string, string>();
      client.on('Network.requestWillBeSent', (params) => {
        const requestId = String(params.requestId ?? '');
        const request = params.request as { method?: string } | undefined;
        if (requestId) requestMethods.set(requestId, request?.method ?? 'GET');
      });
      client.on('Network.responseReceived', (params) => {
        const responseInfo = params.response as
          | { status?: number; mimeType?: string; url?: string }
          | undefined;
        const resourceType = String(params.type ?? 'Other');
        const url = responseInfo?.url ?? '';
        if (!url) return;
        page.recordNetwork({
          method: requestMethods.get(String(params.requestId ?? '')) ?? 'GET',
          url,
          status: responseInfo?.status ?? 0,
          resource_type: resourceType,
          encoded_bytes: Number(params.encodedDataLength ?? 0),
        });
      });
      const loadEvent = new Promise<void>((resolve) => {
        const off = client.on('Page.loadEventFired', () => {
          off();
          resolve();
        });
        const timer = setTimeout(() => {
          off();
          resolve();
        }, 15000);
        timer.unref();
      });
      await client.send('Page.navigate', { url: input.url }, 20000);
      await loadEvent;
      // Network responses triggered by page scripts can arrive just after the
      // load event; give them a short deterministic settle window.
      await new Promise((resolve) => setTimeout(resolve, 150));
      return page;
    } catch (error) {
      browser.kill();
      if (profileKey === null) await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      input.signal.removeEventListener('abort', onAbort);
    }
  }
}

interface CrossCheckSpec {
  url: string;
  object_id: string;
  object_id_pointer?: string;
  state_path: string;
  expected_state: string;
  page_success_selector?: string;
}

interface BrowserCheckParams {
  url: string;
  session?: BrowserSessionSpec;
  assertions?: BrowserDomAssertion[];
  screenshot?: { required?: boolean; mask_selectors?: string[] };
  network?: {
    expect?: Array<{ url_contains?: string; method?: string; status?: number }>;
  };
  cross_check?: CrossCheckSpec;
}

async function fetchBackend(
  url: string,
  config: BrowserProviderConfig,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  const origin = new URL(url).origin;
  const allowed = [
    ...config.allowed_origins.map(normalizeOrigin),
    ...(config.backend_origins ?? []).map(normalizeOrigin),
  ];
  if (!allowed.includes(origin)) throw new ProviderPermissionError(`backend origin is not allowlisted: ${origin}`);
  if (new URL(url).protocol === 'http:' && !config.allow_insecure_http) {
    throw new ProviderPermissionError('insecure backend http is not allowed');
  }
  if (!config.allow_private) {
    const host = new URL(url).hostname;
    if (host === 'localhost' || isPrivateAddress(host)) {
      throw new ProviderPermissionError(`private backend address blocked: ${host}`);
    }
  }
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal,
    headers: { accept: 'application/json', 'user-agent': 'assay/0.1.0' },
  });
  const maxBytes = config.max_response_bytes ?? 1048576;
  const reader = response.body?.getReader();
  if (!reader) return { status: response.status, body: '' };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.length > maxBytes) {
      await reader.cancel();
      throw new Error(`backend response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
    bytes += value.length;
  }
  return { status: response.status, body: Buffer.concat(chunks).toString('utf8') };
}

function sanitizeNetwork(entries: BrowserNetworkEntry[]): Array<Record<string, unknown>> {
  return entries.map((entry) => ({
    method: entry.method,
    url: sanitizeUrl(new URL(entry.url)).value,
    status: entry.status,
    resource_type: entry.resource_type,
    encoded_bytes: entry.encoded_bytes,
  }));
}

export class BrowserProvider implements EvidenceProvider {
  readonly name = 'browser' as const;
  readonly version = '0.1.0';

  constructor(private readonly driver: BrowserDriver = new CdpBrowserDriver()) {}

  capabilities(): ProviderCapabilities {
    return {
      observable_state: [
        'DOM text and visibility',
        'element count',
        'screenshot digest (masked)',
        'network response summary',
        'page/backend cross-validation',
        'browser session reuse declaration',
      ],
      operations: ['navigate', 'query DOM', 'read network metadata', 'capture screenshot'],
      required_permissions: ['explicit origin allowlist', 'local browser executable'],
      read_only: true,
      network_access: true,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; one navigation per check; no retry',
      evidence_provenance: ['EXTERNAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'no clicks, key presses, form submissions or script execution from pack data',
        'network bodies and headers are never recorded',
        'screenshots are masked in the browser before capture when mask_selectors are declared',
        'cross-validation treats backend absence as FAILED only for definite 404/record mismatch',
        'a browser crash or navigation timeout degrades to UNKNOWN, never PASS',
      ],
    };
  }

  validate(check: Check, ctx: Pick<ProviderContext, 'pack'>): void {
    const config = ctx.pack.providers.browser;
    if (!config) throw new ProviderConfigError('pack has no browser provider configuration');
    const params = check.params as unknown as BrowserCheckParams;
    if (typeof params.url !== 'string') throw new ProviderConfigError('browser check requires params.url');
    const url = new URL(params.url);
    if (url.username || url.password) throw new ProviderConfigError('browser URL must not contain credentials');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ProviderConfigError('browser URL must use http or https');
    }
    if (!config.allowed_origins.map(normalizeOrigin).includes(url.origin)) {
      throw new ProviderConfigError(`browser origin is not allowlisted: ${url.origin}`);
    }
    if (url.protocol === 'http:' && !config.allow_insecure_http) {
      throw new ProviderConfigError('insecure http requires providers.browser.allow_insecure_http=true');
    }
    if (params.session && params.session.mode !== 'fresh' && params.session.mode !== 'reuse') {
      throw new ProviderConfigError('session.mode must be fresh or reuse');
    }
    if (params.session?.mode === 'reuse' && !params.session.profile) {
      throw new ProviderConfigError('session reuse requires an explicit profile');
    }
    if (params.cross_check) {
      const crossUrl = new URL(params.cross_check.url);
      const allowed = new Set([
        ...config.allowed_origins.map(normalizeOrigin),
        ...(config.backend_origins ?? []).map(normalizeOrigin),
      ]);
      if (!allowed.has(crossUrl.origin)) {
        throw new ProviderConfigError(`cross-check origin is not allowlisted: ${crossUrl.origin}`);
      }
      if (crossUrl.protocol === 'http:' && !config.allow_insecure_http) {
        throw new ProviderConfigError('insecure cross-check http is not allowed');
      }
      if (typeof params.cross_check.object_id !== 'string' || params.cross_check.object_id.length === 0) {
        throw new ProviderConfigError('cross_check.object_id is required');
      }
      if (typeof params.cross_check.state_path !== 'string' || !params.cross_check.state_path.startsWith('/')) {
        throw new ProviderConfigError('cross_check.state_path must be a JSON pointer');
      }
    }
  }

  private evaluateAssertion(assertion: BrowserDomAssertion): string[] {
    const failures: string[] = [];
    if (assertion.visible !== undefined && assertion.visible === false) {
      failures.push(`visibility expectation for ${assertion.selector} cannot be asserted as false`);
    }
    if (assertion.text_equals !== undefined && assertion.text_contains !== undefined) {
      failures.push(`assertion ${assertion.selector} mixes text_equals and text_contains`);
    }
    if (assertion.count !== undefined && (!Number.isInteger(assertion.count) || assertion.count < 0)) {
      failures.push(`assertion ${assertion.selector} has an invalid count`);
    }
    return failures;
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const config = ctx.pack.providers.browser as BrowserProviderConfig;
    const params = check.params as unknown as BrowserCheckParams;
    const started = Date.now();
    const assertions = params.assertions ?? [];
    const session: BrowserSessionSpec = params.session ?? { mode: 'fresh' };
    const assertionResults: Array<Record<string, unknown>> = [];
    const failures: string[] = [];
    let page: BrowserPage | null = null;
    let pageTitle: string | null = null;
    let pageNetwork: Array<Record<string, unknown>> = [];
    let pageSession: { session_id?: string; profile: string | null; reused: boolean; mode: string } = {
      mode: session.mode,
      profile: session.profile ?? null,
      reused: false,
    };
    let screenshot: { required: boolean; sha256: string; bytes: number; masked_selectors: string[]; base64: string | null; truncated: boolean } | null = null;
    let crossResult: Record<string, unknown> | null = null;
    let infrastructure: { code: string; message: string; status: 'UNKNOWN' } | null = null;

    for (const assertion of assertions) {
      const invalid = this.evaluateAssertion(assertion);
      if (invalid.length > 0) {
        return this.output(ctx, check, {
          result: 'UNKNOWN',
          execution_status: 'PROVIDER_ERROR',
          reason: invalid.join('; '),
          payload: { url: sanitizeUrl(new URL(params.url)).value, assertions: assertionResults },
          collection_error: { code: 'INVALID_ASSERTION', message: invalid.join('; ') },
          redacted: true,
        });
      }
    }

    try {
      page = await this.driver.open({ url: params.url, session, signal: ctx.signal });
      pageTitle = await page.title().catch(() => null);
      pageSession = { mode: session.mode, ...page.sessionInfo() };
      for (const assertion of assertions) {
        const observed: Record<string, unknown> = { selector: assertion.selector };
        let pass = true;
        if (assertion.visible !== undefined) {
          const visible = await page.isVisible(assertion.selector);
          observed.visible = visible;
          pass = pass && visible === assertion.visible;
        }
        if (assertion.count !== undefined) {
          const count = await page.count(assertion.selector);
          observed.count = count;
          pass = pass && count === assertion.count;
        }
        if (assertion.text_equals !== undefined || assertion.text_contains !== undefined) {
          try {
            const text = await page.text(assertion.selector);
            observed.text_sha256 = sha256(text);
            observed.text_preview = text.slice(0, 120);
            if (assertion.text_equals !== undefined) pass = pass && text === assertion.text_equals;
            if (assertion.text_contains !== undefined) pass = pass && text.includes(assertion.text_contains);
          } catch (error) {
            observed.error = (error as Error).message;
            pass = false;
          }
        }
        observed.pass = pass;
        assertionResults.push(observed);
        if (!pass) failures.push(`DOM assertion failed: ${assertion.selector}`);
      }

      if (params.screenshot?.required) {
        const masks = params.screenshot.mask_selectors ?? [];
        for (const selector of masks) {
          const count = await page.count(selector);
          if (count === 0) {
            infrastructure = {
              code: 'MASK_SELECTOR_NOT_FOUND',
              message: `screenshot mask selector matched no element: ${selector}`,
              status: 'UNKNOWN',
            };
            break;
          }
        }
        if (infrastructure) {
          // Do not capture or persist a screenshot whose declared masks did
          // not apply; an unmasked screenshot must not enter evidence.
          throw new Error(`${infrastructure.code}: ${infrastructure.message}`);
        }
        const shot = await page.screenshot(masks);
        const maxBytes = config.max_screenshot_bytes ?? 524288;
        const truncated = shot.bytes > maxBytes;
        const base64 = truncated ? null : shot.base64;
        screenshot = {
          required: true,
          sha256: `sha256:${createHash('sha256').update(Buffer.from(shot.base64, 'base64')).digest('hex')}`,
          bytes: shot.bytes,
          masked_selectors: masks,
          base64,
          truncated,
        };
      }

      pageNetwork = sanitizeNetwork(page.network());
      const network = pageNetwork;
      const networkExpected = params.network?.expect ?? [];
      for (const expected of networkExpected) {
        const matched = network.some(
          (entry) =>
            (expected.url_contains === undefined || String(entry.url).includes(expected.url_contains)) &&
            (expected.method === undefined || entry.method === expected.method) &&
            (expected.status === undefined || entry.status === expected.status),
        );
        if (!matched) failures.push(`network expectation not observed: ${canonicalJson(expected)}`);
      }

      if (params.cross_check) {
        const cross = params.cross_check;
        let pageSuccess = true;
        if (cross.page_success_selector) {
          pageSuccess = await page.isVisible(cross.page_success_selector);
          if (!pageSuccess) failures.push(`page success indicator not visible: ${cross.page_success_selector}`);
        }
        try {
          const backend = await fetchBackend(cross.url, config, ctx.signal);
          if (backend.status === 404) {
            crossResult = { page_success: pageSuccess, backend_status: 404, backend_record: false, matched: false };
            if (pageSuccess) failures.push('PAGE_BACKEND_MISMATCH: page reports success but backend has no record');
          } else if (backend.status < 200 || backend.status >= 300) {
            infrastructure = { code: 'BACKEND_UNAVAILABLE', message: `backend returned HTTP ${backend.status}`, status: 'UNKNOWN' };
          } else {
            let document: unknown;
            try {
              document = JSON.parse(backend.body);
            } catch {
              infrastructure = { code: 'BACKEND_INVALID_JSON', message: 'backend response is not JSON', status: 'UNKNOWN' };
              document = undefined;
            }
            if (document !== undefined) {
              const objectId = evaluatePointer(document, cross.object_id_pointer ?? '/object_id');
              const state = evaluatePointer(document, cross.state_path);
              const objectMatches = objectId.found && objectId.value === cross.object_id;
              const stateMatches = state.found && state.value === cross.expected_state;
              crossResult = {
                page_success: pageSuccess,
                backend_status: backend.status,
                backend_record: objectId.found,
                object_id_matches: objectMatches,
                state_found: state.found,
                state_matches: stateMatches,
                expected_state: cross.expected_state,
              };
              if (!objectMatches) failures.push(`OBJECT_ID_MISMATCH: backend object ${canonicalJson(objectId.value)} != ${cross.object_id}`);
              if (!stateMatches) failures.push(`BACKEND_STATE_MISMATCH: expected ${cross.expected_state}`);
              if (pageSuccess && (!objectMatches || !stateMatches)) {
                failures.push('PAGE_BACKEND_MISMATCH: page and backend describe different business state');
              }
            }
          }
        } catch (error) {
          if ((error as Error).name === 'AbortError') throw error;
          infrastructure = { code: 'BACKEND_UNAVAILABLE', message: (error as Error).message, status: 'UNKNOWN' };
        }
      }
    } catch (error) {
      if ((error as Error).name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR') throw error;
      const message = (error as Error).message;
      const code = error instanceof BrowserSessionError || error instanceof BrowserSelectorError
        ? error.code
        : error instanceof ProviderPermissionError
          ? 'PERMISSION_DENIED'
          : 'BROWSER_ERROR';
      infrastructure = { code, message, status: 'UNKNOWN' };
    } finally {
      if (page) await page.close().catch(() => undefined);
    }

    const payload = {
      driver: this.driver.name,
      url: sanitizeUrl(new URL(params.url)).value,
      title: pageTitle,
      session: pageSession,
      assertions: assertionResults,
      screenshot,
      network: pageNetwork,
      cross_check: crossResult,
      duration_ms: Date.now() - started,
      credentials_used: false,
    };
    const stable = {
      driver: payload.driver,
      url: payload.url,
      title: payload.title,
      session: { mode: payload.session.mode, profile: payload.session.profile },
      assertions: assertionResults,
      screenshot_sha256: screenshot?.sha256 ?? null,
      masked_selectors: screenshot?.masked_selectors ?? [],
      network: payload.network,
      cross_check: crossResult,
    };
    const payloadWithDigest = { ...payload, stable_digest: sha256(stable) };

    if (infrastructure) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: infrastructure.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR',
        reason: `${infrastructure.code}: ${infrastructure.message}`,
        payload: payloadWithDigest,
        collection_error: { code: infrastructure.code, message: infrastructure.message },
        redacted: true,
      });
    }
    const passed = failures.length === 0;
    return this.output(ctx, check, {
      result: passed ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: passed ? 'all browser assertions and cross-checks passed' : failures.join('; ').slice(0, 2000),
      payload: payloadWithDigest,
      redacted: true,
    });
  }

  private output(
    ctx: ProviderContext,
    check: Check,
    input: {
      result: CheckOutput['result'];
      execution_status: CheckOutput['execution_status'];
      reason: string;
      payload: Record<string, unknown>;
      collection_error?: { code: string; message: string } | null;
      redacted?: boolean;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: `assay-browser-provider/${this.driver.name}`,
      subject: (() => {
        try {
          return new URL(String(check.params.url)).origin;
        } catch {
          return 'browser';
        }
      })(),
      observed_at: ctx.now(),
      collection_method: 'browser_read_only',
      provenance: 'EXTERNAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: input.redacted ? 'REDACTED' : 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return { result: input.result, execution_status: input.execution_status, reason: input.reason, observations: [observation] };
  }

  async health(): Promise<ProviderHealth> {
    return await this.driver.health();
  }
}