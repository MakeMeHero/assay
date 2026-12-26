import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildJudgeModelCatalog,
  createAssaySettingsHandler,
  probeExternalJudge,
  readExternalJudgeSettings,
  registerAssaySettingsHostRoute,
  runDshJudgeForRequest,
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

function fakeCatalogController() {
  return {
    async catalog() {
      return {
        groups: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            models: [
              {
                id: 'deepseek-chat',
                name: 'DeepSeek Chat',
                description: 'general chat',
                reasoning: {
                  efforts: [
                    { id: 'low', name: 'Low' },
                    { id: 'high', name: 'High' },
                  ],
                  defaultEffort: 'low',
                },
              },
              { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
            ],
          },
          {
            id: 'openai',
            name: 'OpenAI',
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          },
        ],
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        failures: [{ id: 'broken', name: 'Broken Provider', message: 'timeout' }],
      };
    },
  };
}

interface FakeLlmCall {
  provider?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  system?: unknown;
  maxTokens?: unknown;
}

function fakeLlm(options: {
  reply?: string;
  onStream?: (input: Record<string, unknown>) => void;
} = {}) {
  const calls: FakeLlmCall[] = [];
  const llm = {
    stream(input: Record<string, unknown>) {
      calls.push(input as FakeLlmCall);
      options.onStream?.(input);
      const reply = options.reply ?? 'OK';
      return (async function* () {
        yield { type: 'text-delta', text: reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  return { llm, calls };
}

test('settings handler loads defaults and persists disabled settings without probing', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-');
  let streamCalls = 0;
  const { llm } = fakeLlm({ onStream: () => { streamCalls += 1; } });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:00:00.000Z',
    getLlm: () => llm,
  });

  const initial = await readJson(await handler(postRequest({ action: 'load' })));
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.value, {
    useExternalJudge: false,
    selection: null,
    defaultSelection: null,
    effectiveSelection: null,
    groups: [],
    failures: [],
    catalogError: 'DSH 模型目录服务暂不可用',
  });

  const saved = await handler(
    postRequest({ action: 'save', settings: { useExternalJudge: false, selection: null } }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.ok, true);
  assert.equal(savedJson.value.useExternalJudge, false);
  assert.equal(streamCalls, 0);

  const stored = JSON.parse(readFileSync(path.join(dir, 'judge-settings.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(stored.use_external_judge, false);
  assert.equal(stored.model_selection, null);
  assert.equal(stored.updated_at, '2026-12-20T15:00:00.000Z');
  assert.equal('base_url' in stored, false);
  assert.equal('api_key' in stored, false);
});

test('settings handler exposes the DSH model catalog with groups, defaults and provider failures', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-catalog-');
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    getModelController: () => fakeCatalogController(),
  });
  const loaded = await readJson(await handler(postRequest({ action: 'load' })));
  assert.equal(loaded.ok, true);
  assert.equal(loaded.value.catalogError, '');
  assert.deepEqual(loaded.value.defaultSelection, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(loaded.value.effectiveSelection, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(loaded.value.failures, [{ id: 'broken', name: 'Broken Provider', message: 'timeout' }]);
  assert.equal(loaded.value.groups.length, 2);
  assert.deepEqual(loaded.value.groups[0].models[0].reasoning, {
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    defaultEffort: 'low',
  });
  assert.equal(loaded.value.groups[0].models[1].reasoning, null);
});

test('settings handler builds the catalog from ctx.llm provider and model listings', async () => {
  const catalog = await buildJudgeModelCatalog({
    getLlm: () => ({
      async listProviders() {
        return [
          { id: 'deepseek', name: 'DeepSeek' },
          { id: 'broken', name: 'Broken' },
        ];
      },
      async listModels(providerId: string) {
        if (providerId === 'broken') throw new Error('provider offline');
        return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
      },
      async resolveModelInfo() {
        return { reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } };
      },
    }),
    getModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  });
  assert.equal(catalog.catalogError, '');
  assert.equal(catalog.groups.length, 1);
  assert.equal(catalog.groups[0]?.id, 'deepseek');
  assert.deepEqual(catalog.groups[0]?.models[0]?.reasoning, {
    efforts: [{ id: 'high', name: 'High' }],
    defaultEffort: 'high',
  });
  assert.deepEqual(catalog.defaultSelection, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(catalog.failures, [{ id: 'broken', name: 'Broken', message: 'provider offline' }]);
});

test('settings handler probes the selected DSH model before saving and stores only model_selection', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-ok-');
  const { llm, calls } = fakeLlm({ reply: 'OK' });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:01:00.000Z',
    getModelController: () => fakeCatalogController(),
    getLlm: () => llm,
  });

  const saved = await handler(
    postRequest({
      action: 'save',
      settings: {
        useExternalJudge: true,
        selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      },
    }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.ok, true);
  assert.equal(savedJson.value.useExternalJudge, true);
  assert.deepEqual(savedJson.value.selection, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  });
  assert.deepEqual(savedJson.value.effectiveSelection, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  });
  assert.equal(savedJson.connectivity.ok, true);
  assert.match(savedJson.connectivity.detail, /deepseek\/deepseek-chat/);
  assert.match(savedJson.connectivity.detail, /reply=OK/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.provider, 'deepseek');
  assert.equal(calls[0]?.model, 'deepseek-chat');
  assert.equal(calls[0]?.reasoningEffort, 'high');
  assert.equal(calls[0]?.maxTokens, 2048);
  assert.equal(JSON.stringify(savedJson).includes('api_key'), false);

  const stored = JSON.parse(readFileSync(path.join(dir, 'judge-settings.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(stored.model_selection, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  });
  assert.equal('base_url' in stored, false);
  assert.equal('api_key' in stored, false);

  const loaded = await readJson(await handler(postRequest({ action: 'load' })));
  assert.equal(loaded.value.useExternalJudge, true);
  assert.deepEqual(loaded.value.selection, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  });
});

test('settings handler follows the DSH default model when no explicit selection is saved', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-default-');
  const { llm, calls } = fakeLlm({ reply: 'OK' });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    getModelController: () => fakeCatalogController(),
    getLlm: () => llm,
  });
  const saved = await handler(
    postRequest({ action: 'save', settings: { useExternalJudge: true, selection: null } }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.value.selection, null);
  assert.deepEqual(savedJson.value.effectiveSelection, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.provider, 'deepseek');
  assert.equal(calls[0]?.model, 'deepseek-chat');
  assert.equal(calls[0]?.reasoningEffort, undefined);
});

test('settings handler rejects invalid selections, unknown models, unsupported efforts and unavailable catalogs', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-invalid-');
  const { llm, calls } = fakeLlm({ reply: 'OK' });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    getModelController: () => fakeCatalogController(),
    getLlm: () => llm,
  });

  const badShape = await handler(
    postRequest({ action: 'save', settings: { useExternalJudge: true, selection: { provider: '', model: 'm' } } }),
  );
  assert.equal(badShape.status, 400);
  assert.equal((await readJson(badShape)).error.code, 'invalid-request');

  const notFound = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, selection: { provider: 'deepseek', model: 'missing-model' } },
    }),
  );
  assert.equal(notFound.status, 400);
  assert.equal((await readJson(notFound)).error.code, 'model-not-found');

  const badEffort = await handler(
    postRequest({
      action: 'save',
      settings: {
        useExternalJudge: true,
        selection: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    }),
  );
  assert.equal(badEffort.status, 400);
  const badEffortJson = await readJson(badEffort);
  assert.equal(badEffortJson.error.code, 'invalid-request');
  assert.match(badEffortJson.error.message, /推理强度/);
  assert.equal(calls.length, 0);

  const noCatalog = createAssaySettingsHandler({ workbenchDir: dir });
  const unavailable = await noCatalog(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, selection: { provider: 'deepseek', model: 'deepseek-chat' } },
    }),
  );
  assert.equal(unavailable.status, 503);
  assert.equal((await readJson(unavailable)).error.code, 'catalog-unavailable');

  const missingDefault = createAssaySettingsHandler({
    workbenchDir: dir,
    getModelController: () => ({ catalog: async () => ({ groups: [], default: null, failures: [] }) }),
  });
  const noDefault = await missingDefault(
    postRequest({ action: 'save', settings: { useExternalJudge: true, selection: null } }),
  );
  assert.equal(noDefault.status, 400);
  assert.equal((await readJson(noDefault)).error.code, 'missing-model');
});

test('settings handler rejects failed connectivity without overwriting saved settings', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-fail-');
  let reply = 'OK';
  const { llm } = fakeLlm({ get reply() { return reply; } });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    getModelController: () => fakeCatalogController(),
    getLlm: () => llm,
  });

  reply = '';
  const emptyReply = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, selection: { provider: 'deepseek', model: 'deepseek-chat' } },
    }),
  );
  assert.equal(emptyReply.status, 400);
  const emptyJson = await readJson(emptyReply);
  assert.equal(emptyJson.error.code, 'connectivity-failed');
  assert.match(emptyJson.error.message, /未返回有效内容/);
  assert.equal(existsSync(path.join(dir, 'judge-settings.json')), false);

  writeExternalJudgeSettings(
    dir,
    { useExternalJudge: true, selection: { provider: 'deepseek', model: 'deepseek-chat' } },
    '2026-12-20T00:00:00.000Z',
  );
  reply = '';
  const refusedOverwrite = await handler(
    postRequest({
      action: 'save',
      settings: { useExternalJudge: true, selection: { provider: 'openai', model: 'gpt-5' } },
    }),
  );
  assert.equal(refusedOverwrite.status, 400);
  assert.deepEqual(readExternalJudgeSettings(dir), {
    useExternalJudge: true,
    selection: { provider: 'deepseek', model: 'deepseek-chat' },
  });
});

test('disabling the judge keeps the previously saved selection intact', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-disable-');
  writeExternalJudgeSettings(
    dir,
    { useExternalJudge: true, selection: { provider: 'deepseek', model: 'deepseek-chat' } },
    '2026-12-20T00:00:00.000Z',
  );
  const { llm, calls } = fakeLlm({ reply: 'OK' });
  const handler = createAssaySettingsHandler({
    workbenchDir: dir,
    now: () => '2026-12-20T15:05:00.000Z',
    getModelController: () => fakeCatalogController(),
    getLlm: () => llm,
  });

  const saved = await handler(
    postRequest({ action: 'save', settings: { useExternalJudge: false, selection: null } }),
  );
  assert.equal(saved.status, 200);
  const savedJson = await readJson(saved);
  assert.equal(savedJson.value.useExternalJudge, false);
  assert.deepEqual(savedJson.value.selection, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(calls.length, 0);
  assert.deepEqual(readExternalJudgeSettings(dir), {
    useExternalJudge: false,
    selection: { provider: 'deepseek', model: 'deepseek-chat' },
  });
});

test('settings handler guards request shape and ignores legacy or malformed stored files', async (t: TestContext) => {
  const dir = makeTempDir(t, 'assay-dsh-settings-shape-');
  writeFileSync(path.join(dir, 'judge-settings.json'), '{ broken', 'utf8');
  assert.deepEqual(readExternalJudgeSettings(dir), {
    useExternalJudge: false,
    selection: null,
  });

  writeFileSync(
    path.join(dir, 'judge-settings.json'),
    JSON.stringify({
      use_external_judge: true,
      base_url: 'https://legacy.example/v1',
      model: 'legacy-model',
      api_key: 'sk-legacy',
    }),
    'utf8',
  );
  assert.deepEqual(readExternalJudgeSettings(dir), {
    useExternalJudge: true,
    selection: null,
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

test('probeExternalJudge reports missing model service, empty replies, failures and timeouts', async () => {
  const noSelection = await probeExternalJudge(null, {});
  assert.equal(noSelection.ok, false);
  assert.match(noSelection.message, /未指定有效的 DSH 模型/);

  const noService = await probeExternalJudge({ provider: 'deepseek', model: 'deepseek-chat' }, {});
  assert.equal(noService.ok, false);
  assert.match(noService.message, /DSH 模型服务/);

  const empty = await probeExternalJudge(
    { provider: 'deepseek', model: 'deepseek-chat' },
    { llm: fakeLlm({ reply: '  ' }).llm },
  );
  assert.equal(empty.ok, false);
  assert.match(empty.message, /未返回有效内容/);

  const network = await probeExternalJudge(
    { provider: 'deepseek', model: 'deepseek-chat' },
    {
      llm: {
        stream() {
          throw new Error('getaddrinfo ENOTFOUND api.example');
        },
      },
    },
  );
  assert.equal(network.ok, false);
  assert.match(network.message, /ENOTFOUND/);

  const timeout = await probeExternalJudge(
    { provider: 'deepseek', model: 'deepseek-chat' },
    {
      timeoutMs: 5,
      llm: {
        stream(input: { signal?: AbortSignal }) {
          return (async function* () {
            await new Promise<void>((_resolve, reject) => {
              input.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
          })();
        },
      },
    },
  );
  assert.equal(timeout.ok, false);
  assert.match(timeout.message, /请求超时/);

  const success = await probeExternalJudge(
    { provider: 'deepseek', model: 'deepseek-chat' },
    { llm: fakeLlm({ reply: 'OK' }).llm },
  );
  assert.equal(success.ok, true);
  assert.equal(success.status, 200);
  assert.equal(success.host, 'deepseek');
  assert.match(success.message, /deepseek\/deepseek-chat/);
});

test('probeExternalJudge retries without reasoning effort when the model rejects it', async () => {
  const calls: FakeLlmCall[] = [];
  const llm = {
    stream(input: Record<string, unknown>) {
      calls.push(input as FakeLlmCall);
      if (input.reasoningEffort !== undefined) {
        throw Object.assign(new Error('model does not support reasoning effort'), {
          code: 'UNSUPPORTED_REASONING_EFFORT',
        });
      }
      return (async function* () {
        yield { type: 'text-delta', text: 'OK' };
      })();
    },
  };
  const result = await probeExternalJudge(
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    { llm },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.reasoningEffort, 'high');
  assert.equal(calls[1]?.reasoningEffort, undefined);
});

test('runDshJudgeForRequest parses fenced JSON, retries malformed output once and rejects invalid packets', async () => {
  const request = {
    system_prompt: 'sys',
    user_prompt: 'user',
    evidence_digest: 'sha256:test',
    allowed_refs: ['E1'],
  };
  const fenced = fakeLlm({
    reply: '```json\n{"result":"FAIL","reason":"引用不匹配","evidence_refs":["E1"]}\n```',
  });
  const judgment = await runDshJudgeForRequest(
    fenced.llm,
    { provider: 'deepseek', model: 'deepseek-chat' },
    request,
  );
  assert.deepEqual(judgment, {
    result: 'FAIL',
    reason: '引用不匹配',
    evidence_refs: ['E1'],
    evidence_digest: 'sha256:test',
    model: 'deepseek/deepseek-chat',
  });
  assert.equal(fenced.calls[0]?.maxTokens, 8192);

  const retryCalls: FakeLlmCall[] = [];
  let attempt = 0;
  const retryLlm = {
    stream(input: Record<string, unknown>) {
      attempt += 1;
      retryCalls.push(input as FakeLlmCall);
      const reply = attempt === 1
        ? 'not json'
        : JSON.stringify({ result: 'UNKNOWN', reason: '证据不足', evidence_refs: [] });
      return (async function* () {
        yield { type: 'text-delta', text: reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const retried = await runDshJudgeForRequest(
    retryLlm,
    { provider: 'deepseek', model: 'deepseek-chat' },
    request,
  );
  assert.equal(retried.result, 'UNKNOWN');
  assert.equal(attempt, 2);
  assert.match(String(JSON.stringify(retryCalls[1]?.messages)), /上次输出未通过格式校验/);

  const invalid = fakeLlm({ reply: '{"result":"MAYBE","reason":"x"}' });
  await assert.rejects(
    () => runDshJudgeForRequest(invalid.llm, { provider: 'deepseek', model: 'deepseek-chat' }, request),
    /两次输出均未通过格式校验/,
  );
  assert.equal(invalid.calls.length, 2);

  await assert.rejects(
    () => runDshJudgeForRequest(fakeLlm().llm, { provider: 'deepseek', model: 'deepseek-chat' }, {}),
    /缺少有效的 judge_request/,
  );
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
