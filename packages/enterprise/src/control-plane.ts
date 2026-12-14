import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EnterpriseStore } from './store.js';
import { EnterpriseError, type Actor } from './types.js';

export interface ControlPlaneServerOptions {
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  logger?: (line: string) => void;
}

export interface ControlPlaneServer {
  server: Server;
  url: string;
  port: number;
  logs: string[];
  close: () => Promise<void>;
}

const MAX_TOKEN_LENGTH = 512;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}

function bearerToken(request: IncomingMessage): string {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'bearer token required');
  }
  const token = header.slice('Bearer '.length).trim();
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'invalid token');
  }
  return token;
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
    chunks.push(buffer);
  }
  if (bytes === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'request body is not valid JSON');
  }
}

function stringField(body: Record<string, unknown>, field: string, required = true): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    if (required) throw new HttpError(400, 'INVALID_INPUT', `${field} is required`);
    return '';
  }
  return value;
}

const ARTIFACT_KINDS = new Set(['data', 'evidence', 'pack', 'key', 'report']);

function artifactKind(value: unknown): 'data' | 'evidence' | 'pack' | 'key' | 'report' {
  if (typeof value !== 'string' || !ARTIFACT_KINDS.has(value)) {
    throw new HttpError(400, 'INVALID_INPUT', 'kind must be data, evidence, pack, key or report');
  }
  return value as 'data' | 'evidence' | 'pack' | 'key' | 'report';
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_INPUT', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * Minimal enterprise control-plane HTTP API.
 *
 * The server is intended to listen on loopback or behind an authenticated TLS
 * terminator. It never logs Authorization headers, request bodies or secret
 * material.
 */
export async function createControlPlaneServer(
  store: EnterpriseStore,
  options: ControlPlaneServerOptions = {},
): Promise<ControlPlaneServer> {
  const logs: string[] = [];
  const logger = options.logger ?? ((line: string) => logs.push(line));
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const host = options.host ?? '127.0.0.1';

  const authenticate = async (request: IncomingMessage): Promise<Actor> => {
    try {
      return await store.authenticate(bearerToken(request));
    } catch (error) {
      if (error instanceof EnterpriseError) throw new HttpError(error.status, error.code, error.message);
      throw error;
    }
  };

  const server = createServer(async (request, response) => {
    const started = Date.now();
    let status = 500;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    try {
      const pathName = url.pathname;
      const method = request.method ?? 'GET';
      if (method === 'GET' && pathName === '/v1/health') {
        status = 200;
        sendJson(response, status, { ok: true, service: 'assay-enterprise-control-plane' });
        return;
      }

      const actor = await authenticate(request);
      if (method === 'POST' && pathName === '/v1/runners') {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const result = await store.registerRunner(actor, stringField(body, 'name'));
        status = 201;
        sendJson(response, status, result);
        return;
      }
      const runnerAction = /^\/v1\/runners\/([^/]+)\/(heartbeat|revoke)$/.exec(pathName);
      if (method === 'POST' && runnerAction) {
        const runnerId = decodeURIComponent(runnerAction[1] as string);
        if (runnerAction[2] === 'heartbeat') {
          if (actor.runner_id !== runnerId) throw new HttpError(403, 'FORBIDDEN', 'runner id does not match token');
          const runner = await store.heartbeat(actor);
          status = 200;
          sendJson(response, status, { runner });
          return;
        }
        const runner = await store.revokeRunner(actor, runnerId);
        status = 200;
        sendJson(response, status, { runner });
        return;
      }
      if (method === 'POST' && pathName === '/v1/jobs') {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const job = await store.createJob(actor, stringField(body, 'kind'), body.payload ?? null);
        status = 201;
        sendJson(response, status, { job });
        return;
      }
      if (method === 'POST' && pathName === '/v1/jobs/claim') {
        const job = await store.claimJob(actor);
        status = job ? 200 : 204;
        if (!job) {
          response.writeHead(204, { 'cache-control': 'no-store' });
          response.end();
          return;
        }
        sendJson(response, status, { job });
        return;
      }
      const jobResult = /^\/v1\/jobs\/([^/]+)\/result$/.exec(pathName);
      if (method === 'POST' && jobResult) {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const statusValue = body.status === 'failed' ? 'failed' : 'completed';
        const job = await store.completeJob(actor, decodeURIComponent(jobResult[1] as string), body.result ?? null, statusValue);
        status = 200;
        sendJson(response, status, { job });
        return;
      }
      const jobRead = /^\/v1\/jobs\/([^/]+)$/.exec(pathName);
      if (method === 'GET' && jobRead) {
        const job = await store.getJob(actor, decodeURIComponent(jobRead[1] as string));
        status = 200;
        sendJson(response, status, { job });
        return;
      }
      if (method === 'GET' && pathName === '/v1/jobs') {
        status = 200;
        sendJson(response, status, { jobs: await store.listJobs(actor) });
        return;
      }
      if (method === 'POST' && pathName === '/v1/secrets/lease') {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const ttl = typeof body.ttl_seconds === 'number' ? body.ttl_seconds : 60;
        const result = await store.issueSecret(actor, stringField(body, 'scope'), ttl);
        status = 201;
        sendJson(response, status, result);
        return;
      }
      const secretAction = /^\/v1\/secrets\/([^/]+)\/(redeem|revoke)$/.exec(pathName);
      if (method === 'POST' && secretAction) {
        const leaseId = decodeURIComponent(secretAction[1] as string);
        if (secretAction[2] === 'redeem') {
          const result = await store.redeemSecret(actor, leaseId);
          status = 200;
          sendJson(response, status, result);
          return;
        }
        const lease = await store.revokeSecret(actor, leaseId);
        status = 200;
        sendJson(response, status, { lease });
        return;
      }
      if (method === 'GET' && pathName === '/v1/leases') {
        status = 200;
        sendJson(response, status, { leases: await store.listLeaseMetadata(actor) });
        return;
      }
      if (method === 'GET' && pathName === '/v1/audit/export') {
        const exported = await store.exportAudit(actor);
        status = 200;
        response.writeHead(status, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-assay-audit-head': exported.head_digest ?? '',
        });
        response.end(exported.ndjson);
        return;
      }
      if (method === 'POST' && pathName === '/v1/artifacts') {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const kind = artifactKind(body.kind);
        const artifact = await store.putArtifact(actor, kind, stringField(body, 'ref'), body.content ?? null, {
          expires_at: typeof body.expires_at === 'string' ? body.expires_at : null,
        });
        status = 201;
        sendJson(response, status, { artifact });
        return;
      }
      const artifactRead = /^\/v1\/artifacts\/([^/]+)$/.exec(pathName);
      if (method === 'GET' && artifactRead) {
        const artifact = await store.getArtifact(actor, decodeURIComponent(artifactRead[1] as string));
        status = 200;
        sendJson(response, status, { artifact });
        return;
      }
      if (method === 'GET' && pathName === '/v1/artifacts') {
        const kindParam = url.searchParams.get('kind');
        const kind = kindParam === null ? undefined : artifactKind(kindParam);
        status = 200;
        sendJson(response, status, { artifacts: await store.listArtifacts(actor, kind) });
        return;
      }
      if (method === 'POST' && pathName === '/v1/retention') {
        const body = bodyObject(await readJson(request, maxBodyBytes));
        const policy = await store.setRetention(
          actor,
          artifactKind(body.kind),
          typeof body.retention_days === 'number' ? body.retention_days : 0,
        );
        status = 200;
        sendJson(response, status, { policy });
        return;
      }
      if (method === 'POST' && pathName === '/v1/retention/apply') {
        const results = await store.applyRetention(actor);
        status = 200;
        sendJson(response, status, { results });
        return;
      }
      throw new HttpError(404, 'NOT_FOUND', `no route for ${method} ${pathName}`);
    } catch (error) {
      if (error instanceof HttpError) {
        status = error.status;
        sendJson(response, status, { error: { code: error.code, message: error.message } });
      } else if (error instanceof EnterpriseError) {
        status = error.status;
        sendJson(response, status, { error: { code: error.code, message: error.message } });
      } else {
        status = 500;
        sendJson(response, status, { error: { code: 'INTERNAL', message: 'internal control-plane error' } });
      }
    } finally {
      logger(`${request.method ?? 'GET'} ${url.pathname} ${status} ${Date.now() - started}ms`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    port: address.port,
    url: `http://${host}:${address.port}`,
    logs,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}