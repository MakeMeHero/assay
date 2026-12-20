import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssaySettingsHandler,
  probeExternalJudge,
  readExternalJudgeSettings,
  registerAssaySettingsHostRoute,
  writeExternalJudgeSettings,
  type CordisContextLike,
  type WorkbenchHttpRequest,
} from '../src/index.js';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function postRequest(body: unknown): WorkbenchHttpRequest {
  return { method: 'POST', json: async () => body };
}

async function readJson(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

function okChatResponse(): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('settings handler loads defaults and persists disabled settings without probing', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-');
  let probeCalls = 0;
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:00:00.000Z',
    fetchImpl: async () => {
      probeCalls += 1;
      return okChatResponse();
    },
  });

  const initial = await readJson(await handler(postRequest({ action: 'load' })));
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.value, {
    useExternalJudge: false,
    baseUrl: '',
    model: '',
    apiKeyConfigured: false,
  });

  const saved = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: false, baseUrl: '', apiKey: '', model: '' },
    }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.ok, true);
  assert.equal(savedJson.value.useExternalJudge, false);
  assert.equal(probeCalls, 0);

  const stored = JSON.parse(readFileSync(path.join(dir, 'judge-settings.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(stored.use_external_judge, false);
  assert.equal(stored.updated_at, '2026-12-20T15:00:00.000Z');
});

test('settings handler probes connectivity before saving enabled settings and never echoes the api key', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-ok-');
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:01:00.000Z',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return okChatResponse();
    },
  });

  const saved = await handler(
    postRequest({
      action: 'save',
      settings: {
        useExternalJudge: true,
        baseUrl: 'https://judge.example/v1/',
        apiKey: 'sk-secret-value',
        model: 'judge-model',
      },
    }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.ok, true);
  assert.deepEqual(savedJson.value, {
    useExternalJudge: true,
    baseUrl: 'https://judge.example/v1',
    model: 'judge-model',
    apiKeyConfigured: true,
  });
  assert.equal(savedJson.connectivity.ok, true);
  assert.match(savedJson.connectivity.detail, /judge-model/);
  assert.match(savedJson.connectivity.detail, /judge\.example/);
  assert.equal(JSON.stringify(savedJson).includes('sk-secret-value'), false);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://judge.example/v1/chat/completions');
  assert.equal(calls[0]?.init.method, 'POST');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer sk-secret-value');
  const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
  assert.equal(body.model, 'judge-model');

  const loaded = await readJson(await handler(postRequest({ action: 'load' })));
  assert.equal(loaded.value.useExternalJudge, true);
  assert.equal(loaded.value.apiKeyConfigured, true);
  assert.equal(JSON.stringify(loaded).includes('sk-secret-value'), false);

  const resaved = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://judge.example/v1', apiKey: '', model: 'judge-model' },
    }),
  );
  assert.equal(resaved.status, 200);
  assert.equal(calls.length, 2);
  const secondHeaders = calls[1]?.init.headers as Record<string, string>;
  assert.equal(secondHeaders.authorization, 'Bearer sk-secret-value');
  const stored = readExternalJudgeSettings(dir);
  assert.equal(stored.apiKey, 'sk-secret-value');
});

test('settings handler rejects failed connectivity and validation without overwriting saved settings', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-fail-');
  let responseFactory: () => Response = () => okChatResponse();
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    fetchImpl: async () => responseFactory(),
  });

  const missingUrl = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: '', apiKey: 'sk-1', model: 'm' },
    }),
  );
  assert.equal(missingUrl.status, 400);
  assert.equal((await readJson(missingUrl)).error.code, 'invalid-url');

  const credentialUrl = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://user:pass@judge.example/v1', apiKey: 'sk-1', model: 'm' },
    }),
  );
  assert.equal(credentialUrl.status, 400);
  assert.equal((await readJson(credentialUrl)).error.code, 'invalid-url');

  const missingModel = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://judge.example/v1', apiKey: 'sk-1', model: '' },
    }),
  );
  assert.equal(missingModel.status, 400);
  assert.equal((await readJson(missingModel)).error.code, 'missing-model');

  const missingKey = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://judge.example/v1', apiKey: '', model: 'm' },
    }),
  );
  assert.equal(missingKey.status, 400);
  assert.equal((await readJson(missingKey)).error.code, 'missing-api-key');

  responseFactory = () => new Response('{"error":"invalid key"}', { status: 401 });
  const failedProbe = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://judge.example/v1', apiKey: 'sk-bad', model: 'm' },
    }),
  );
  assert.equal(failedProbe.status, 400);
  const failedJson = await readJson(failedProbe);
  assert.equal(failedJson.error.code, 'connectivity-failed');
  assert.match(failedJson.error.message, /HTTP 401/);
  assert.equal(existsSync(path.join(dir, 'judge-settings.json')), false);

  responseFactory = () => new Response('{"unexpected":true}', { status: 200 });
  const invalidShape = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://judge.example/v1', apiKey: 'sk-ok', model: 'm' },
    }),
  );
  assert.equal(invalidShape.status, 400);
  const invalidShapeJson = await readJson(invalidShape);
  assert.equal(invalidShapeJson.error.code, 'connectivity-failed');
  assert.match(invalidShapeJson.error.message, /choices/);

  writeExternalJudgeSettings(
    dir,
    { useExternalJudge: true, baseUrl: 'https://saved.example/v1', model: 'saved-model', apiKey: 'sk-saved' },
    '2026-12-20T00:00:00.000Z',
  );
  responseFactory = () => new Response('down', { status: 503 });
  const refusedOverwrite = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, baseUrl: 'https://new.example/v1', apiKey: 'sk-new', model: 'new-model' },
    }),
  );
  assert.equal(refusedOverwrite.status, 400);
  const unchanged = readExternalJudgeSettings(dir);
  assert.equal(unchanged.baseUrl, 'https://saved.example/v1');
  assert.equal(unchanged.model, 'saved-model');
  assert.equal(unchanged.apiKey, 'sk-saved');
});

test('disabling external judge keeps previously saved connection fields intact', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-disable-');
  writeExternalJudgeSettings(
    dir,
    { useExternalJudge: true, baseUrl: 'https://saved.example/v1', model: 'saved-model', apiKey: 'sk-saved' },
    '2026-12-20T00:00:00.000Z',
  );
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:05:00.000Z',
    fetchImpl: async () => {
      throw new Error('probe must not run when disabling');
    },
  });

  const saved = await handler(
    postRequest({
      action: 'save',
      settings: {
        useExternalJudge: false,
        baseUrl: 'https://unsaved.invalid/v1',
        apiKey: 'sk-unsaved',
        model: 'unsaved-model',
      },
    }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.deepEqual(savedJson.value, {
    useExternalJudge: false,
    baseUrl: 'https://saved.example/v1',
    model: 'saved-model',
    apiKeyConfigured: true,
  });
  const stored = readExternalJudgeSettings(dir);
  assert.deepEqual(stored, {
    useExternalJudge: false,
    baseUrl: 'https://saved.example/v1',
    model: 'saved-model',
    apiKey: 'sk-saved',
  });
});

test('settings handler guards request shape and malformed stored files', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-shape-');
  writeFileSync(path.join(dir, 'judge-settings.json'), '{ broken', 'utf8');
  assert.deepEqual(readExternalJudgeSettings(dir), {
    useExternalJudge: false,
    baseUrl: '',
    model: '',
    apiKey: '',
  });

  const handler = createAssaySettingsHandler({ workbenchDir: dir });
  const wrongMethod = await handler({ method: 'GET', json: async () => ({ action: 'load' }) });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await readJson(wrongMethod)).error.code, 'method-not-allowed');

  const badJson = await handler({
    method: 'POST',
    json: async () => {
      throw new Error('bad body');
    },
  });
  assert.equal(badJson.status, 400);
  assert.equal((await readJson(badJson)).error.code, 'invalid-request');

  const unknownAction = await handler(postRequest({ action: 'delete' }));
  assert.equal(unknownAction.status, 400);
  assert.equal((await readJson(unknownAction)).error.code, 'invalid-request');

  const badFlag = await handler(postRequest({ action: 'save', settings: { useExternalJudge: 'yes' } }));
  assert.equal(badFlag.status, 400);
  assert.equal((await readJson(badFlag)).error.code, 'invalid-request');
});

test('probeExternalJudge reports network failures, timeouts, and invalid responses', async () => {
  const network = await probeExternalJudge(
    { baseUrl: 'https://judge.example/v1', model: 'm', apiKey: 'k' },
    {
      fetchImpl: async () => {
        throw new Error('getaddrinfo ENOTFOUND judge.example');
      },
    },
  );
  assert.equal(network.ok, false);
  assert.match(network.message, /网络请求失败/);
  assert.match(network.message, /ENOTFOUND/);

  const invalid = await probeExternalJudge(
    { baseUrl: 'https://judge.example/v1', model: 'm', apiKey: 'k' },
    { fetchImpl: async () => new Response('not json', { status: 200 }) },
  );
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /有效 JSON/);

  const timeout = await probeExternalJudge(
    { baseUrl: 'https://judge.example/v1', model: 'm', apiKey: 'k' },
    {
      timeoutMs: 5,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    },
  );
  assert.equal(timeout.ok, false);
  assert.match(timeout.message, /请求超时/);
});

test('registerAssaySettingsHostRoute registers a POST route through the connection fetch service', () => {
  const registrations: Array<Record<string, unknown>> = [];
  const ctx: CordisContextLike = {
    on() {},
    inject(_deps, callback) {
      callback({
        on() {},
        get(name) {
          return name === 'connection'
            ? {
                fetch: {
                  register(options: Record<string, unknown>) {
                    registrations.push(options);
                    return () => {};
                  },
                },
              }
            : undefined;
        },
        effect(callbackEffect: () => unknown) {
          return callbackEffect();
        },
      });
      return undefined;
    },
    effect(callback: () => unknown) {
      return callback();
    },
  };
  const handler = async () => new Response('{}');
  assert.equal(registerAssaySettingsHostRoute(ctx, handler), true);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0]?.path, '/api/assay-settings');
  assert.deepEqual(registrations[0]?.methods, ['POST']);
  assert.equal(registrations[0]?.requestBody, 'buffered');
  assert.equal(registrations[0]?.fetch, handler);
});
