// Local engine: VAD segmentation -> Whisper ASR (persistent worker) -> qwen-mt-lite streaming MT.
//
// Emits the SAME event shapes as the livetranslate upstream, so the browser needs
// no per-engine branching:
//   {type:'session.created'|'session.updated'}
//   {type:'conversation.item.input_audio_transcription.delta'|'.completed'}
//   {type:'response.created'} {type:'response.text.delta'} {type:'response.done'}
//   {type:'response.audio.delta'} (optional local TTS)
//
// Cost model: ASR is local and free; MT is one stateless call per segment, so the
// livetranslate cumulative re-billing of history audio does not exist here.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vad, pcmFramesToBuffer } from './vad.mjs';

// ---------- persistent Whisper worker ----------
class WhisperProc {
  constructor(pythonPath, workerScript, env) {
    this.python = pythonPath;
    this.script = workerScript;
    this.env = env;
    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.waiters = new Map();
    this.ready = false;
    this.readyWaiters = [];
    this.queue = Promise.resolve(); // serialize: MLX is not re-entrant
  }

  async start() {
    this.proc = spawn(this.python, [this.script], {
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => {
      const s = d.toString();
      // the HF downloader writes progress bars to stderr; keep only real errors
      if (/error|traceback|exception/i.test(s)) process.stderr.write(`[whisper] ${s}`);
    });
    this.proc.on('exit', (code) => {
      this.ready = false;
      for (const [, w] of this.waiters) w.reject(new Error(`whisper worker exited (${code})`));
      this.waiters.clear();
    });
    await new Promise((resolve) => this.readyWaiters.push(resolve));
    return this;
  }

  _onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.ready) {
        this.ready = true;
        this.loadMs = j.loadMs;
        for (const r of this.readyWaiters.splice(0)) r();
        continue;
      }
      const w = this.waiters.get(j.id);
      if (w) {
        this.waiters.delete(j.id);
        if (j.error) w.reject(new Error(j.error));
        else w.resolve({ text: j.text || '', ms: j.ms || 0 });
      }
    }
  }

  transcribe(pcmBuffer) {
    // Serialize concurrent segments: one model, one decode at a time.
    const run = () => new Promise((resolve, reject) => {
      if (!this.proc || !this.ready) return reject(new Error('whisper worker not ready'));
      const id = this.nextId++;
      const timeout = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error('whisper decode timeout'));
      }, 60000);
      this.waiters.set(id, {
        resolve: (v) => { clearTimeout(timeout); resolve(v); },
        reject: (e) => { clearTimeout(timeout); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ id, pcm: pcmBuffer.toString('base64') }) + '\n');
    });
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  stop() {
    try { this.proc?.stdin.write(JSON.stringify({ shutdown: true }) + '\n'); } catch {}
    setTimeout(() => { try { this.proc?.kill(); } catch {} }, 500);
  }
}

// ---------- local TTS (macOS `say` + ffmpeg -> 24 kHz PCM) ----------
function synthSpeech(text, voice, outPcmPath) {
  const { spawn: sp } = { spawn };
  const aiff = outPcmPath.replace(/\.pcm$/, '.aiff');
  return new Promise((resolve, reject) => {
    const say = sp('say', ['-v', voice, '-o', aiff, text], { stdio: 'ignore' });
    say.on('error', reject);
    say.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`say exited ${code}`));
      const ff = sp('ffmpeg', ['-y', '-loglevel', 'error', '-i', aiff, '-ar', '24000', '-ac', '1', '-f', 's16le', outPcmPath], { stdio: 'ignore' });
      ff.on('error', reject);
      ff.on('exit', (c2) => {
        try { fs.unlinkSync(aiff); } catch {}
        if (c2 !== 0) return reject(new Error(`ffmpeg exited ${c2}`));
        resolve();
      });
    });
  });
}

// ---------- engine ----------
export class LocalEngine extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts; // {pythonPath, workerScript, mtModel, targetLang, voice, silenceMs, speak, apiKey, gateway}
    this.vad = new Vad({
      silenceMs: opts.silenceMs ?? 600,
      // rolling drafts: off when opts.draft is false or draftMs <= 0
      partialMs: opts.draft ? (opts.draftMs ?? 900) : 0,
      minPartialMs: opts.draftMinMs ?? 600,
    });
    this.whisper = null;
    this.closed = false;
    this.stats = {
      segments: 0, asrMs: [], mtMs: [], mtFirstMs: [],
      inTok: 0, outTok: 0, asrAudioSec: 0,
      draftCalls: 0, draftAsrMs: [], draftMtMs: [],
    };
    this.seq = 0;
    this.started = Date.now();
    // rolling draft state (one in-flight draft, latest snapshot wins)
    this.draftItem = null;   // {id, created} item currently being drafted
    this.pendingDraft = null;
    this.draftLoop = null;
    this.lastDraftSrc = '';
    this.lastDraftDst = '';
    this.draftTok = { in: 0, out: 0 }; // billed into the item's response.done
    this.stats.segments = 0;
  }

  async start() {
    this.whisper = await new WhisperProc(this.opts.pythonPath, this.opts.workerScript, {
      WHISPER_MODEL: this.opts.whisperModel || 'mlx-community/whisper-large-v3-turbo',
      WHISPER_LANG: this.opts.sourceLang || '',
    }).start();
    this.emit('event', { type: 'session.created', session: { engine: 'local', model: this.opts.mtModel } });
    this.emit('event', { type: 'session.updated', session: { engine: 'local', asr: 'whisper-large-v3-turbo', mt: this.opts.mtModel } });
  }

  pushAudio(bytes) {
    if (this.closed) return;
    for (const ev of this.vad.push(bytes)) {
      if (ev.type === 'partial') this._onPartial(ev.pcm);
      else if (ev.type === 'segment') this._onSegment(ev.pcm);
    }
  }

  flush() {
    for (const ev of this.vad.flush()) {
      if (ev.type === 'segment') this._onSegment(ev.pcm);
    }
  }

  // ---- rolling drafts: ASR+MT on the in-progress sentence, replacing the row ----
  _onPartial(frames) {
    if (this.closed) return;
    this.pendingDraft = pcmFramesToBuffer(frames);
    if (!this.draftLoop) {
      this.draftLoop = this._draftLoop().finally(() => { this.draftLoop = null; });
    }
  }

  async _draftLoop() {
    while (this.pendingDraft && !this.closed) {
      const pcm = this.pendingDraft;
      this.pendingDraft = null; // a newer snapshot supersedes this one
      if (!this.draftItem) this.draftItem = { id: `item_${++this.seq}`, created: false };
      const item = this.draftItem;
      try {
        await this._draftOnce(pcm, item);
      } catch (e) {
        this.emit('event', { type: 'error', error: { type: 'draft_error', message: String(e.message || e) } });
      }
    }
  }

  async _draftOnce(pcm, item) {
    const asr = await this.whisper.transcribe(pcm);
    if (this.closed || this.draftItem !== item) return; // sentence already closed
    const src = (asr.text || '').replace(/\s+/g, ' ').trim();
    if (!src) return;
    this.stats.draftCalls++;
    this.stats.draftAsrMs.push(asr.ms);
    const { id: itemId } = item;
    if (!item.created) {
      item.created = true;
      this.emit('event', { type: 'response.created', response: { id: `resp_${itemId}` } });
    }
    if (src === this.lastDraftSrc) return; // unchanged transcript -> the previous draft still stands
    this.lastDraftSrc = src;
    this.emit('event', {
      type: 'conversation.item.input_audio_transcription.draft', item_id: itemId, text: src,
    });
    // non-streaming MT: for a draft we only need the current best full sentence
    const t0 = Date.now();
    const mt = await this._mt(src);
    if (this.closed || this.draftItem !== item) return; // stale: the segment is now final
    this.stats.draftMtMs.push(Date.now() - t0);
    this.draftTok.in += mt.inTok;
    this.draftTok.out += mt.outTok;
    if (mt.text && mt.text !== this.lastDraftDst) {
      this.lastDraftDst = mt.text;
      this.emit('event', {
        type: 'response.text.replace', response_id: `resp_${itemId}`, text: mt.text, draft: true,
      });
    }
  }

  // Non-streaming MT (used by drafts). Returns {text, inTok, outTok}.
  async _mt(src) {
    const r = await fetch(`${this.opts.gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: this.opts.mtModel,
        messages: [{ role: 'user', content: src }],
        translation_options: { source_lang: this.opts.sourceLang || 'auto', target_lang: this.opts.targetLang },
        stream: false,
        temperature: 0,
      }),
    });
    if (!r.ok) throw new Error(`MT HTTP ${r.status}`);
    const j = await r.json();
    return {
      text: (j.choices?.[0]?.message?.content || '').trim(),
      inTok: j.usage?.prompt_tokens || 0,
      outTok: j.usage?.completion_tokens || 0,
    };
  }

  // Wait for any in-flight draft to settle, then discard pending ones so the
  // final segment can never be overwritten by a stale draft.
  async _drainDrafts() {
    this.pendingDraft = null;
    if (this.draftLoop) {
      try { await this.draftLoop; } catch {}
    }
  }

  _onSegment(frames) {
    const pcm = pcmFramesToBuffer(frames);
    this.stats.segments++;
    this.stats.asrAudioSec += pcm.length / 2 / 16000;
    const itemId = this.draftItem?.id || `item_${++this.seq}`;
    const hadDraft = !!this.draftItem;
    // close this item: drafts no longer belong to it
    this.draftItem = null;
    this.lastDraftSrc = '';
    this.lastDraftDst = '';
    this._chain = (this._chain || Promise.resolve())
      .then(async () => {
        await this._drainDrafts();
        await this._processSegment(pcm, itemId, hadDraft);
      })
      .catch((e) => this.emit('event', { type: 'error', error: { type: 'local_engine', message: String(e.message || e) } }));
  }

  async _processSegment(pcm, itemId, hadDraft) {
    if (this.closed) return;
    // ---- ASR ----
    const asr = await this.whisper.transcribe(pcm);
    this.stats.asrMs.push(asr.ms);
    const src = (asr.text || '').replace(/\s+/g, ' ').trim();
    if (!src) return;
    // emit the transcript as a single completed item (local ASR is not incremental)
    this.emit('event', {
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: itemId, delta: src,
    });
    this.emit('event', {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: itemId, transcript: src,
    });

    // ---- MT (stateless, per segment: no cumulative history billing) ----
    const respId = `resp_${itemId}`;
    // A draft already opened this response; re-emitting response.created would
    // create a second row in the client.
    if (!hadDraft) this.emit('event', { type: 'response.created', response: { id: respId } });
    else this.emit('event', { type: 'response.text.replace', response_id: respId, text: '', draft: true });

    const t0 = Date.now();
    let first = null;
    let full = '';
    let segIn = 0;
    let segOut = 0;
    try {
      const r = await fetch(`${this.opts.gateway}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify({
          model: this.opts.mtModel,
          messages: [{ role: 'user', content: src }],
          translation_options: { source_lang: this.opts.sourceLang || 'auto', target_lang: this.opts.targetLang },
          stream: true,
          temperature: 0,
        }),
      });
      if (!r.ok) throw new Error(`MT HTTP ${r.status}`);
      const dec = new TextDecoder();
      for await (const chunk of r.body) {
        const s = dec.decode(chunk, { stream: true });
        for (const line of s.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const d = line.slice(5).trim();
          if (!d || d === '[DONE]') continue;
          let j;
          try { j = JSON.parse(d); } catch { continue; }
          const delta = j.choices?.[0]?.delta?.content || '';
          if (delta) {
            if (first == null) {
              first = Date.now() - t0;
              this.stats.mtFirstMs.push(first);
            }
            full += delta;
            this.emit('event', { type: 'response.text.delta', response_id: respId, delta });
          }
          const u = j.usage;
          if (u) {
            segIn = Math.max(segIn, u.prompt_tokens || 0);
            segOut = Math.max(segOut, u.completion_tokens || 0);
          }
        }
      }
    } catch (e) {
      this.emit('event', { type: 'error', error: { type: 'mt_error', message: String(e.message || e) } });
      return;
    }
    this.stats.mtMs.push(Date.now() - t0);
    // Draft rounds were real MT calls and are billed; fold them into this
    // segment's usage so the cost meter stays truthful (no double counting:
    // draftTok is consumed and cleared here, once per segment).
    segIn += this.draftTok.in;
    segOut += this.draftTok.out;
    this.draftTok = { in: 0, out: 0 };
    this.stats.inTok += segIn;
    this.stats.outTok += segOut;

    this.emit('event', {
      type: 'response.text.done', response_id: respId, text: full.trim(),
    });

    // ---- optional local TTS (async: never blocks subtitles) ----
    if (this.opts.speak && full.trim()) {
      this._speak(full.trim(), respId);
    }

    this.emit('event', {
      type: 'response.done',
      response_id: respId,
      response: {
        id: respId,
        usage: {
          input_tokens: segIn,
          output_tokens: segOut,
          input_tokens_details: { audio_tokens: 0 }, // local ASR is free
          output_tokens_details: { audio_tokens: 0 },
        },
      },
      // per-response numbers are what the cost meter needs
      local: { asrMs: asr.ms, mtMs: Date.now() - t0, srcChars: src.length, dstChars: full.length },
    });
  }

  _speak(text, respId) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts_'));
    const pcmPath = path.join(dir, 'o.pcm');
    synthSpeech(text, this.opts.voice || 'Samantha', pcmPath)
      .then(() => {
        if (this.closed) return;
        const buf = fs.readFileSync(pcmPath);
        // 24 kHz PCM -> base64 chunks, matching livetranslate's response.audio.delta
        const step = 48000 * 2 * 0.5; // ~0.5 s per frame
        for (let i = 0; i < buf.length; i += step) {
          this.emit('event', {
            type: 'response.audio.delta',
            response_id: respId,
            delta: buf.subarray(i, Math.min(i + step, buf.length)).toString('base64'),
          });
        }
        fs.rmSync(dir, { recursive: true, force: true });
      })
      .catch((e) => {
        this.emit('event', { type: 'error', error: { type: 'tts_error', message: String(e.message || e) } });
      });
  }

  summary() {
    const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
    return {
      engine: 'local',
      durMs: Date.now() - this.started,
      segments: this.stats.segments,
      asrMsAvg: avg(this.stats.asrMs),
      mtMsAvg: avg(this.stats.mtMs),
      mtFirstMsAvg: avg(this.stats.mtFirstMs),
      asrAudioSec: +this.stats.asrAudioSec.toFixed(1),
      inTok: this.stats.inTok,
      outTok: this.stats.outTok,
      drafts: this.stats.draftCalls,
      draftAsrMsAvg: avg(this.stats.draftAsrMs),
      draftMtMsAvg: avg(this.stats.draftMtMs),
    };
  }

  // Flush the tail BEFORE marking closed, otherwise the pending segment is
  // dropped by _processSegment's closed check. Returns a promise so the caller
  // can keep the socket open until the summary is accurate.
  async close() {
    this.closed = false;
    try { this.flush(); } catch {}
    // let the chained ASR/MT pipeline finish the flushed segment
    try { await this._chain; } catch {}
    this.closed = true;
    this.whisper?.stop();
  }
}
