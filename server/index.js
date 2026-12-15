import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHistory, TIMEFRAMES } from './history.js';
import { createFundingService } from './service.js';
import { EXCHANGES } from './exchanges/index.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 5173;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

const ALLOWED = {
  timeframe: new Set(['live', ...Object.keys(TIMEFRAMES)]),
  sortBy: new Set(['apr', 'symbol', 'venues']),
  sortOrder: new Set(['asc', 'desc']),
};

const history = createHistory(join(ROOT, 'data', 'history.json'));
const service = createFundingService(history);

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parseQuery(searchParams) {
  const params = {};
  for (const [key, allowed] of Object.entries(ALLOWED)) {
    const value = searchParams.get(key);
    if (value == null) continue;
    if (!allowed.has(value)) throw new Error(`Invalid ${key}: expected one of ${[...allowed].join(', ')}`);
    params[key] = value;
  }
  return params;
}

async function serveStatic(pathname, res) {
  const safePath = normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(PUBLIC_DIR, safePath === '/' || safePath === '\\' ? 'index.html' : safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { success: false, error: 'Forbidden' });
  try {
    const body = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    // SPA fallback: unknown paths render the app shell.
    const shell = await readFile(join(PUBLIC_DIR, 'index.html'));
    res.writeHead(200, { 'content-type': MIME['.html'] });
    res.end(shell);
  }
}

const server = createServer(async (req, res) => {
  let url = { pathname: '?' };
  try {
    // base fija: un Host malformado o una ruta '//' no deben tumbar el proceso (rechazo sin capturar en un listener async)
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(res, 400, { success: false, error: 'Invalid request URL' });
    }
    if (req.method !== 'GET') return sendJson(res, 405, { success: false, error: 'Method not allowed' });
    if (url.pathname === '/api/v1/funding-explorer') {
      return sendJson(res, 200, { success: true, data: service.query(parseQuery(url.searchParams)) });
    }
    if (url.pathname === '/api/v1/exchanges') {
      const data = EXCHANGES.map(({ id, name, kind, trade }) => ({ id, name, kind, tradeUrlTemplate: trade('{SYMBOL}') }));
      return sendJson(res, 200, { success: true, data });
    }
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { success: false, error: 'Not found' });
    return serveStatic(url.pathname, res);
  } catch (err) {
    const isInput = err.message.startsWith('Invalid ');
    if (!isInput) console.error(`[http] ${req.method} ${url.pathname}: ${err.stack}`);
    return sendJson(res, isInput ? 400 : 500, { success: false, error: isInput ? err.message : 'Internal error' });
  }
});

await history.load();
await service.start();
server.listen(PORT, '127.0.0.1', () => {
  console.info(`FundingScope running at http://localhost:${PORT}`);
});
