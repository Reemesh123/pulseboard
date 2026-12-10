import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkAll, checkTarget, isOutage, startScheduler } from './monitor.js';
import { Store, type NewTarget } from './store.js';

const MAX_BODY_BYTES = 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Context {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  store: Store;
  url: URL;
}

interface Route {
  method: string;
  pattern: RegExp;
  handler: (ctx: Context, match: RegExpExecArray) => Promise<void> | void;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function intInRange(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseNewTarget(body: unknown): NewTarget {
  if (typeof body !== 'object' || body === null) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  const { name, url, timeoutMs, retries } = body as Record<string, unknown>;

  if (typeof url !== 'string') throw new HttpError(400, 'url is required');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'url is not valid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'url must use http or https');
  }

  return {
    name: typeof name === 'string' && name.trim() ? name.trim() : parsed.hostname,
    url: parsed.toString(),
    timeoutMs: intInRange(timeoutMs, 5000, 100, 60_000, 'timeoutMs'),
    retries: intInRange(retries, 1, 0, 5, 'retries'),
  };
}

const routes: Route[] = [
  {
    method: 'GET',
    pattern: /^\/api\/targets$/,
    handler: ({ res, store }) => sendJson(res, 200, store.listTargets()),
  },
  {
    method: 'POST',
    pattern: /^\/api\/targets$/,
    handler: async ({ req, res, store }) => {
      const input = parseNewTarget(await readJson(req));
      const target = await store.addTarget(input);
      void checkTarget(store, target).catch((err) => console.error('initial check failed:', err));
      sendJson(res, 201, target);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/targets\/([^/]+)$/,
    handler: async ({ res, store }, match) => {
      const removed = await store.removeTarget(decodeURIComponent(match[1]));
      if (!removed) throw new HttpError(404, 'target not found');
      res.writeHead(204).end();
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/check-now$/,
    handler: async ({ res, store, url }) => {
      const id = url.searchParams.get('id');
      let results;
      if (id) {
        const target = store.getTarget(id);
        if (!target) throw new HttpError(404, 'target not found');
        const outcome = await checkTarget(store, target);
        results = outcome ? [outcome] : [];
      } else {
        results = await checkAll(store);
      }
      sendJson(res, 200, { checked: results.length, results });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/stats$/,
    handler: ({ res, store }) => sendJson(res, 200, store.getStats()),
  },
];

async function handleApi(ctx: Context): Promise<void> {
  const method = ctx.req.method ?? 'GET';
  let pathMatched = false;

  for (const route of routes) {
    const match = route.pattern.exec(ctx.url.pathname);
    if (!match) continue;
    pathMatched = true;
    if (route.method === method) {
      await route.handler(ctx, match);
      return;
    }
  }

  throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'method not allowed' : 'not found');
}

async function serveStatic(
  root: string,
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const notFound = () => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  };

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method not allowed');
  }

  let relative: string;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'bad request path');
  }
  if (relative.includes('\0')) throw new HttpError(400, 'bad request path');

  let filePath = path.join(root, relative);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) return notFound();

  try {
    if ((await stat(filePath)).isDirectory()) filePath = path.join(filePath, 'index.html');
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    notFound();
  }
}

async function publicDirExists(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export function createApiServer(store: Store, publicDir: string): http.Server {
  const root = path.resolve(publicDir);

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (url.pathname.startsWith('/api/')) {
        await handleApi({ req, res, store, url });
      } else if (await publicDirExists(root)) {
        await serveStatic(root, url.pathname, req, res);
      } else {
        throw new HttpError(404, 'not found');
      }
    } catch (err) {
      if (res.headersSent) {
        res.end();
      } else if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error(err);
        sendJson(res, 500, { error: 'internal server error' });
      }
    }
  });
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const dataFile = path.resolve(process.env.PULSEBOARD_DATA ?? 'data/pulseboard.json');
  const intervalMs = Number(process.env.CHECK_INTERVAL_MS ?? 30_000);
  const publicDir = path.resolve('public');

  const store = await Store.open(dataFile);
  const server = createApiServer(store, publicDir);

  const stopScheduler = startScheduler(store, intervalMs, (outcome) => {
    const { name, transition, result } = outcome;
    if (!transition) return;
    const label = isOutage(transition) ? 'went DOWN' : `${transition.from} -> ${transition.to}`;
    const detail = result.error ? ` (${result.error})` : '';
    console.log(`[${result.checkedAt}] ${name} ${label}${detail}`);
  });

  const shutdown = () => {
    stopScheduler();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(port, '0.0.0.0', () => {
    console.log(`pulseboard listening on http://localhost:${port}`);
    console.log(`data: ${dataFile} | interval: ${intervalMs}ms`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}