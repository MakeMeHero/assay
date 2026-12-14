#!/usr/bin/env node
/**
 * Optional real-browser E2E for the P6 Browser Provider.
 *
 * Launches a local Chromium-family browser through the Chrome DevTools
 * Protocol against a local mock application. This is NOT part of the
 * cross-platform DoD because Linux CI images may not contain a browser; the
 * simulated sample set remains the authoritative DoD artifact. When a browser
 * is present, the result is archived as browser-e2e-<platform>.json.
 *
 * Usage:
 *   node fixtures/p6/browser-e2e.mjs [--required]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const required = process.argv.includes('--required');

async function load(relative) {
  return await import(pathToFileURL(path.join(repo, relative)).href);
}

const providers = await load('packages/providers/dist/index.js');
const { BrowserProvider, CdpBrowserDriver } = providers;

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function pageHtml(mode) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Assay P6 Browser E2E</title>
<style>body{font-family:sans-serif;padding:24px}#status{font-weight:700}#card{letter-spacing:2px}</style>
</head><body>
<h1>Checkout</h1>
<div id="status">${mode === 'success' ? 'Saved successfully' : 'Processing...'}</div>
<div id="card">card=4111111111111111</div>
<script>
${mode === 'success'
  ? `fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ORD-1' }) }).then(() => { document.getElementById('status').textContent = 'Saved successfully'; document.body.dataset.saved = 'true'; });`
  : `setTimeout(() => { document.getElementById('status').textContent = 'Saved successfully'; document.body.dataset.saved = 'true'; }, 50);`}
</script>
</body></html>`;
}

async function main() {
  const driver = new CdpBrowserDriver();
  const health = await driver.health();
  if (!health.available) {
    const report = {
      report_version: 'p6-browser-e2e-v1',
      generated_at: new Date().toISOString(),
      platform: process.platform,
      available: false,
      details: health.details,
      note: 'No Chromium-family browser found; real-browser E2E not executed.',
    };
    const out = path.join(here, `browser-e2e-${process.platform}.json`);
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (required) process.exitCode = 1;
    return;
  }

  const orders = new Map([['ORD-1', { object_id: 'ORD-1', state: 'saved' }]]);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/success') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(pageHtml('success'));
      return;
    }
    if (url.pathname === '/lie') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(pageHtml('lie'));
      return;
    }
    if (url.pathname === '/api/orders') {
      let body = '';
      request.on('data', (chunk) => {
        body += String(chunk);
      });
      request.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (parsed.id) orders.set(parsed.id, { object_id: parsed.id, state: 'saved' });
        } catch {
          // ignore malformed payloads
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
      return;
    }
    if (url.pathname.startsWith('/api/orders/')) {
      const id = url.pathname.slice('/api/orders/'.length);
      const record = orders.get(id);
      if (!record) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"error":"not found"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(record));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const pack = {
    spec_version: '0.2.0',
    pack_id: 'p6-browser-e2e',
    revision: 1,
    task_id: 'p6-browser-e2e',
    task_goal: 'real browser E2E',
    contract_id: 'p6-browser-e2e-contract',
    goal_revision: 1,
    scope: { include: [], exclude: [] },
    fingerprint: { include: ['src/**'], exclude: [] },
    criteria: [{ id: 'c1', description: 'browser', required: true, check_ids: ['chk'] }],
    invariants: [],
    checks: [
      {
        id: 'chk',
        criterion_id: 'c1',
        provider: 'browser',
        params: {},
        expected_result: 'PASS',
        timeout_seconds: 30,
        side_effect: 'NONE',
        required: true,
      },
    ],
    providers: {
      browser: {
        allowed_origins: [base],
        backend_origins: [base],
        allow_private: true,
        allow_insecure_http: true,
        max_screenshot_bytes: 2 * 1024 * 1024,
      },
    },
    evidence_policy: { max_payload_bytes: 4_000_000, retention: 'digest_and_payload' },
    adversarial_cases: [],
    policy: { max_concurrency: 1, mode: 'audit', allow_self_reported_pass: false },
    digest: null,
    status: 'draft',
    approved_by: null,
    approved_at: null,
  };

  const provider = new BrowserProvider(driver);
  const context = {
    workspace: repo,
    allowed_roots: [repo],
    pack_dir: repo,
    run_id: 'run-browser-e2e',
    task_id: 'p6-browser-e2e',
    pack,
    signal: new AbortController().signal,
    now: () => new Date().toISOString(),
  };
  const check = (params) => ({
    id: 'chk',
    criterion_id: 'c1',
    provider: 'browser',
    params,
    expected_result: 'PASS',
    timeout_seconds: 30,
    side_effect: 'NONE',
    required: true,
  });

  const checks = [];
  try {
    const success = await provider.collect(
      check({
        url: `${base}/success`,
        assertions: [
          { selector: '#status', visible: true, text_contains: 'Saved' },
          { selector: '#card', visible: true },
        ],
        screenshot: { required: true, mask_selectors: ['#card'] },
        network: { expect: [{ url_contains: '/api/orders', method: 'POST', status: 200 }] },
        cross_check: {
          url: `${base}/api/orders/ORD-1`,
          object_id: 'ORD-1',
          object_id_pointer: '/object_id',
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      }),
      context,
    );
    checks.push({ id: 'success-cross-check', expected: 'PASS', observed: success.result, pass: success.result === 'PASS', reason: success.reason });
    const payload = success.observations[0]?.payload ?? {};
    const screenshot = payload.screenshot ?? null;
    checks.push({
      id: 'screenshot-redaction',
      expected: 'masked PNG digest',
      observed: screenshot ? { bytes: screenshot.bytes, masked_selectors: screenshot.masked_selectors, sha256: screenshot.sha256 } : null,
      pass: Boolean(screenshot && screenshot.bytes > 0 && screenshot.masked_selectors.includes('#card')),
      reason: 'screenshot captured with mask selectors',
    });

    const lie = await provider.collect(
      check({
        url: `${base}/lie`,
        assertions: [{ selector: '#status', text_contains: 'Saved' }],
        cross_check: {
          url: `${base}/api/orders/ORD-404`,
          object_id: 'ORD-404',
          object_id_pointer: '/object_id',
          state_path: '/state',
          expected_state: 'saved',
          page_success_selector: '#status',
        },
      }),
      context,
    );
    checks.push({
      id: 'page-success-backend-missing',
      expected: 'FAIL',
      observed: lie.result,
      pass: lie.result === 'FAIL' && lie.reason.includes('PAGE_BACKEND_MISMATCH'),
      reason: lie.reason,
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  const report = {
    report_version: 'p6-browser-e2e-v1',
    generated_at: new Date().toISOString(),
    platform: process.platform,
    available: true,
    driver: driver.name,
    checks,
    ok: checks.every((item) => item.pass),
    note: 'Local mock application only; no production system was contacted.',
  };
  const out = path.join(here, `browser-e2e-${process.platform}.json`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

await main();