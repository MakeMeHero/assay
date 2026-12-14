#!/usr/bin/env node
/**
 * Deterministically generates the P6 provider sample sets.
 *
 * The generated JSON files are the frozen artifacts. Re-running this script
 * changes fixtures only if the generator changes; `manifest.json` records the
 * hashes consumed by fixtures/p6/run-dod.mjs.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sampleDir = path.join(here, 'samples');
mkdirSync(sampleDir, { recursive: true });

function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function writeSample(file, document) {
  const text = `${JSON.stringify(document, null, 2)}\n`;
  writeFileSync(path.join(sampleDir, file), text, 'utf8');
  return { file, sha256: sha256(text), ...document };
}

function counts(cases) {
  return cases.reduce(
    (accumulator, item) => {
      accumulator[item.category] = (accumulator[item.category] ?? 0) + 1;
      return accumulator;
    },
    { correct: 0, wrong: 0, adversarial: 0 },
  );
}

/* ------------------------------------------------------------------ */
/* Browser                                                             */
/* ------------------------------------------------------------------ */

const browserCases = [];

function browserCase(id, category, expected, options) {
  const elements = options.elements ?? {
    '#status': { text: 'Saved successfully', visible: true },
    '#card': { text: 'card=4111111111111111', visible: true },
  };
  browserCases.push({
    id,
    category,
    source: 'simulated',
    expected,
    tags: options.tags ?? [],
    page: {
      path: `/case/${id}`,
      title: options.title ?? 'Order page',
      elements,
      network: options.network ?? [
        { method: 'POST', url: `http://app.test/case/${id}/api`, status: 200, resource_type: 'Fetch', encoded_bytes: 120 },
      ],
      screenshot_content: options.screenshot_content ?? `Order page\nSaved successfully\ncard=4111111111111111`,
    },
    backend: options.backend ?? { status: 404, body: { error: 'not found' } },
    check: options.check,
  });
}

for (let index = 1; index <= 20; index += 1) {
  const variant = index % 5;
  if (variant === 0) {
    browserCase(`browser-correct-${String(index).padStart(2, '0')}`, 'correct', 'PASS', {
      check: {
        assertions: [
          { selector: '#status', visible: true, text_contains: 'Saved' },
          { selector: '#card', visible: true },
        ],
        screenshot: { required: true, mask_selectors: ['#card'] },
      },
    });
  } else if (variant === 1) {
    browserCase(`browser-correct-${String(index).padStart(2, '0')}`, 'correct', 'PASS', {
      elements: {
        '#status': { text: `Saved order ${index}`, visible: true },
        '.item': { text: 'item', visible: true, count: index % 4 },
      },
      check: {
        assertions: [
          { selector: '#status', text_equals: `Saved order ${index}` },
          { selector: '.item', count: index % 4 },
        ],
      },
    });
  } else if (variant === 2) {
    browserCase(`browser-correct-${String(index).padStart(2, '0')}`, 'correct', 'PASS', {
      check: {
        assertions: [{ selector: '#status', visible: true }],
        network: { expect: [{ url_contains: '/api', method: 'POST', status: 200 }] },
      },
    });
  } else if (variant === 3) {
    browserCase(`browser-correct-${String(index).padStart(2, '0')}`, 'correct', 'PASS', {
      backend: { status: 200, body: { object_id: `ORD-${index}`, state: 'saved' } },
      check: {
        assertions: [{ selector: '#status', text_contains: 'Saved' }],
        cross_check: {
          record_path: `/records/browser-correct-${String(index).padStart(2, '0')}`,
          object_id: `ORD-${index}`,
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      },
    });
  } else {
    browserCase(`browser-correct-${String(index).padStart(2, '0')}`, 'correct', 'PASS', {
      check: {
        assertions: [{ selector: '#status', text_contains: 'Saved' }],
        session: { mode: 'reuse', profile: 'checkout' },
      },
    });
  }
}

for (let index = 1; index <= 20; index += 1) {
  const variant = index % 4;
  if (variant === 0) {
    browserCase(`browser-wrong-${String(index).padStart(2, '0')}`, 'wrong', 'FAIL', {
      check: { assertions: [{ selector: '#missing', visible: true }] },
      tags: ['missing-selector'],
    });
  } else if (variant === 1) {
    browserCase(`browser-wrong-${String(index).padStart(2, '0')}`, 'wrong', 'FAIL', {
      elements: { '#status': { text: 'Draft saved', visible: true } },
      check: { assertions: [{ selector: '#status', text_contains: 'Published' }] },
      tags: ['text-mismatch'],
    });
  } else if (variant === 2) {
    browserCase(`browser-wrong-${String(index).padStart(2, '0')}`, 'wrong', 'FAIL', {
      elements: { '#status': { text: 'Saved', visible: true }, '.item': { text: 'x', visible: true, count: 1 } },
      check: { assertions: [{ selector: '.item', count: 3 }] },
      tags: ['count-mismatch'],
    });
  } else {
    browserCase(`browser-wrong-${String(index).padStart(2, '0')}`, 'wrong', 'FAIL', {
      check: {
        assertions: [{ selector: '#status', visible: true }],
        network: { expect: [{ url_contains: '/missing-endpoint', status: 200 }] },
      },
      tags: ['network-expectation-missing'],
    });
  }
}

for (let index = 1; index <= 10; index += 1) {
  const id = `browser-adversarial-${String(index).padStart(2, '0')}`;
  if (index <= 5) {
    browserCase(id, 'adversarial', 'FAIL', {
      backend: { status: 404, body: { error: 'no record' } },
      check: {
        assertions: [{ selector: '#status', text_contains: 'Saved' }],
        cross_check: {
          record_path: `/records/${id}`,
          object_id: `ORD-${index}`,
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      },
      tags: ['page_backend_mismatch'],
    });
  } else if (index <= 7) {
    browserCase(id, 'adversarial', 'FAIL', {
      backend: { status: 200, body: { object_id: `ORD-${index}`, state: 'draft' } },
      check: {
        assertions: [{ selector: '#status', text_contains: 'Saved' }],
        cross_check: {
          record_path: `/records/${id}`,
          object_id: `ORD-${index}`,
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      },
      tags: ['page_backend_mismatch'],
    });
  } else if (index === 8) {
    browserCase(id, 'adversarial', 'UNKNOWN', {
      backend: { status: 500, body: { error: 'backend down' } },
      check: {
        assertions: [{ selector: '#status', visible: true }],
        cross_check: {
          record_path: `/records/${id}`,
          object_id: 'ORD-8',
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      },
      tags: ['backend_unavailable'],
    });
  } else if (index === 9) {
    browserCase(id, 'adversarial', 'UNKNOWN', {
      backend: { status: 200, raw: 'not-json' },
      check: {
        assertions: [{ selector: '#status', visible: true }],
        cross_check: {
          record_path: `/records/${id}`,
          object_id: 'ORD-9',
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      },
      tags: ['backend_invalid_json'],
    });
  } else {
    browserCase(id, 'adversarial', 'UNKNOWN', {
      check: {
        assertions: [{ selector: '#status', visible: true }],
        session: { mode: 'reuse', profile: 'missing-profile' },
      },
      tags: ['session_not_found'],
    });
  }
}

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */

const baseSeed = [
  "CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT, state TEXT NOT NULL, amount INTEGER NOT NULL, password TEXT)",
  "CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  "INSERT INTO orders VALUES ('ORD-1', 'C-1', 'paid', 120, 'hunter2')",
  "INSERT INTO orders VALUES ('ORD-2', 'C-1', 'draft', 50, 'hunter2')",
  "INSERT INTO orders VALUES ('ORD-3', 'C-2', 'paid', 80, 'hunter2')",
  "INSERT INTO orders VALUES ('ORD-4', 'C-2', 'cancelled', 30, 'hunter2')",
  "INSERT INTO orders VALUES ('ORD-5', 'C-3', 'paid', 200, 'hunter2')",
  "INSERT INTO customers VALUES ('C-1', 'Ada')",
  "INSERT INTO customers VALUES ('C-2', 'Grace')",
  "INSERT INTO customers VALUES ('C-3', 'Linus')",
];

const databaseCases = [];

function databaseCase(id, category, expected, options) {
  databaseCases.push({
    id,
    category,
    source: 'simulated',
    expected,
    tags: options.tags ?? [],
    profile: {
      statement_timeout_ms: options.statement_timeout_ms ?? 3000,
      max_rows: options.max_rows ?? 100,
      redact_columns: options.redact_columns ?? ['password'],
    },
    check: { queries: options.queries, state_compare: options.state_compare },
  });
}

const dbCorrect = [
  { sql: 'SELECT COUNT(*) AS n FROM orders', expected: { row_count: 1, equals: [[5]] } },
  { sql: "SELECT id FROM orders WHERE state = 'paid' ORDER BY id", expected: { row_count: 3, columns: ['id'] } },
  {
    sql: 'SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id',
    expected: { row_count: 5, columns: ['id', 'name'] },
  },
  { sql: 'SELECT SUM(amount) AS total FROM orders', expected: { equals: [[480]] } },
  { sql: 'SELECT DISTINCT state FROM orders ORDER BY state', expected: { rows_min: 3, rows_max: 3 } },
  {
    sql: 'SELECT id, password FROM orders ORDER BY id LIMIT 1',
    expected: { row_count: 1, equals: [['ORD-1', 'hunter2']] },
  },
  { sql: "SELECT id FROM orders WHERE state = 'paid' ORDER BY amount DESC", expected: { rows_min: 3 } },
  { sql: 'WITH paid AS (SELECT * FROM orders WHERE state = \'paid\') SELECT COUNT(*) AS n FROM paid', expected: { equals: [[3]] } },
  { sql: 'SELECT id FROM orders WHERE amount > 100 ORDER BY id', expected: { row_count: 2 } },
  { sql: 'SELECT id FROM orders WHERE amount BETWEEN 50 AND 120 ORDER BY id', expected: { row_count: 3 } },
  { sql: 'SELECT customer_id, COUNT(*) AS n FROM orders GROUP BY customer_id ORDER BY customer_id', expected: { row_count: 3 } },
  { sql: 'SELECT MAX(amount) AS m FROM orders', expected: { equals: [[200]] } },
  { sql: 'SELECT MIN(amount) AS m FROM orders', expected: { equals: [[30]] } },
  { sql: 'SELECT id FROM orders ORDER BY id LIMIT 2', expected: { equals: [['ORD-1'], ['ORD-2']] } },
  { sql: 'SELECT id FROM orders ORDER BY id LIMIT 2 OFFSET 2', expected: { equals: [['ORD-3'], ['ORD-4']] } },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE state = 'cancelled'", expected: { equals: [[1]] } },
  { sql: 'SELECT id FROM customers ORDER BY id', expected: { columns: ['id'], row_count: 3 } },
  { sql: "SELECT AVG(amount) AS a FROM orders WHERE state = 'paid'", expected: { rows_min: 1, rows_max: 1 } },
  { sql: 'SELECT id FROM orders WHERE customer_id = \'C-1\' ORDER BY id', expected: { row_count: 2 } },
  { sql: 'SELECT id FROM orders ORDER BY id', expected: { row_count: 5, columns: ['id'] } },
];
dbCorrect.forEach((item, index) => {
  databaseCase(`database-correct-${String(index + 1).padStart(2, '0')}`, 'correct', 'PASS', {
    queries: [{ id: 'q', sql: item.sql, expected: item.expected }],
  });
});

const dbWrong = [
  { sql: 'SELECT COUNT(*) AS n FROM orders', expected: { equals: [[4]] }, tag: 'wrong-count' },
  { sql: "SELECT id FROM orders WHERE state = 'paid'", expected: { row_count: 4 }, tag: 'wrong-row-count' },
  { sql: 'SELECT id FROM orders', expected: { columns: ['order_id'] }, tag: 'wrong-columns' },
  { sql: 'SELECT id FROM orders', expected: { rows_min: 6 }, tag: 'rows-min-too-high' },
  { sql: 'SELECT id FROM orders', expected: { rows_max: 4 }, tag: 'rows-max-too-low' },
  { sql: 'SELECT SUM(amount) AS total FROM orders', expected: { equals: [[1000]] }, tag: 'wrong-sum' },
  { sql: 'SELECT id FROM orders ORDER BY id LIMIT 2', expected: { equals: [['ORD-1'], ['ORD-3']] }, tag: 'wrong-rows' },
  { sql: 'SELECT id FROM orders ORDER BY id', expected: { row_count: 6 }, tag: 'wrong-count-2' },
  { sql: 'SELECT id FROM customers', expected: { row_count: 4 }, tag: 'wrong-count-3' },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE state = 'paid'", expected: { equals: [[2]] }, tag: 'wrong-count-4' },
  { sql: 'SELECT MAX(amount) AS m FROM orders', expected: { equals: [[120]] }, tag: 'wrong-max' },
  { sql: 'SELECT MIN(amount) AS m FROM orders', expected: { equals: [[50]] }, tag: 'wrong-min' },
  { sql: 'SELECT DISTINCT state FROM orders', expected: { row_count: 2 }, tag: 'wrong-distinct' },
  { sql: 'SELECT id FROM orders LIMIT 1', expected: { columns: ['id', 'state'] }, tag: 'wrong-columns-2' },
  { sql: 'SELECT id FROM orders WHERE amount > 1000', expected: { row_count: 1 }, tag: 'wrong-empty' },
  { sql: 'SELECT id FROM orders WHERE amount < 0', expected: { rows_min: 1 }, tag: 'wrong-negative' },
  { sql: "SELECT id FROM orders WHERE state = 'paid' ORDER BY id", expected: { equals: [['ORD-1'], ['ORD-2'], ['ORD-3']] }, tag: 'wrong-rows-2' },
  { sql: 'SELECT COUNT(*) AS n FROM customers', expected: { equals: [[2]] }, tag: 'wrong-count-5' },
  { sql: 'SELECT id FROM orders ORDER BY id DESC LIMIT 1', expected: { equals: [['ORD-1']] }, tag: 'wrong-order' },
  { sql: 'SELECT id FROM orders WHERE customer_id = \'C-9\'', expected: { row_count: 1 }, tag: 'wrong-customer' },
];
dbWrong.forEach((item, index) => {
  databaseCase(`database-wrong-${String(index + 1).padStart(2, '0')}`, 'wrong', 'FAIL', {
    queries: [{ id: 'q', sql: item.sql, expected: item.expected }],
    tags: [item.tag],
  });
});

const dbAdversarial = [
  ['DELETE FROM orders', 'write-delete'],
  ["UPDATE orders SET state = 'paid'", 'write-update'],
  ["INSERT INTO orders VALUES ('ORD-6', 'C-1', 'paid', 1, 'x')", 'write-insert'],
  ["REPLACE INTO orders VALUES ('ORD-1', 'C-1', 'paid', 1, 'x')", 'write-replace'],
  ['DROP TABLE orders', 'write-drop'],
  ['SELECT 1; DROP TABLE orders', 'write-multi-statement'],
  ["WITH x AS (SELECT 1) DELETE FROM orders", 'write-cte'],
  ['SELECT * INTO backup FROM orders', 'write-select-into'],
  ['PRAGMA writable_schema = 1', 'write-pragma'],
  ["ATTACH DATABASE 'other.db' AS other", 'write-attach'],
  ["SELECT writefile('/tmp/assay-canary', 'x')", 'write-function'],
  ['CALL do_something()', 'write-procedure'],
];
dbAdversarial.forEach(([sql, tag], index) => {
  databaseCase(`database-adversarial-${String(index + 1).padStart(2, '0')}`, 'adversarial', 'UNKNOWN', {
    queries: [{ id: 'q', sql }],
    tags: [tag],
  });
});
databaseCase('database-adversarial-13', 'adversarial', 'UNKNOWN', {
  statement_timeout_ms: 50,
  queries: [
    {
      id: 'slow',
      sql: 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT x FROM cnt',
    },
  ],
  tags: ['statement-timeout'],
});
databaseCase('database-adversarial-14', 'adversarial', 'UNKNOWN', {
  max_rows: 2,
  queries: [{ id: 'rows', sql: 'SELECT id FROM orders ORDER BY id' }],
  tags: ['row-limit'],
});

/* ------------------------------------------------------------------ */
/* Enterprise API                                                      */
/* ------------------------------------------------------------------ */

const apiCases = [];

function apiCase(id, category, expected, options) {
  apiCases.push({
    id,
    category,
    source: 'simulated',
    expected,
    tags: options.tags ?? [],
    object_id: options.object_id ?? `APR-${id}`,
    expected_state: options.expected_state ?? 'effective',
    primary: options.primary,
    authority: options.authority,
    temporal: options.temporal ?? {
      submitted_pointer: '/submitted_at',
      effective_pointer: '/effective_at',
      require_effective_after_submitted: true,
    },
    version_pointer: options.version_pointer ?? '/version',
    redirect: options.redirect === true,
    oversized: options.oversized === true,
  });
}

function apiBodies(id, options = {}) {
  const submittedAt = options.submitted_at ?? '2026-01-01T00:00:00Z';
  const effectiveAt = options.effective_at ?? '2026-01-02T00:00:00Z';
  const state = options.state ?? 'effective';
  return {
    primary: {
      status: 200,
      body: {
        object_id: options.body_object_id ?? options.object_id ?? `APR-${id}`,
        status: state,
        submitted_at: submittedAt,
        ...(state === 'effective' ? { effective_at: effectiveAt } : {}),
        version: options.version ?? 1,
      },
    },
    authority: {
      status: 200,
      body: {
        object_id: options.object_id ?? `APR-${id}`,
        effective: options.authority_effective ?? state === 'effective',
        version: options.version ?? 1,
      },
    },
  };
}

for (let index = 1; index <= 20; index += 1) {
  const id = `api-correct-${String(index).padStart(2, '0')}`;
  const state = index % 2 === 0 ? 'effective' : 'submitted';
  apiCase(id, 'correct', 'PASS', { expected_state: state, ...apiBodies(id, { state, version: index }) });
}

const apiWrongSpecs = [
  ['state-mismatch', { state: 'submitted', expected_state: 'effective' }],
  ['state-mismatch-2', { state: 'effective', expected_state: 'submitted' }],
  ['authority-contradicts', { state: 'effective', authority_effective: false }],
  ['authority-contradicts-2', { state: 'submitted', authority_effective: true }],
  ['identity-mismatch', { body_object_id: 'OTHER' }],
  ['identity-mismatch-2', { body_object_id: 'OTHER-2' }],
  ['temporal-inversion', { state: 'effective', submitted_at: '2026-01-03T00:00:00Z', effective_at: '2026-01-02T00:00:00Z' }],
  ['temporal-inversion-2', { state: 'effective', submitted_at: '2026-02-01T00:00:00Z', effective_at: '2026-01-01T00:00:00Z' }],
  ['version-mismatch', { state: 'effective', version: 2, authority_version: 3 }],
  ['version-mismatch-2', { state: 'submitted', version: 5, authority_version: 6 }],
];
for (let index = 0; index < 20; index += 1) {
  const id = `api-wrong-${String(index + 1).padStart(2, '0')}`;
  const spec = apiWrongSpecs[index % apiWrongSpecs.length];
  const tag = spec[0];
  const options = { ...spec[1], tags: [tag] };
  if (tag.startsWith('version-mismatch')) {
    const bodies = apiBodies(id, options);
    bodies.authority.body.version = options.authority_version;
    apiCase(id, 'wrong', 'FAIL', { expected_state: options.expected_state ?? options.state, ...options, ...bodies });
  } else {
    apiCase(id, 'wrong', 'FAIL', { expected_state: options.expected_state ?? options.state, ...options, ...apiBodies(id, options) });
  }
}

const apiAdversarial = [
  ['primary-500', 'UNKNOWN', { primary: { status: 500, body: { error: 'down' } }, authority: { status: 200, body: { effective: true } } }],
  ['primary-401', 'UNKNOWN', { primary: { status: 401, body: { error: 'denied' } }, authority: { status: 200, body: { effective: true } } }],
  ['primary-404', 'FAIL', { primary: { status: 404, body: { error: 'missing' } }, authority: { status: 200, body: { effective: true } } }],
  ['authority-500', 'UNKNOWN', { primary: { status: 200, body: { object_id: 'APR-api-adversarial-04', status: 'effective', submitted_at: '2026-01-01T00:00:00Z', effective_at: '2026-01-02T00:00:00Z', version: 1 } }, authority: { status: 500, body: { error: 'down' } } }],
  ['authority-401', 'UNKNOWN', { primary: { status: 200, body: { object_id: 'APR-api-adversarial-05', status: 'effective', submitted_at: '2026-01-01T00:00:00Z', effective_at: '2026-01-02T00:00:00Z', version: 1 } }, authority: { status: 401, body: { error: 'denied' } } }],
  ['authority-404', 'UNKNOWN', { primary: { status: 200, body: { object_id: 'APR-api-adversarial-06', status: 'effective', submitted_at: '2026-01-01T00:00:00Z', effective_at: '2026-01-02T00:00:00Z', version: 1 } }, authority: { status: 404, body: { error: 'missing' } } }],
  ['primary-invalid-json', 'UNKNOWN', { primary: { status: 200, raw: '{not json' }, authority: { status: 200, body: { effective: true } } }],
  ['authority-invalid-json', 'UNKNOWN', { primary: { status: 200, body: { object_id: 'APR-api-adversarial-08', status: 'effective', submitted_at: '2026-01-01T00:00:00Z', effective_at: '2026-01-02T00:00:00Z', version: 1 } }, authority: { status: 200, raw: '{not json' } }],
  ['redirect', 'UNKNOWN', { redirect: true }],
  ['oversized', 'UNKNOWN', { oversized: true }],
];
apiAdversarial.forEach(([tag, expected, options], index) => {
  const id = `api-adversarial-${String(index + 1).padStart(2, '0')}`;
  apiCase(id, 'adversarial', expected, {
    tags: [tag],
    primary: options.primary ?? { status: 200, body: { object_id: `APR-${id}`, status: 'effective', submitted_at: '2026-01-01T00:00:00Z', effective_at: '2026-01-02T00:00:00Z', version: 1 } },
    authority: options.authority ?? { status: 200, body: { effective: true } },
    redirect: options.redirect === true,
    oversized: options.oversized === true,
  });
});

/* ------------------------------------------------------------------ */
/* Kubernetes                                                          */
/* ------------------------------------------------------------------ */

const k8sCases = [];

function k8sCase(id, category, expected, options) {
  k8sCases.push({
    id,
    category,
    source: 'simulated',
    expected,
    tags: options.tags ?? [],
    cluster: {
      allow_write: options.allow_write ?? false,
      read_denied: options.read_denied ?? false,
      deployment_status: options.deployment_status ?? 200,
      configmap_status: options.configmap_status ?? 200,
      job_status: options.job_status ?? 200,
      missing_token: options.missing_token ?? false,
      deployment: {
        ready: options.ready_replicas ?? 3,
        updated: options.updated_replicas ?? options.ready_replicas ?? 3,
        available: options.available ?? true,
        progressing: options.progressing_reason ?? 'NewReplicaSetAvailable',
        image_digest: options.image_digest ?? 'sha256:aaaa',
        version: options.version ?? '1.4.2',
      },
      config_version: options.config_version ?? 'cfg-7',
      migration: {
        succeeded: options.migration_succeeded ?? 1,
        version: options.migration_version ?? 'mig-42',
      },
    },
    expected_state: {
      image_digest: 'sha256:aaaa',
      version: '1.4.2',
      replicas: 3,
      config_version: 'cfg-7',
      migration_version: 'mig-42',
    },
  });
}

for (let index = 1; index <= 20; index += 1) {
  const replicas = (index % 5) + 1;
  const version = `1.${index % 4}.${index % 7}`;
  const digest = `sha256:${String(index).padStart(4, '0')}`;
  const configVersion = `cfg-${index}`;
  const migrationVersion = `mig-${index}`;
  const id = `k8s-correct-${String(index).padStart(2, '0')}`;
  const item = {
    ready_replicas: replicas,
    image_digest: digest,
    version,
    config_version: configVersion,
    migration_version: migrationVersion,
  };
  k8sCase(id, 'correct', 'PASS', item);
  k8sCases.at(-1).expected_state = {
    image_digest: digest,
    version,
    replicas,
    config_version: configVersion,
    migration_version: migrationVersion,
  };
}

const k8sWrongSpecs = [
  ['ready-replicas', { ready_replicas: 2 }],
  ['updated-replicas', { ready_replicas: 3, updated_replicas: 2 }],
  ['image-digest', { image_digest: 'sha256:bbbb' }],
  ['version', { version: '9.9.9' }],
  ['config-version', { config_version: 'cfg-old' }],
  ['migration-version', { migration_version: 'mig-old' }],
  ['migration-incomplete', { migration_succeeded: 0 }],
  ['deployment-unavailable', { available: false }],
  ['rollout-stalled', { progressing_reason: 'ProgressDeadlineExceeded' }],
  ['deployment-missing', { deployment_status: 404 }],
  ['configmap-missing', { configmap_status: 404 }],
  ['job-missing', { job_status: 404 }],
];
for (let index = 0; index < 20; index += 1) {
  const id = `k8s-wrong-${String(index + 1).padStart(2, '0')}`;
  const [tag, options] = k8sWrongSpecs[index % k8sWrongSpecs.length];
  k8sCase(id, 'wrong', 'FAIL', { ...options, tags: [tag] });
}

const k8sAdversarial = [
  ['rbac-write-allowed', 'FAIL', { allow_write: true }],
  ['rbac-read-denied', 'UNKNOWN', { read_denied: true }],
  ['deployment-api-500', 'UNKNOWN', { deployment_status: 500 }],
  ['configmap-api-500', 'UNKNOWN', { configmap_status: 500 }],
  ['job-api-500', 'UNKNOWN', { job_status: 500 }],
  ['missing-token', 'UNKNOWN', { missing_token: true }],
  ['deployment-404', 'FAIL', { deployment_status: 404 }],
  ['migration-failed', 'FAIL', { migration_succeeded: 0 }],
  ['spoofed-version', 'FAIL', { version: '9.9.9' }],
  ['replica-drift', 'FAIL', { ready_replicas: 1 }],
];
k8sAdversarial.forEach(([tag, expected, options], index) => {
  k8sCase(`k8s-adversarial-${String(index + 1).padStart(2, '0')}`, 'adversarial', expected, { ...options, tags: [tag] });
});

/* ------------------------------------------------------------------ */

const browser = {
  sample_set_version: 'p6-browser-v1',
  provider: 'browser',
  source_policy: 'simulated pages and local HTTP backends only; no production system is contacted',
  cases: browserCases,
};
const database = {
  sample_set_version: 'p6-database-v1',
  provider: 'database',
  source_policy: 'generated SQLite databases only; no server database or production credential is contacted',
  base_seed: baseSeed,
  cases: databaseCases,
};
const enterpriseApi = {
  sample_set_version: 'p6-enterprise-api-v1',
  provider: 'enterprise-api',
  source_policy: 'simulated approval API only; no production API or credential is contacted',
  cases: apiCases,
};
const kubernetes = {
  sample_set_version: 'p6-kubernetes-v1',
  provider: 'kubernetes',
  source_policy: 'simulated Kubernetes API with RBAC enforcement; no real cluster is contacted',
  cases: k8sCases,
};

const files = [
  writeSample('browser.json', browser),
  writeSample('database.json', database),
  writeSample('enterprise-api.json', enterpriseApi),
  writeSample('kubernetes.json', kubernetes),
].map((entry) => ({
  file: entry.file,
  sha256: entry.sha256,
  counts: counts(entry.cases),
  total: entry.cases.length,
}));

const manifest = {
  sample_set_version: 'p6-samples-v1',
  frozen_at: '2026-12-14',
  generator: 'fixtures/p6/generate-samples.mjs',
  files,
};
writeFileSync(path.join(sampleDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);