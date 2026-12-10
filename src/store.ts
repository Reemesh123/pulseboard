import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type CheckStatus = 'UP' | 'DOWN';
export type TargetStatus = CheckStatus | 'UNKNOWN';

export interface Target {
  id: string;
  name: string;
  url: string;
  timeoutMs: number;
  retries: number;
  createdAt: string;
  status: TargetStatus;
  lastCheckedAt: string | null;
  lastLatencyMs: number | null;
}

export type NewTarget = Pick<Target, 'name' | 'url' | 'timeoutMs' | 'retries'>;

export interface CheckResult {
  checkedAt: string;
  status: CheckStatus;
  latencyMs: number;
  statusCode: number | null;
  error: string | null;
  attempts: number;
}

export interface CheckRecord extends CheckResult {
  targetId: string;
}

export interface Incident {
  id: string;
  targetId: string;
  startedAt: string;
  resolvedAt: string | null;
  reason: string | null;
}

export interface Database {
  targets: Target[];
  checks: CheckRecord[];
  incidents: Incident[];
}

export interface TargetStats {
  id: string;
  name: string;
  url: string;
  status: TargetStatus;
  checks: number;
  uptimePct: number | null;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  lastCheckedAt: string | null;
  openIncident: boolean;
}

export interface Stats {
  totals: {
    targets: number;
    up: number;
    down: number;
    unknown: number;
    openIncidents: number;
  };
  targets: TargetStats[];
  recentIncidents: Incident[];
}

export interface StoreOptions {
  /** Max check records kept per target. */
  historyLimit?: number;
}

const DEFAULT_HISTORY_LIMIT = 1000;

const round2 = (n: number): number => Math.round(n * 100) / 100;

function emptyDatabase(): Database {
  return { targets: [], checks: [], incidents: [] };
}

function normalize(raw: unknown): Database {
  const data = (raw ?? {}) as Partial<Database>;
  return {
    targets: data.targets ?? [],
    checks: data.checks ?? [],
    incidents: data.incidents ?? [],
  };
}

function trimHistory(db: Database, targetId: string, limit: number): void {
  const own = db.checks.filter((c) => c.targetId === targetId);
  if (own.length <= limit) return;
  const stale = new Set(own.slice(0, own.length - limit));
  db.checks = db.checks.filter((c) => !stale.has(c));
}

export function computeStats(db: Database): Stats {
  const targets = db.targets.map((t): TargetStats => {
    const checks = db.checks.filter((c) => c.targetId === t.id);
    const upCount = checks.filter((c) => c.status === 'UP').length;
    const latencies = checks
      .filter((c) => c.status === 'UP')
      .map((c) => c.latencyMs)
      .sort((a, b) => a - b);
    const sum = latencies.reduce((acc, n) => acc + n, 0);

    return {
      id: t.id,
      name: t.name,
      url: t.url,
      status: t.status,
      checks: checks.length,
      uptimePct: checks.length ? round2((upCount / checks.length) * 100) : null,
      avgLatencyMs: latencies.length ? round2(sum / latencies.length) : null,
      p95LatencyMs: latencies.length
        ? latencies[Math.ceil(latencies.length * 0.95) - 1]
        : null,
      minLatencyMs: latencies.length ? latencies[0] : null,
      maxLatencyMs: latencies.length ? latencies[latencies.length - 1] : null,
      lastCheckedAt: t.lastCheckedAt,
      openIncident: db.incidents.some(
        (i) => i.targetId === t.id && i.resolvedAt === null,
      ),
    };
  });

  return {
    totals: {
      targets: db.targets.length,
      up: db.targets.filter((t) => t.status === 'UP').length,
      down: db.targets.filter((t) => t.status === 'DOWN').length,
      unknown: db.targets.filter((t) => t.status === 'UNKNOWN').length,
      openIncidents: db.incidents.filter((i) => i.resolvedAt === null).length,
    },
    targets,
    recentIncidents: [...db.incidents].reverse().slice(0, 20),
  };
}

/**
 * JSON-file store. All mutations run through a promise queue so concurrent
 * callers never interleave, and files are replaced atomically via rename.
 */
export class Store {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly file: string,
    private readonly data: Database,
    private readonly historyLimit: number,
  ) {}

  static async open(file: string, options: StoreOptions = {}): Promise<Store> {
    let data = emptyDatabase();
    try {
      data = normalize(JSON.parse(await readFile(file, 'utf8')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return new Store(file, data, options.historyLimit ?? DEFAULT_HISTORY_LIMIT);
  }

  snapshot(): Database {
    return structuredClone(this.data);
  }

  listTargets(): Target[] {
    return structuredClone(this.data.targets);
  }

  getTarget(id: string): Target | undefined {
    const target = this.data.targets.find((t) => t.id === id);
    return target ? structuredClone(target) : undefined;
  }

  getStats(): Stats {
    return computeStats(this.data);
  }

  addTarget(input: NewTarget): Promise<Target> {
    return this.mutate((db) => {
      const target: Target = {
        id: randomUUID(),
        ...input,
        createdAt: new Date().toISOString(),
        status: 'UNKNOWN',
        lastCheckedAt: null,
        lastLatencyMs: null,
      };
      db.targets.push(target);
      return structuredClone(target);
    });
  }

  removeTarget(id: string): Promise<boolean> {
    return this.mutate((db) => {
      const before = db.targets.length;
      db.targets = db.targets.filter((t) => t.id !== id);
      if (db.targets.length === before) return false;
      db.checks = db.checks.filter((c) => c.targetId !== id);
      db.incidents = db.incidents.filter((i) => i.targetId !== id);
      return true;
    });
  }

  /** Stores a check, updates the target, and opens/resolves incidents. */
  recordCheck(
    targetId: string,
    result: CheckResult,
  ): Promise<{ previousStatus: TargetStatus } | null> {
    return this.mutate((db) => {
      const target = db.targets.find((t) => t.id === targetId);
      if (!target) return null;

      const previousStatus = target.status;
      target.status = result.status;
      target.lastCheckedAt = result.checkedAt;
      target.lastLatencyMs = result.latencyMs;

      db.checks.push({ targetId, ...result });
      trimHistory(db, targetId, this.historyLimit);

      const open = db.incidents.find(
        (i) => i.targetId === targetId && i.resolvedAt === null,
      );
      if (result.status === 'DOWN' && !open) {
        db.incidents.push({
          id: randomUUID(),
          targetId,
          startedAt: result.checkedAt,
          resolvedAt: null,
          reason: result.error,
        });
      } else if (result.status === 'UP' && open) {
        open.resolvedAt = result.checkedAt;
      }

      return { previousStatus };
    });
  }

  private mutate<T>(fn: (db: Database) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const result = fn(this.data);
      await this.persist();
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2));
    await rename(tmp, this.file);
  }
}