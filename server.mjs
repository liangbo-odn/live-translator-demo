// Local relay with two engines behind one event protocol:
//   engine=qwen  -> transparent WS proxy to the gateway realtime API (Authorization injected)
//   engine=local -> VAD + local Whisper ASR + qwen-mt-lite MT, adapted to the same events
// The gateway key never reaches the browser.
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { LocalEngine } from './lib/local-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const expandHome = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const PORT = Number(process.env.PORT || 8787);
const GATEWAY = (process.env.JINGYUAN_GATEWAY || 'https://gateway.jingyuan.ai').replace(/\/+$/, '');
const KEY = process.env.JINGYUAN_API_KEY;
const MAX_SESSION_MS = Number(process.env.MAX_SESSION_MS || 15 * 60 * 1000);

// local engine needs a python that has mlx-whisper installed
// default lives outside /tmp so it survives reboots and tmp reapers
const PYTHON = expandHome(process.env.WHISPER_PYTHON || '~/.venvs/asr/bin/python3');
const WHISPER_WORKER = path.join(__dirname, 'lib', 'whisper_worker.py');
const MT_MODEL = process.env.MT_MODEL || 'qwen-mt-lite';
const TTS_VOICE = process.env.TTS_VOICE || 'Samantha';

if (!KEY) {
  console.error('[fatal] JINGYUAN_API_KEY is not set');
  process.exit(1);
}

const ALLOWED_MODELS = new Set([
  'qwen3.8-livetranslate-flash-realtime',
  'qwen3.5-livetranslate-flash-realtime',
]);
const DEFAULT_MODEL = 'qwen3.8-livetranslate-flash-realtime';
const ENGINES = new Set(['qwen', 'local']);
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
    res.end(JSON.stringify({
      ok: true,
      gateway: GATEWAY,
      defaultModel: DEFAULT_MODEL,
      models: [...ALLOWED_MODELS],
      engines: [...ENGINES],
      local: { python: PYTHON, mtModel: MT_MODEL, whisper: path.relative(__dirname, WHISPER_WORKER) },
    }));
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
  const engine = url.searchParams.get('engine') || 'qwen';
  if (!ENGINES.has(engine)) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  if (engine === 'local') {
    if (!fs.existsSync(PYTHON) || !fs.existsSync(WHISPER_WORKER)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => bridgeLocal(client, url.searchParams));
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

// Local engine: browser sends the same input_audio_buffer.append frames, but they
// are consumed by the local VAD/ASR/MT pipeline instead of being forwarded.
function bridgeLocal(client, params) {
  const target = params.get('target') || 'en';
  const silenceMs = Number(params.get('silence') || 600);
  const speak = params.get('speak') !== '0';
  const sourceLang = params.get('src') || '';
  // rolling drafts: cheap ASR+MT on the in-progress sentence to cut first-text latency
  const draft = params.get('draft') !== '0';
  const draftMs = Number(params.get('draftMs') || 1200);
  const draftMinMs = Number(params.get('draftMinMs') || 800);

  const engine = new LocalEngine({
    pythonPath: PYTHON,
    workerScript: WHISPER_WORKER,
    whisperModel: process.env.WHISPER_MODEL || 'mlx-community/whisper-large-v3-turbo',
    mtModel: MT_MODEL,
    targetLang: target,
    sourceLang,
    voice: TTS_VOICE,
    silenceMs,
    speak,
    draft,
    draftMs,
    draftMinMs,
    apiKey: KEY,
    gateway: GATEWAY,
  });

  const started = Date.now();
  let firstEventSent = false;

  const send = (ev) => {
    if (client.readyState !== WebSocket.OPEN) return;
    client.send(JSON.stringify(ev));
    if (!firstEventSent && ev.type === 'session.updated') firstEventSent = true;
  };

  engine.on('event', send);

  let ready = false;
  const pending = [];

  engine.start().then(() => {
    ready = true;
    for (const b of pending.splice(0)) engine.pushAudio(b);
  }).catch((e) => {
    send({ type: 'error', error: { type: 'engine_start', message: String(e.message || e) } });
    try { client.close(1011, 'engine start failed'); } catch {}
  });

  client.on('message', (data, isBinary) => {
    if (isBinary) return; // local engine takes JSON+base64 only, same as upstream
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (msg.type === 'input_audio_buffer.append' && msg.audio) {
      const buf = Buffer.from(msg.audio, 'base64');
      if (ready) engine.pushAudio(buf);
      else if (pending.length < 500) pending.push(buf);
    } else if (msg.type === 'session.finish') {
      // await the in-flight tail so the summary reflects the last segment
      engine.close().then(() => {
        const sum = engine.summary();
        console.log(JSON.stringify({
          ev: 'session.end', engine: 'local', why: 'finish', target,
          ...sum, errors: [],
        }));
        send({ type: 'session.finished', summary: sum });
        setTimeout(() => { try { client.close(1000); } catch {} }, 300);
      });
    }
  });

  client.on('close', () => {
    engine.close();
    console.log(JSON.stringify({ ev: 'session.end', engine: 'local', why: 'client-close', durMs: Date.now() - started }));
  });
  client.on('error', () => { try { engine.close(); } catch {} });

  const maxTimer = setTimeout(() => {
    engine.close();
    try { client.close(1000, 'max session'); } catch {}
  }, MAX_SESSION_MS);
  client.on('close', () => clearTimeout(maxTimer));
}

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
