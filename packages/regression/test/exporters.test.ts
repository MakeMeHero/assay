import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '@assay/storage';
import {
  buildExportPayload,
  postExportPayload,
  receiverDisplay,
} from '../src/exporters.js';
import { makePack, makeWorkspace, PASSING, runFixture, tempProject, writePack } from './helpers.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address unavailable');
  return address.port;
}

test('LangSmith-compatible export carries verdict and coverage to a receiver', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-export'));
  const ci = await runFixture(project, packPath, workspace);
  const store = new Store(project.config.database);
  let payload;
  try {
    payload = buildExportPayload(store, ci.run_id, 'langsmith', { sessionName: 'assay-test' });
  } finally {
    store.close();
  }
  const body = payload.body as {
    post: Array<{
      id: string;
      outputs: { verdict: string; coverage: { passed: number; total_checks: number } };
      tags: string[];
      session_name: string;
    }>;
    patch: unknown[];
  };
  assert.equal(body.post.length, 1);
  assert.match(body.post[0]!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(body.post[0]!.outputs.verdict, 'PASS');
  assert.equal(body.post[0]!.outputs.coverage.passed, 1);
  assert.equal(body.post[0]!.session_name, 'assay-test');
  assert.ok(body.post[0]!.tags.includes('assay:verdict:PASS'));
  assert.deepEqual(body.patch, []);

  let received: unknown = null;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ accepted: true }));
    });
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = await listen(server);
  const receipt = await postExportPayload(payload, { endpoint: `http://127.0.0.1:${port}/runs`, apiKey: 'test-key' });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.http_status, 200);
  assert.ok(received);
  const display = receiverDisplay(payload);
  assert.equal(display.verdict, 'PASS');
  assert.equal(display.coverage, '1/1 passed, 0 failed, 0 unknown');
});

test('export receiver failures are surfaced, not swallowed', async (t) => {
  const project = await tempProject();
  t.after(async () => rm(project.root, { recursive: true, force: true }));
  const workspace = await makeWorkspace(project.root, 'workspace', PASSING);
  const packPath = await writePack(path.join(project.root, 'packs'), makePack('p4-export-fail'));
  const ci = await runFixture(project, packPath, workspace);
  const store = new Store(project.config.database);
  let payload;
  try {
    payload = buildExportPayload(store, ci.run_id, 'langsmith');
  } finally {
    store.close();
  }
  const server = createServer((_request, response) => {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'unavailable' }));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = await listen(server);
  const receipt = await postExportPayload(payload, { endpoint: `http://127.0.0.1:${port}/runs` });
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.http_status, 503);
});