#!/usr/bin/env node
/**
 * P6 real Enterprise API verification against Keycloak 26.
 *
 * Keycloak is a real open-source enterprise identity/permission system. This
 * script creates a disposable realm whose users carry an approval state and
 * timestamps as real user attributes; the authoritative source is Keycloak's
 * effective group membership. The provider talks to a loopback logging proxy
 * that forwards GET only, so an independent request audit proves the provider
 * issued no writes.
 *
 * Prerequisites:
 *   docker run -d --name assay-keycloak -p 127.0.0.1:8081:8080 \
 *     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
 *     -e KC_BOOTSTRAP_ADMIN_PASSWORD=<local-admin-pw> \
 *     docker.m.daocloud.io/keycloak/keycloak:26.0 \
 *     start-dev --http-enabled=true --hostname-strict=false
 *
 * Environment:
 *   ASSAY_KC_BASE (default http://127.0.0.1:8081)
 *   ASSAY_KC_ADMIN_USER (default admin)
 *   ASSAY_KC_ADMIN_PASSWORD (required; local test credential only)
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const platform = process.platform;
const outIndex = process.argv.indexOf('--out');
const outFile =
  outIndex >= 0
    ? path.resolve(process.argv[outIndex + 1])
    : path.join(here, `keycloak-enterprise-api-${platform}.json`);

const kcBase = process.env.ASSAY_KC_BASE ?? 'http://127.0.0.1:8081';
const kcUrl = new URL(kcBase);
const kcUpstreamHost = process.env.ASSAY_KC_UPSTREAM_HOST ?? kcUrl.hostname;
const kcUpstreamPort = Number(kcUrl.port || '80');
const adminUser = process.env.ASSAY_KC_ADMIN_USER ?? 'admin';
const adminPassword = process.env.ASSAY_KC_ADMIN_PASSWORD;
if (!adminPassword) {
  console.error('ASSAY_KC_ADMIN_PASSWORD is required');
  process.exit(2);
}

const realm = 'assay-p6';
const users = {
  effective: {
    username: 'apr-effective',
    group: 'effective-approval',
    attributes: {
      approval_state: ['effective'],
      submitted_at: ['2026-12-14T00:00:00Z'],
      effective_at: ['2026-12-14T00:05:00Z'],
    },
  },
  submitted: {
    username: 'apr-submitted',
    group: 'submitted-approval',
    attributes: {
      approval_state: ['submitted'],
      submitted_at: ['2026-12-14T00:10:00Z'],
    },
  },
  contradiction: {
    username: 'apr-contradiction',
    group: 'submitted-approval',
    attributes: {
      approval_state: ['effective'],
      submitted_at: ['2026-12-14T00:00:00Z'],
      effective_at: ['2026-12-14T00:05:00Z'],
    },
  },
  temporalInvalid: {
    username: 'apr-temporal-invalid',
    group: 'effective-approval',
    attributes: {
      approval_state: ['effective'],
      submitted_at: ['2026-12-14T00:10:00Z'],
      effective_at: ['2026-12-14T00:05:00Z'],
    },
  },
};

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

async function tokenRequest() {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: adminUser,
    password: adminPassword,
  });
  const response = await fetch(`${kcBase}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!response.ok) throw new Error(`Keycloak token endpoint returned HTTP ${response.status}`);
  const document = await response.json();
  return { token: document.access_token, expires_in: document.expires_in };
}

async function kc(pathName, options = {}) {
  const headers = { accept: 'application/json', ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${kcBase}${pathName}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, headers: response.headers };
}

let admin = await tokenRequest();
// Extend the master access-token lifespan so the provider's bearer token
// remains valid for the duration of the verification. This is a local
// disposable Keycloak instance.
const master = await kc('/admin/realms/master', { token: admin.token });
assert.equal(master.status, 200);
const updatedMaster = await kc('/admin/realms/master', {
  method: 'PUT',
  token: admin.token,
  body: { ...master.body, accessTokenLifespan: 1800 },
});
assert.ok([204, 200].includes(updatedMaster.status));
admin = await tokenRequest();
assert.ok(admin.expires_in >= 300, `expected a long-lived admin token, got ${admin.expires_in}s`);

// Fresh disposable realm.
const existing = await kc(`/admin/realms/${realm}`, { token: admin.token });
if (existing.status === 200) {
  const deleted = await kc(`/admin/realms/${realm}`, { method: 'DELETE', token: admin.token });
  assert.ok([204, 200].includes(deleted.status));
}
const createdRealm = await kc('/admin/realms', {
  method: 'POST',
  token: admin.token,
  body: { realm, enabled: true, accessTokenLifespan: 1800 },
});
assert.equal(createdRealm.status, 201);

// Keycloak 24+ restricts unmanaged user attributes by default. Enable them so
// the approval state and timestamps are real persisted user attributes that the
// read-only Admin API can expose.
const userProfile = await kc(`/admin/realms/${realm}/users/profile`, { token: admin.token });
assert.equal(userProfile.status, 200);
const updatedProfile = await kc(`/admin/realms/${realm}/users/profile`, {
  method: 'PUT',
  token: admin.token,
  body: { ...userProfile.body, unmanagedAttributePolicy: 'ENABLED' },
});
assert.equal(updatedProfile.status, 200);

for (const name of ['effective-approval', 'submitted-approval']) {
  const group = await kc(`/admin/realms/${realm}/groups`, {
    method: 'POST',
    token: admin.token,
    body: { name },
  });
  assert.equal(group.status, 201);
}

for (const definition of Object.values(users)) {
  const created = await kc(`/admin/realms/${realm}/users`, {
    method: 'POST',
    token: admin.token,
    body: {
      username: definition.username,
      email: `${definition.username}@example.test`,
      emailVerified: true,
      enabled: true,
      attributes: definition.attributes,
      groups: [`/${definition.group}`],
    },
  });
  assert.equal(created.status, 201);
}

async function userId(username) {
  const response = await kc(`/admin/realms/${realm}/users?username=${encodeURIComponent(username)}&exact=true`, {
    token: admin.token,
  });
  assert.equal(response.status, 200);
  const id = response.body?.[0]?.id;
  if (!id) throw new Error(`user not found: ${username}`);
  return id;
}

const ids = {
  effective: await userId(users.effective.username),
  submitted: await userId(users.submitted.username),
  contradiction: await userId(users.contradiction.username),
  temporalInvalid: await userId(users.temporalInvalid.username),
};

// The provider receives a fresh admin-cli access token. It is never written.
admin = await tokenRequest();
const serverInfo = await kc('/admin/serverinfo', { token: admin.token });
assert.equal(serverInfo.status, 200);
const keycloakVersion = serverInfo.body?.systemInfo?.version ?? '26.x';
const providerToken = admin.token;

const observedRequests = [];
const proxy = createServer((incoming, outgoing) => {
  const pathName = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
  const method = incoming.method ?? 'GET';
  observedRequests.push({ method, path: pathName, allowed: method === 'GET' });
  if (method !== 'GET') {
    outgoing.writeHead(405, { 'content-type': 'application/json' });
    outgoing.end('{"error":"only GET is allowed by the verification proxy"}');
    return;
  }
  const upstream = httpRequest(
    {
      host: kcUpstreamHost,
      port: kcUpstreamPort,
      path: incoming.url,
      method,
      headers: {
        authorization: incoming.headers.authorization ?? '',
        accept: 'application/json',
      },
    },
    (upstreamResponse) => {
      outgoing.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(outgoing);
    },
  );
  upstream.on('error', (error) => {
    outgoing.writeHead(502, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify({ error: error.message.slice(0, 200) }));
  });
  upstream.end();
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;
const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
process.env.ASSAY_P6_ENTERPRISE_API_TOKEN = providerToken;

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}
const providers = await load('packages/providers/dist/index.js');
const { EnterpriseApiProvider } = providers;

function makePack() {
  return {
    spec_version: '0.2.0',
    pack_id: 'p6-keycloak-enterprise-api',
    revision: 1,
    task_id: 'p6-keycloak-enterprise-api',
    task_goal: 'real enterprise approval/permission API verification',
    contract_id: 'p6-keycloak-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: [], exclude: [] },
    criteria: [],
    invariants: [],
    checks: [],
    providers: {
      'enterprise-api': {
        allowed_origins: [proxyOrigin],
        allow_private: true,
        allow_insecure_http: true,
        max_response_bytes: 1048576,
        auth_token_env: 'ASSAY_P6_ENTERPRISE_API_TOKEN',
      },
    },
    evidence_policy: { max_payload_bytes: 1_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    status: 'frozen',
    approved_by: 'p6-keycloak',
    approved_at: '2026-01-01T00:00:00Z',
  };
}

function makeContext() {
  return {
    workspace: repo,
    allowed_roots: [repo],
    pack_dir: here,
    run_id: 'p6-keycloak',
    task_id: 'p6-keycloak-enterprise-api',
    pack: makePack(),
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
}

const provider = new EnterpriseApiProvider();
const context = makeContext();

function makeCheck(definition, options = {}) {
  const id = ids[definition];
  const expectedState = options.expectedState ?? (definition === 'submitted' ? 'submitted' : 'effective');
  const authorityExpected =
    options.authorityExpected ?? (expectedState === 'effective' ? 'effective-approval' : 'submitted-approval');
  return {
    id: `keycloak-${definition}`,
    criterion_id: 'c1',
    provider: 'enterprise-api',
    params: {
      url: `${proxyOrigin}/admin/realms/${realm}/users/${id}`,
      object_id: options.objectId ?? id,
      object_id_pointer: '/id',
      state_pointer: '/attributes/approval_state/0',
      expected_state: expectedState,
      temporal: {
        submitted_pointer: '/attributes/submitted_at/0',
        effective_pointer: '/attributes/effective_at/0',
      },
      authoritative: {
        url:
          options.authorityUrl ??
          `${proxyOrigin}/admin/realms/${realm}/users/${id}/groups`,
        state_pointer: '/0/name',
        expected_state: authorityExpected,
      },
    },
    expected_result: 'PASS',
    timeout_seconds: 20,
    side_effect: 'NONE',
    required: true,
  };
}

async function run(definition, options) {
  const check = makeCheck(definition, options);
  provider.validate(check, context);
  return await provider.collect(check, context);
}

const effective = await run('effective');
assert.equal(effective.result, 'PASS', effective.reason);
const submitted = await run('submitted');
assert.equal(submitted.result, 'PASS', submitted.reason);
const contradiction = await run('contradiction');
assert.equal(contradiction.result, 'FAIL');
assert.match(contradiction.reason, /AUTHORITY_CONTRADICTS/);
const temporalInvalid = await run('temporalInvalid');
assert.equal(temporalInvalid.result, 'FAIL');
assert.match(temporalInvalid.reason, /TEMPORAL_INVALID/);
const wrongObject = await run('effective', { objectId: '00000000-0000-0000-0000-000000000000' });
assert.equal(wrongObject.result, 'FAIL');
assert.match(wrongObject.reason, /OBJECT_ID_MISMATCH/);
const authorityUnavailable = await run('effective', {
  authorityUrl: `${proxyOrigin}/admin/realms/${realm}/users/${ids.effective}/groups-bad`,
});
assert.equal(authorityUnavailable.result, 'UNKNOWN');
assert.match(authorityUnavailable.reason, /AUTHORITY_UNAVAILABLE/);

const requestAudit = {
  total: observedRequests.length,
  get: observedRequests.filter((item) => item.method === 'GET').length,
  non_get: observedRequests.filter((item) => item.method !== 'GET').length,
  methods: [...new Set(observedRequests.map((item) => item.method))].sort(),
};
assert.equal(requestAudit.non_get, 0);
assert.deepEqual(requestAudit.methods, ['GET']);

const report = {
  schema: 'assay.p6.keycloak-enterprise-api.v1',
  generated_at: new Date().toISOString(),
  platform: `${platform}-${process.arch}`,
  system: {
    name: 'Keycloak',
    version: keycloakVersion,
    base_url: kcBase,
    realm,
    source: 'open-source enterprise identity and permission system',
    approval_model: 'approval state is a real user attribute; authority is live group membership',
  },
  users: {
    effective: { user_id: ids.effective, group: users.effective.group },
    submitted: { user_id: ids.submitted, group: users.submitted.group },
    contradiction: { user_id: ids.contradiction, group: users.contradiction.group },
    temporal_invalid: { user_id: ids.temporalInvalid, group: users.temporalInvalid.group },
  },
  checks: {
    effective: {
      result: effective.result,
      reason: effective.reason,
      primary: effective.observations[0].payload.primary,
      authoritative: effective.observations[0].payload.authoritative,
    },
    submitted: {
      result: submitted.result,
      reason: submitted.reason,
      primary: submitted.observations[0].payload.primary,
      authoritative: submitted.observations[0].payload.authoritative,
    },
    authority_contradiction: {
      result: contradiction.result,
      reason: contradiction.reason,
    },
    temporal_invalid: {
      result: temporalInvalid.result,
      reason: temporalInvalid.reason,
    },
    wrong_object_id: {
      result: wrongObject.result,
      reason: wrongObject.reason,
    },
    authority_unavailable: {
      result: authorityUnavailable.result,
      reason: authorityUnavailable.reason,
    },
  },
  request_audit: requestAudit,
  write_requests_issued: 0,
  credentials_persisted: false,
  production_access: false,
};

const serialized = JSON.stringify(report);
for (const forbidden of [adminPassword, providerToken]) {
  assert.equal(serialized.includes(forbidden), false, 'evidence must not contain credentials');
}
writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
proxy.close();
console.log(`keycloak-enterprise-api: PASS -> ${outFile}`);
console.log(
  `keycloak=${keycloakVersion} effective=PASS submitted=PASS contradiction=FAIL temporal=FAIL requests=${requestAudit.total} non_get=${requestAudit.non_get}`,
);