// Real-time translation client.
// Protocol notes (verified against the gateway on qwen3.8/3.5 realtime):
//  - 3.8 uses session.output_modalities / session.audio.* ; 3.5 uses session.modalities / session.voice.
//  - 3.8 silently ignores 3.5 fields, so the payload must be built per model.
//  - translation and output_modalities must be sent together, else the server
//    rejects the session with "Invalid translation parameter".
//  - In audio mode the translated text arrives on response.audio_transcript.delta,
//    in text mode on response.text.delta. Both are handled.

const $ = (id) => document.getElementById(id);

// Pricing (CNY per 1M tokens, Bailian Beijing, verified from the official price page).
// The local engine only pays for MT text; the qwen engine pays for audio in/out.
const PRICE = {
  audioIn: 40,   // livetranslate audio input
  textIn: 100,   // livetranslate text input
  textOut: 100,  // livetranslate text output
  audioOut: 160, // livetranslate audio output
  mtLiteIn: 0.6, // qwen-mt-lite text input
  mtLiteOut: 1.6, // qwen-mt-lite text output
  asrAudioSec: 0, // local Whisper is free
};

const state = {
  ws: null,
  running: false,
  engine: 'qwen',
  model: 'qwen3.8-livetranslate-flash-realtime',
  t0: 0,
  firstAsr: null,
  firstText: null,
  firstAudio: null,
  firstFrameAt: null,
  segments: new Map(), // response_id -> {el, text, final}
  srcEls: new Map(),   // item_id -> element
  curSrcEl: null,
  audio: { ctx: null, node: null, gain: null },
  capture: { ctx: null, node: null, stream: null, worklet: null },
  upBytes: 0,
  downBytes: 0,
  speak: true,
  durTimer: null,
  stopping: false,
  // cost meter
  cost: { audioIn: 0, textIn: 0, textOut: 0, audioOut: 0, segs: 0, total: 0, audioSec: 0 },
};

// ---------- cost meter ----------
// qwen engine: usage deltas already arrive cumulative per response, so we add
// each response's own usage. livetranslate re-bills history audio every turn,
// which is exactly what the amplification ratio surfaces.
function addUsage(usage) {
  if (!usage) return;
  const aIn = usage.input_tokens_details?.audio_tokens ?? 0;
  const aOut = usage.output_tokens_details?.audio_tokens ?? 0;
  const tIn = (usage.input_tokens ?? 0) - aIn;
  const tOut = (usage.output_tokens ?? 0) - aOut;
  state.cost.audioIn += aIn;
  state.cost.audioOut += aOut;
  state.cost.textIn += Math.max(0, tIn);
  state.cost.textOut += Math.max(0, tOut);
  state.cost.segs += 1;
  renderCost();
}

function addLocalUsage(local, usage) {
  // local engine: no audio billing, only MT text tokens (per-response, not cumulative)
  state.cost.textIn += usage?.input_tokens ?? 0;
  state.cost.textOut += usage?.output_tokens ?? 0;
  state.cost.segs += 1;
  state.cost.audioSec += (local?.asrSec ?? 0);
  renderCost();
}

function renderCost() {
  const c = state.cost;
  let cost;
  if (state.engine === 'local') {
    cost = (c.textIn * PRICE.mtLiteIn + c.textOut * PRICE.mtLiteOut) / 1e6;
  } else {
    cost = (c.audioIn * PRICE.audioIn + c.textIn * PRICE.textIn
      + c.textOut * PRICE.textOut + c.audioOut * PRICE.audioOut) / 1e6;
  }
  c.total = cost;
  $('cAudio').textContent = c.audioIn.toLocaleString();
  $('cText').textContent = (c.textIn + c.textOut).toLocaleString();
  $('cCost').textContent = '¥' + cost.toFixed(4);
  $('cTotal').textContent = '¥' + cost.toFixed(4);
  $('cSeg').textContent = String(c.segs);
  // amplification: billed audio tokens vs the true audio duration (7.32 tok/s baseline)
  if (state.engine === 'qwen' && c.audioIn > 0) {
    const elapsed = Math.max(0.1, (now() - state.t0) / 1000);
    const trueTok = elapsed * 7.32;
    $('cAmp').textContent = (c.audioIn / trueTok).toFixed(2) + '×';
  } else {
    $('cAmp').textContent = state.engine === 'local' ? '1.00×' : '—';
  }
}

function resetCost() {
  state.cost = { audioIn: 0, textIn: 0, textOut: 0, audioOut: 0, segs: 0, total: 0, audioSec: 0 };
  renderCost();
}
const now = () => performance.now();
function fmtMs(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
function setMetric(id, v) { $(id).textContent = v; }
// diag: capture start relative to session t0, so "first transcript" latency can be
// split into capture time vs model time
function markCapture() { state.captureAt = now() - state.t0; }

// ---------- log helpers ----------
function logRaw(dir, obj) {
  const pre = $('rawLog');
  const line = `${dir} ${JSON.stringify(obj)}`;
  pre.textContent = (pre.textContent + line + '\n').slice(-20000);
  pre.scrollTop = pre.scrollHeight;
}

function newSourceEl(text = '') {
  const el = document.createElement('div');
  el.className = 'line line-src';
  el.textContent = text;
  $('srcLog').appendChild(el);
  $('srcLog').scrollTop = $('srcLog').scrollHeight;
  return el;
}

function ensureSegment(id) {
  if (id == null) id = '__current__';
  let seg = state.segments.get(id);
  if (!seg) {
    const el = document.createElement('div');
    el.className = 'line line-dst pending';
    el.innerHTML = '<span class="txt"></span><span class="caret"></span>';
    $('dstLog').appendChild(el);
    $('dstLog').scrollTop = $('dstLog').scrollHeight;
    seg = { el, txtEl: el.querySelector('.txt'), text: '', final: false };
    state.segments.set(id, seg);
  }
  return seg;
}

// 3.5's `stash` is a cumulative phrase that restarts when the server rewords
// its draft (e.g. "Hello" -> "Welcome to attend"). Treat a non-prefix value as
// a fresh draft for the same response instead of appending, otherwise the text
// repeats itself many times over.
function setOrAppendSegment(id, value) {
  if (id == null) id = state.lastResponseId;
  if (!value) return;
  let seg = state.segments.get(id);
  if (!seg || (value.startsWith(seg.text) === false && !seg.text.startsWith(value))) {
    // new draft: append a trailing marker to the previous draft, start fresh
    if (seg && seg.text.trim()) {
      seg.el.classList.remove('pending');
      const c = seg.el.querySelector('.caret');
      if (c) c.remove();
      state.segments.delete(id);
    } else if (seg) {
      state.segments.delete(id);
    }
    seg = ensureSegment(id);
  }
  seg.text = value;
  seg.txtEl.textContent = value;
  $('dstLog').scrollTop = $('dstLog').scrollHeight;
  if (state.firstText == null) {
    state.firstText = now() - state.t0;
    setMetric('mText', fmtMs(state.firstText));
  }
}

// Rolling draft from the local engine: REPLACE the row text in place.
// The draft is re-decoded when the sentence grows, so a stale draft must never
// be appended to (that would produce "Hello Hello everyone").
function replaceSegmentText(id, text, opts = {}) {
  const seg = ensureSegment(id);
  seg.text = text;
  seg.txtEl.textContent = text;
  $('dstLog').scrollTop = $('dstLog').scrollHeight;
  if (opts.draft) {
    if (!seg.el.classList.contains('draft')) seg.el.classList.add('draft');
  } else {
    seg.el.classList.remove('draft');
  }
  if (state.firstText == null && text.trim()) {
    state.firstText = now() - state.t0;
    setMetric('mText', fmtMs(state.firstText));
  }
}

function appendSegment(id, delta) {
  const seg = ensureSegment(id);
  seg.text += delta;
  seg.txtEl.textContent = seg.text;
  $('dstLog').scrollTop = $('dstLog').scrollHeight;
  if (state.firstText == null) {
    state.firstText = now() - state.t0;
    setMetric('mText', fmtMs(state.firstText));
  }
}

function finalizeSegment(id) {
  if (id == null) id = '__current__';
  const seg = state.segments.get(id);
  if (!seg) return;
  seg.final = true;
  seg.el.classList.remove('pending');
  seg.el.classList.remove('draft');
  const caret = seg.el.querySelector('.caret');
  if (caret) caret.remove();
  state.segments.delete(id);
}

// ---------- session payload ----------
function buildSession() {
  const target = $('target').value;
  const silence = Number($('silence').value) || 600;
  const wantAudio = state.speak;

  // translation + output_modalities must go together (verified behaviour).
  const outputModalities = wantAudio ? ['text', 'audio'] : ['text'];
  if (state.model.startsWith('qwen3.5')) {
    return {
      modalities: outputModalities,
      translation: { language: target },
      sample_rate: 16000,
      input_audio_format: 'pcm',
      output_audio_format: 'pcm',
      voice: 'Tina',
      turn_detection: { type: 'server_vad', silence_duration_ms: silence },
    };
  }

  return {
    output_modalities: outputModalities,
    translation: { language: target },
    audio: {
      input: {
        format: { type: 'pcm', sample_rate: 16000 },
        turn_detection: { type: 'server_vad', silence_duration_ms: silence },
      },
      output: {
        voice: 'Tina',
        format: { type: 'pcm', sample_rate: 24000 },
      },
    },
  };
}

// ---------- audio out ----------
async function initPlayback() {
  if (state.audio.ctx) return;
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.audioWorklet.addModule('/worklets/playback-worklet.js');
  const node = new AudioWorkletNode(ctx, 'playback-processor', {
    processorOptions: { sourceSampleRate: 24000 },
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  const gain = ctx.createGain();
  gain.gain.value = 1;
  node.connect(gain).connect(ctx.destination);
  if (ctx.state === 'suspended') await ctx.resume();
  state.audio = { ctx, node, gain };
}

function queueAudio(b64) {
  if (!state.audio.node) return;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const i16 = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
  state.audio.node.port.postMessage(i16.buffer, [i16.buffer]);
}

// ---------- audio in ----------
async function startCapture() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule('/worklets/capture-worklet.js');
  const src = ctx.createMediaStreamSource(stream);
  const worklet = new AudioWorkletNode(ctx, 'capture-processor', {
    processorOptions: { targetSampleRate: 16000 },
    numberOfInputs: 1,
    numberOfOutputs: 0,
  });
  src.connect(worklet);

  markCapture();
  worklet.port.onmessage = (e) => {
    if (!state.running || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const bytes = new Uint8Array(e.data);
    if (state.firstFrameAt == null) state.firstFrameAt = now() - state.t0;
    // JSON + base64 is required; raw binary frames are not accepted upstream.
    state.ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: base64FromBytes(bytes),
    }));
    state.upBytes += bytes.length;
    setMetric('mUp', `${(state.upBytes / 1024).toFixed(0)} KB`);
  };

  state.capture = { ctx, node: worklet, stream, worklet };
}

const B64CHUNK = 0x8000;
function base64FromBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += B64CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + B64CHUNK));
  }
  return btoa(out);
}

function stopCapture() {
  const c = state.capture;
  if (c.worklet) c.worklet.port.postMessage('flush');
  if (c.stream) c.stream.getTracks().forEach((t) => t.stop());
  if (c.ctx) c.ctx.close().catch(() => {});
  state.capture = { ctx: null, node: null, stream: null, worklet: null };
}

// ---------- connection ----------
function setBadge(id, text, kind) {
  const el = $(id);
  el.textContent = text;
  el.className = `badge badge-${kind}`;
}

async function start() {
  if (state.running) return;
  state.running = true;
  state.engine = $('engine').value;
  state.model = $('model').value;
  state.speak = $('speak').checked;
  state.segments.clear();
  state.srcEls.clear();
  state.curSrcEl = null;
  state.firstAsr = state.firstText = state.firstAudio = null;
  state.firstFrameAt = null;
  state.upBytes = state.downBytes = 0;
  $('srcLog').innerHTML = '';
  $('dstLog').innerHTML = '';
  $('rawLog').textContent = '';
  ['mAsr', 'mText', 'mAudio', 'mUp', 'mDown'].forEach((id) => setMetric(id, '—'));
  resetCost();

  $('startBtn').disabled = true;
  $('stopBtn').disabled = false;
  state.stopping = false;
  setBadge('connBadge', state.engine === 'local' ? '引擎启动中…' : '连接中…', 'wait');

  if (state.speak) {
    try { await initPlayback(); } catch (e) { console.error(e); }
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const q = new URLSearchParams({
    engine: state.engine,
    model: state.model,
    target: $('target').value,
    silence: $('silence').value || '600',
    speak: state.speak ? '1' : '0',
    draft: $('draft').checked ? '1' : '0',
    src: $('srcLang').value || '',
  });
  const url = `${proto}//${location.host}/ws?${q.toString()}`;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  const timer = setInterval(() => {
    if (!state.running) return;
    setMetric('mDur', fmtMs(now() - state.t0));
  }, 200);
  state.durTimer = timer;

  ws.onopen = async () => {
    state.t0 = now();
    setBadge('connBadge', '已连接', 'ok');
    if (state.engine === 'qwen') {
      const session = buildSession();
      ws.send(JSON.stringify({ type: 'session.update', session }));
      logRaw('->', { type: 'session.update', session });
    }
    try {
      await startCapture();
    } catch (e) {
      console.error(e);
      setBadge('connBadge', '麦克风不可用', 'err');
    }
  };

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      state.downBytes += e.data.byteLength || 0;
      return;
    }
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    handleEvent(msg);
  };

  ws.onclose = () => {
    // A user-initiated stop already set its own badge; don't overwrite it with
    // the generic "connection closed" message.
    if (state.stopping) { stopAll('已停止'); return; }
    stopAll('连接已关闭');
  };
  ws.onerror = () => setBadge('connBadge', '连接错误', 'err');
}

function handleEvent(msg) {
  const type = msg.type;
  logRaw('<-', msg);

  switch (type) {
    case 'session.created':
      setMetric('mText', '—');
      break;

    case 'session.updated':
      setBadge('connBadge', state.engine === 'local' ? '本地引擎就绪' : '翻译中', 'ok');
      break;

    case 'session.finished':
      // local engine's summary; useful for comparing engine cost per session
      logRaw('<-', { type: 'summary', summary: msg.summary });
      break;

    case 'conversation.item.input_audio_transcription.delta': {
      if (state.firstAsr == null) {
        state.firstAsr = now() - state.t0;
        setMetric('mAsr', fmtMs(state.firstAsr));
      }
      if (!state.curSrcEl) state.curSrcEl = newSourceEl();
      state.curSrcEl.textContent += msg.delta || '';
      $('srcLog').scrollTop = $('srcLog').scrollHeight;
      break;
    }
    case 'conversation.item.input_audio_transcription.completed': {
      if (!state.curSrcEl) state.curSrcEl = newSourceEl();
      if (msg.transcript) state.curSrcEl.textContent = msg.transcript;
      state.curSrcEl.classList.remove('draft');
      state.curSrcEl = null;
      break;
    }

    case 'response.created': {
      const id = msg.response?.id || `r${Math.random().toString(36).slice(2, 8)}`;
      ensureSegment(id);
      state.lastResponseId = id;
      break;
    }

    // 3.8: response.text.delta          -> delta
    // 3.5: response.text.text           -> stash (incremental word/phrase)
    case 'response.text.delta':
      appendSegment(msg.response_id || state.lastResponseId, msg.delta || '');
      break;

    // Local engine rolling draft: whole-sentence replacement, not a delta.
    case 'response.text.replace':
      replaceSegmentText(msg.response_id || state.lastResponseId, msg.text || '', { draft: !!msg.draft });
      break;

    // Local engine draft transcript: replaces the in-progress source line.
    case 'conversation.item.input_audio_transcription.draft': {
      if (state.firstAsr == null) {
        state.firstAsr = now() - state.t0;
        setMetric('mAsr', fmtMs(state.firstAsr));
      }
      if (!state.curSrcEl) {
        state.curSrcEl = newSourceEl();
        state.curSrcEl.classList.add('draft');
      }
      state.curSrcEl.textContent = msg.text || '';
      $('srcLog').scrollTop = $('srcLog').scrollHeight;
      break;
    }

    case 'response.text.text':
      setOrAppendSegment(msg.response_id || state.lastResponseId, msg.stash ?? msg.text ?? '');
      break;

    // 3.8 audio mode: response.audio_transcript.delta -> delta
    // 3.5 audio mode: response.audio_transcript.text  -> stash
    case 'response.audio_transcript.delta':
      appendSegment(msg.response_id || state.lastResponseId, msg.delta || msg.text || '');
      break;

    case 'response.audio_transcript.text':
      setOrAppendSegment(msg.response_id || state.lastResponseId, msg.stash ?? msg.text ?? '');
      break;

    case 'response.audio.delta': {
      if (state.firstAudio == null) {
        state.firstAudio = now() - state.t0;
        setMetric('mAudio', fmtMs(state.firstAudio));
      }
      const b64 = msg.delta || '';
      state.downBytes += b64.length * 0.75;
      setMetric('mDown', `${(state.downBytes / 1024).toFixed(0)} KB`);
      if (state.speak) queueAudio(b64);
      break;
    }

    case 'response.text.done':
    case 'response.audio_transcript.done': {
      const seg = state.segments.get(msg.response_id || state.lastResponseId);
      if (seg && typeof msg.text === 'string' && msg.text.trim()) {
        seg.text = msg.text;
        seg.txtEl.textContent = msg.text;
      }
      break;
    }

    case 'response.done': {
      const id = msg.response_id || state.lastResponseId;
      const finalText = msg.response?.output?.[0]?.content?.[0]?.text;
      const seg = state.segments.get(id);
      if (seg && typeof finalText === 'string' && finalText.trim() && finalText.trim() !== seg.text.trim()) {
        seg.text = finalText;
        seg.txtEl.textContent = finalText;
      }
      finalizeSegment(id);
      state.lastResponseId = null;
      if (state.engine === 'local') addLocalUsage(msg.local, msg.response?.usage);
      else addUsage(msg.response?.usage);
      break;
    }

    case 'error':
      console.error('gateway error', msg.error);
      // During teardown the gateway may still report a trailing segment error;
      // it is not actionable and must not overwrite the "stopped" state.
      if (state.running) setBadge('connBadge', `错误: ${msg.error?.type || 'unknown'}`, 'err');
      break;
  }
}

async function stop() {
  const ws = state.ws;
  // Order matters: stop capture first, let in-flight frames drain, then finish.
  // Sending audio after the server considers the segment closed produces
  // "audio is not allowed after SegmentEnd", so no commit here either —
  // `session.finish` alone flushes the tail (verified against the gateway).
  state.stopping = true;
  state.running = false;
  stopCapture();
  if (ws && ws.readyState === WebSocket.OPEN) {
    await new Promise((r) => setTimeout(r, 350));
    try {
      ws.send(JSON.stringify({ type: 'session.finish' }));
    } catch {}
    setTimeout(() => stopAll('已停止'), 1500);
    return;
  }
  stopAll('已停止');
}

function stopAll(reason) {
  if (!state.running && !state.ws) return;
  state.running = false;
  if (state.durTimer) {
    clearInterval(state.durTimer);
    state.durTimer = null;
  }
  stopCapture();
  if (state.audio.node) state.audio.node.port.postMessage('clear');
  if (state.ws) {
    try { state.ws.close(); } catch {}
    state.ws = null;
  }
  $('startBtn').disabled = false;
  $('stopBtn').disabled = true;
  setBadge('connBadge', reason, 'idle');
}

window.__diag = state;

// Engine switch: model only applies to the qwen engine, so hide it for local.
function syncEngineUi() {
  const local = $('engine').value === 'local';
  $('modelWrap').style.display = local ? 'none' : '';
  $('speakNote').style.display = local ? '' : 'none';
  // Rolling drafts only exist in the local engine; hide the toggle for qwen.
  $('draftWrap').style.display = local ? '' : 'none';
  $('draftNote').style.display = local && $('draft').checked ? '' : 'none';
}
$('engine').addEventListener('change', syncEngineUi);
$('draft').addEventListener('change', syncEngineUi);
syncEngineUi();

$('startBtn').addEventListener('click', start);
$('stopBtn').addEventListener('click', stop);

// surface relay health so a dead gateway is obvious before recording
fetch('/health').then((r) => r.json()).then((h) => {
  console.log('relay health', h);
}).catch(() => {});
