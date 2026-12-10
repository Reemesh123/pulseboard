import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { checkTarget, detectTransition, isOutage, runCheck } from '../src/monitor.js';
import { Store, type CheckResult } from '../src/store.js';

let server: http.Server;
let baseUrl: string;
let tmpDir: string;
let fileCounter = 0;
let toggleHealthy = true;
const hits = new Map<string, number>();

before(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), 'pulseboard-'));

  server = http.createServer((req, res) => {
    const route = req.url ?? '/';
    const count = (hits.get(route) ?? 0) + 1;
    hits.set(route, count);

    switch (route) {
      case '/ok':
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
        break;
      case '/slow':
        setTimeout(() => res.writeHead(200).end('slow'), 150);
        break;
      case '/error':
        res.writeHead(500).end('boom');
        break;
      case '/flaky':
        res.writeHead(count <= 2 ? 503 : 200).end();
        break;
      case '/toggle':
        res.writeHead(toggleHealthy ? 200 : 503).end();
        break;
      case '/hang':
        break;
      default:
        res.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  hits.clear();
  toggleHealthy = true;
});

const freshFile = (): string => path.join(tmpDir, `db-${++fileCounter}.json`);

const syntheticResult = (status: 'UP' | 'DOWN', latencyMs = 10): CheckResult => ({
  checkedAt: new Date().toISOString(),
  status,
  latencyMs,
  statusCode: status === 'UP' ? 200 : 500,
  error: status === 'UP' ? null : 'HTTP 500',
  attempts: 1,
});

describe('runCheck', () => {
  it('reports a healthy endpoint as UP', async () => {
    const result = await runCheck(`${baseUrl}/ok`, { timeoutMs: 1000, retries: 0 });
    assert.equal(result.status, 'UP');
    assert.equal(result.statusCode, 200);
    assert.equal(result.error, null);
    assert.equal(result.attempts, 1);
    assert.ok(result.latencyMs >= 0);
  });

  it('reports an HTTP 500 as DOWN and retries the configured number of times', async () => {
    const result = await runCheck(`${baseUrl}/error`, {
      timeoutMs: 1000,
      retries: 2,
      retryDelayMs: 5,
    });
    assert.equal(result.status, 'DOWN');
    assert.equal(result.statusCode, 500);
    assert.equal(result.error, 'HTTP 500');
    assert.equal(result.attempts, 3);
    assert.equal(hits.get('/error'), 3);
  });

  it('recovers within the retry budget for a flaky endpoint', async () => {
    const result = await runCheck(`${baseUrl}/flaky`, {
      timeoutMs: 1000,
      retries: 2,
      retryDelayMs: 5,
    });
    assert.equal(result.status, 'UP');
    assert.equal(result.attempts, 3);
  });

  it('does not retry when retries is 0', async () => {
    await runCheck(`${baseUrl}/error`, { timeoutMs: 1000, retries: 0 });
    assert.equal(hits.get('/error'), 1);
  });

  it('times out on an endpoint that never responds', async () => {
    const started = performance.now();
    const result = await runCheck(`${baseUrl}/hang`, { timeoutMs: 200, retries: 0 });
    const elapsed = performance.now() - started;

    assert.equal(result.status, 'DOWN');
    assert.match(result.error ?? '', /timed out after 200ms/);
    assert.ok(elapsed >= 180 && elapsed < 1500, `unexpected elapsed time ${elapsed}`);
  });

  it('reports connection failures as DOWN without a status code', async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));

    const result = await runCheck(`http://127.0.0.1:${port}/`, { timeoutMs: 500, retries: 0 });
    assert.equal(result.status, 'DOWN');
    assert.equal(result.statusCode, null);
    assert.ok(result.error);
  });

  it('rejects invalid and unsupported URLs without throwing', async () => {
    const invalid = await runCheck('not a url', { timeoutMs: 500, retries: 0 });
    assert.equal(invalid.status, 'DOWN');
    assert.equal(invalid.error, 'invalid URL');

    const ftp = await runCheck('ftp://example.com', { timeoutMs: 500, retries: 0 });
    assert.equal(ftp.status, 'DOWN');
    assert.match(ftp.error ?? '', /unsupported protocol/);
  });
});

describe('latency tracking', () => {
  it('measures response time including server-side delay', async () => {
    const slow = await runCheck(`${baseUrl}/slow`, { timeoutMs: 2000, retries: 0 });
    assert.equal(slow.status, 'UP');
    assert.ok(slow.latencyMs >= 140, `expected >= 140ms, got ${slow.latencyMs}`);
    assert.ok(slow.latencyMs < 1500);

    const fast = await runCheck(`${baseUrl}/ok`, { timeoutMs: 2000, retries: 0 });
    assert.ok(fast.latencyMs < slow.latencyMs);
  });

  it('aggregates latency metrics in stats', async () => {
    const store = await Store.open(freshFile());
    const target = await store.addTarget({
      name: 'slow',
      url: `${baseUrl}/slow`,
      timeoutMs: 2000,
      retries: 0,
    });

    for (let i = 0; i < 3; i++) await checkTarget(store, target);

    const [stats] = store.getStats().targets;
    assert.equal(stats.checks, 3);
    assert.equal(stats.uptimePct, 100);
    assert.ok((stats.avgLatencyMs ?? 0) >= 140);
    assert.ok((stats.minLatencyMs ?? 0) <= (stats.avgLatencyMs ?? 0));
    assert.ok((stats.maxLatencyMs ?? 0) >= (stats.p95LatencyMs ?? Infinity));
  });
});

describe('status transitions', () => {
  it('detects UP -> DOWN and DOWN -> UP', () => {
    const down = detectTransition('UP', 'DOWN');
    assert.deepEqual(down, { from: 'UP', to: 'DOWN' });
    assert.equal(isOutage(down), true);

    const up = detectTransition('DOWN', 'UP');
    assert.deepEqual(up, { from: 'DOWN', to: 'UP' });
    assert.equal(isOutage(up), false);
  });

  it('returns null when status is unchanged', () => {
    assert.equal(detectTransition('UP', 'UP'), null);
    assert.equal(detectTransition('DOWN', 'DOWN'), null);
    assert.equal(isOutage(null), false);
  });

  it('opens and resolves an incident across real checks', async () => {
    const store = await Store.open(freshFile());
    const target = await store.addTarget({
      name: 'toggle',
      url: `${baseUrl}/toggle`,
      timeoutMs: 1000,
      retries: 0,
    });

    const first = await checkTarget(store, target);
    assert.deepEqual(first?.transition, { from: 'UNKNOWN', to: 'UP' });

    toggleHealthy = false;
    const outage = await checkTarget(store, target);
    assert.equal(isOutage(outage?.transition ?? null), true);
    assert.equal(store.snapshot().incidents.length, 1);
    assert.equal(store.snapshot().incidents[0].resolvedAt, null);

    const stillDown = await checkTarget(store, target);
    assert.equal(stillDown?.transition, null);
    assert.equal(store.snapshot().incidents.length, 1);

    toggleHealthy = true;
    const recovery = await checkTarget(store, target);
    assert.deepEqual(recovery?.transition, { from: 'DOWN', to: 'UP' });

    const [incident] = store.snapshot().incidents;
    assert.ok(incident.resolvedAt);
    assert.equal(incident.reason, 'HTTP 503');
    assert.equal(store.getStats().totals.openIncidents, 0);
    assert.equal(store.getStats().targets[0].uptimePct, 50);
  });
});

describe('store', () => {
  it('persists targets, checks, and incidents across reopen', async () => {
    const file = freshFile();
    const store = await Store.open(file);
    const target = await store.addTarget({
      name: 'api',
      url: `${baseUrl}/toggle`,
      timeoutMs: 1000,
      retries: 0,
    });

    await checkTarget(store, target);
    toggleHealthy = false;
    await checkTarget(store, target);

    const reopened = await Store.open(file);
    assert.deepEqual(reopened.snapshot(), store.snapshot());
    assert.equal(reopened.listTargets()[0].status, 'DOWN');
    assert.equal(reopened.snapshot().checks.length, 2);
    assert.equal(reopened.snapshot().incidents.length, 1);
  });

  it('starts empty when the file does not exist', async () => {
    const store = await Store.open(freshFile());
    assert.deepEqual(store.snapshot(), { targets: [], checks: [], incidents: [] });
  });

  it('serializes concurrent writes without losing data', async () => {
    const file = freshFile();
    const store = await Store.open(file);

    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        store.addTarget({ name: `t${i}`, url: `${baseUrl}/ok`, timeoutMs: 1000, retries: 0 }),
      ),
    );

    const reopened = await Store.open(file);
    const targets = reopened.listTargets();
    assert.equal(targets.length, 25);
    assert.equal(new Set(targets.map((t) => t.id)).size, 25);
  });

  it('trims check history to the configured limit', async () => {
    const store = await Store.open(freshFile(), { historyLimit: 5 });
    const target = await store.addTarget({
      name: 'bounded',
      url: `${baseUrl}/ok`,
      timeoutMs: 1000,
      retries: 0,
    });

    for (let i = 0; i < 12; i++) {
      await store.recordCheck(target.id, syntheticResult('UP', i));
    }

    const checks = store.snapshot().checks;
    assert.equal(checks.length, 5);
    assert.deepEqual(
      checks.map((c) => c.latencyMs),
      [7, 8, 9, 10, 11],
    );
  });

  it('removes a target together with its history and incidents', async () => {
    const store = await Store.open(freshFile());
    const target = await store.addTarget({
      name: 'doomed',
      url: `${baseUrl}/error`,
      timeoutMs: 1000,
      retries: 0,
    });
    await store.recordCheck(target.id, syntheticResult('DOWN'));

    assert.equal(await store.removeTarget(target.id), true);
    assert.deepEqual(store.snapshot(), { targets: [], checks: [], incidents: [] });
    assert.equal(await store.removeTarget(target.id), false);
  });

  it('ignores results for targets that no longer exist', async () => {
    const store = await Store.open(freshFile());
    assert.equal(await store.recordCheck('missing', syntheticResult('UP')), null);
    assert.equal(store.snapshot().checks.length, 0);
  });
});