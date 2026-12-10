import http from 'node:http';
import https from 'node:https';
import type { CheckResult, CheckStatus, Store, Target, TargetStatus } from './store.js';

export interface CheckOptions {
  timeoutMs: number;
  retries: number;
  retryDelayMs?: number;
}

export interface Transition {
  from: TargetStatus;
  to: CheckStatus;
}

export interface CheckOutcome {
  targetId: string;
  name: string;
  result: CheckResult;
  transition: Transition | null;
}

interface Attempt {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  latencyMs: number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const round2 = (n: number): number => Math.round(n * 100) / 100;

function describeError(err: Error): string {
  return err.message || (err as NodeJS.ErrnoException).code || 'request failed';
}

function attempt(url: URL, timeoutMs: number): Promise<Attempt> {
  return new Promise((resolve) => {
    const client = url.protocol === 'https:' ? https : http;
    const started = performance.now();
    let settled = false;
    let timedOut = false;

    const done = (ok: boolean, statusCode: number | null, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok,
        statusCode,
        error: ok ? null : timedOut ? `timed out after ${timeoutMs}ms` : error,
        latencyMs: round2(performance.now() - started),
      });
    };

    const req = client.request(
      url,
      { method: 'GET', headers: { 'user-agent': 'pulseboard/0.1' } },
      (res) => {
        const code = res.statusCode ?? 0;
        res.resume();
        res.on('end', () =>
          done(code >= 200 && code < 400, code, code >= 400 ? `HTTP ${code}` : null),
        );
        res.on('error', (err) => done(false, code, describeError(err)));
        res.on('close', () => done(false, code, 'connection closed early'));
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
    }, timeoutMs);

    req.on('error', (err) => done(false, null, describeError(err)));
    req.end();
  });
}

function failure(error: string): CheckResult {
  return {
    checkedAt: new Date().toISOString(),
    status: 'DOWN',
    latencyMs: 0,
    statusCode: null,
    error,
    attempts: 0,
  };
}

/** Runs a health check, retrying failed attempts. Never throws. */
export async function runCheck(rawUrl: string, options: CheckOptions): Promise<CheckResult> {
  const { timeoutMs, retries, retryDelayMs = 250 } = options;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return failure('invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return failure(`unsupported protocol ${url.protocol}`);
  }

  let result = await attempt(url, timeoutMs);
  let attempts = 1;
  while (!result.ok && attempts <= retries) {
    await sleep(retryDelayMs);
    result = await attempt(url, timeoutMs);
    attempts++;
  }

  return {
    checkedAt: new Date().toISOString(),
    status: result.ok ? 'UP' : 'DOWN',
    latencyMs: result.latencyMs,
    statusCode: result.statusCode,
    error: result.error,
    attempts,
  };
}

export function detectTransition(from: TargetStatus, to: CheckStatus): Transition | null {
  return from === to ? null : { from, to };
}

export function isOutage(transition: Transition | null): boolean {
  return transition?.from === 'UP' && transition.to === 'DOWN';
}

/** Checks one target and persists the result. Returns null if the target was removed mid-check. */
export async function checkTarget(
  store: Store,
  target: Target,
  retryDelayMs?: number,
): Promise<CheckOutcome | null> {
  const result = await runCheck(target.url, {
    timeoutMs: target.timeoutMs,
    retries: target.retries,
    retryDelayMs,
  });

  const recorded = await store.recordCheck(target.id, result);
  if (!recorded) return null;

  return {
    targetId: target.id,
    name: target.name,
    result,
    transition: detectTransition(recorded.previousStatus, result.status),
  };
}

export async function checkAll(store: Store): Promise<CheckOutcome[]> {
  const outcomes = await Promise.all(store.listTargets().map((t) => checkTarget(store, t)));
  return outcomes.filter((o): o is CheckOutcome => o !== null);
}

/** Runs checkAll on an interval, skipping a tick if the previous one is still running. */
export function startScheduler(
  store: Store,
  intervalMs: number,
  onTransition?: (outcome: CheckOutcome) => void,
): () => void {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (const outcome of await checkAll(store)) {
        if (outcome.transition) onTransition?.(outcome);
      }
    } catch (err) {
      console.error('scheduled check failed:', err);
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  return () => clearInterval(timer);
}