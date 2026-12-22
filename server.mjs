// Local relay: browser WS -> gateway WS, injecting Authorization server-side.
// The gateway key never reaches the browser.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const GATEWAY = (process.env.JINGYUAN_GATEWAY || 'https://gateway.jingyuan.ai').replace(/\/+$/, '');
const KEY = process.env.JINGYUAN_API_KEY;
const MAX_SESSION_MS = Number(process.env.MAX_SESSION_MS || 15 * 60 * 1000);

if (!KEY) {
  console.error('[fatal] JINGYUAN_API_KEY is not set');
  process.exit(1);
}

const ALLOWED_MODELS = new Set([
  'qwen3.8-livetranslate-flash-realtime',
  'qwen3.5-livetranslate-flash-realtime',
]);
const DEFAULT_MODEL = 'qwen3.8-livetranslate-flash-realtime';
const WS_BASE = GATEWAY.replace(/^http/, 'ws');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, gateway: GATEWAY, defaultModel: DEFAULT_MODEL, models: [...ALLOWED_MODELS] }));
    return;
  }

  // Static files, confined to public/
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(__dirname, 'public', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const model = url.searchParams.get('model') || DEFAULT_MODEL;
  if (!ALLOWED_MODELS.has(model)) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => bridge(client, model, url.searchParams));
});

function bridge(client, model, params) {
  const started = Date.now();
  const qs = new URLSearchParams({ model });
  for (const k of ['token', 'api_key']) if (params.get(k)) qs.set(k, params.get(k));
  const upstreamUrl = `${WS_BASE}/v1/realtime?${qs}`;

  const upstream = new WebSocket(upstreamUrl, {
    headers: { Authorization: `Bearer ${KEY}` },
    perMessageDeflate: false,
    handshakeTimeout: 20000,
  });

  let open = false;
  let closed = false;
  const pending = [];
  const stats = { framesUp: 0, framesDown: 0, bytesUp: 0, bytesDown: 0, usage: [], errors: [] };

  const closeBoth = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    clearTimeout(maxTimer);
    clearInterval(keepalive);
    try { client.close(code, reason); } catch {}
    try { upstream.close(); } catch {}
  };

  const report = (why) => {
    const audioIn = stats.usage.reduce((a, u) => a + (u?.input_tokens_details?.audio_tokens ?? 0), 0);
    const audioOut = stats.usage.reduce((a, u) => a + (u?.output_tokens_details?.audio_tokens ?? 0), 0);
    const textIn = stats.usage.reduce((a, u) => a + (u?.input_tokens ?? 0), 0);
    const textOut = stats.usage.reduce((a, u) => a + (u?.output_tokens ?? 0), 0);
    console.log(JSON.stringify({
      ev: 'session.end', why, model, durMs: Date.now() - started,
      framesUp: stats.framesUp, framesDown: stats.framesDown,
      kbUp: +(stats.bytesUp / 1024).toFixed(1), kbDown: +(stats.bytesDown / 1024).toFixed(1),
      responses: stats.usage.length, audioInTokens: audioIn, audioOutTokens: audioOut,
      inTokens: textIn, outTokens: textOut, errors: stats.errors.slice(-3),
    }));
  };

  client.on('message', (data, isBinary) => {
    if (closed) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    stats.framesUp++;
    stats.bytesUp += buf.length;
    if (open && upstream.readyState === WebSocket.OPEN) upstream.send(buf, { binary: isBinary });
    else pending.push([buf, isBinary]);
  });

  upstream.on('open', () => {
    open = true;
    for (const [b, bin] of pending.splice(0)) upstream.send(b, { binary: bin });
  });

  upstream.on('message', (data, isBinary) => {
    if (closed) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    stats.framesDown++;
    stats.bytesDown += buf.length;
    if (!isBinary) {
      try {
        const j = JSON.parse(buf.toString('utf8'));
        if (j.type === 'response.done' && j.response?.usage) stats.usage.push(j.response.usage);
        else if (j.type === 'error') stats.errors.push(j.error);
      } catch {}
    }
    if (client.readyState === WebSocket.OPEN) client.send(buf, { binary: isBinary });
  });

  upstream.on('close', (code, reason) => {
    console.log(`[upstream close] code=${code} reason=${reason?.toString() || ''}`);
    report('upstream-close');
    closeBoth(1000);
  });
  upstream.on('error', (e) => {
    console.error('[upstream error]', e.message);
    stats.errors.push({ message: e.message });
    report('upstream-error');
    closeBoth(1011, 'upstream error');
  });

  client.on('close', () => { report('client-close'); closed = true; try { upstream.close(); } catch {} });
  client.on('error', () => closeBoth(1011));

  // Idle-safe keepalive: silent stretches are normal in a live session.
  const keepalive = setInterval(() => {
    try { if (upstream.readyState === WebSocket.OPEN) upstream.ping(); } catch {}
    try { if (client.readyState === WebSocket.OPEN) client.ping(); } catch {}
  }, 25000);

  const maxTimer = setTimeout(() => closeBoth(1000, 'max session'), MAX_SESSION_MS);
}

server.listen(PORT, () => {
  console.log(`live-translator relay on http://localhost:${PORT}`);
  console.log(`  upstream: ${WS_BASE}/v1/realtime`);
  console.log(`  models:   ${[...ALLOWED_MODELS].join(', ')}`);
});
