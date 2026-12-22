// Energy-based VAD over 16 kHz s16le mono PCM, 40 ms frames.
// Purpose: local engine segmentation that mirrors the livetranslate turn boundary,
// so both engines can be compared under the same silence_duration_ms setting.
//
// Design notes:
//  - Adaptive noise floor: starts from an initial window, then tracks slowly so a
//    fan/AC hum does not permanently raise the threshold.
//  - Hysteresis: speech starts on `startFrames` consecutive voiced frames and ends
//    only after `silenceMs` of unvoiced ones, which prevents chopping mid-syllable.
//  - Pre-roll: keeps the frames just before detection so the first phoneme is not
//    clipped (a common cause of dropped leading syllables with Whisper).

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 640; // 40 ms
const FRAME_BYTES = FRAME_SAMPLES * 2;

function rms(frame) {
  // frame: Int16Array
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i];
    sum += v * v;
  }
  return Math.sqrt(sum / frame.length);
}

function toDbfs(r) {
  if (r <= 0) return -120;
  const d = 20 * Math.log10(r / 32768);
  return d < -120 ? -120 : d;
}

export class Vad {
  constructor(opts = {}) {
    this.silenceMs = opts.silenceMs ?? 600;
    this.minSpeechMs = opts.minSpeechMs ?? 200;
    this.maxSegmentMs = opts.maxSegmentMs ?? 8000;
    this.preRollMs = opts.preRollMs ?? 280;
    // threshold above the adaptive floor, in dB
    this.marginDb = opts.marginDb ?? 8;
    this.startFrames = opts.startFrames ?? 2;

    // Rolling drafts: while speech is still ongoing, emit `partial` snapshots
    // every `partialMs` so ASR+MT can run before the sentence ends. 0 disables.
    this.partialMs = opts.partialMs ?? 0;
    this.minPartialMs = opts.minPartialMs ?? 600;
    this.lastPartialMs = 0;

    this.noiseDb = -60;      // adaptive floor
    this.hist = [];          // rolling dBFS window for percentile-floor estimation
    this.minKeep = Infinity; // slow min-statistic (decays) for the true silence floor
    this.noiseInit = 0;      // frames seen while calibrating
    this.state = 'silence';
    this.buf = Buffer.alloc(0);        // pending bytes not yet framed
    this.seg = [];                     // Int16Array frames of current segment
    this.silenceRunMs = 0;
    this.speechRunMs = 0;
    this.voicedRun = 0;
    this.preRoll = [];                 // ring of recent frames
    this.curSegMs = 0;
  }

  // push raw PCM bytes; returns array of {type:'segment'|'partial', pcm:Int16Array[]}
  push(bytes) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, bytes]) : bytes;
    const out = [];
    while (this.buf.length >= FRAME_BYTES) {
      const fb = this.buf.subarray(0, FRAME_BYTES);
      this.buf = this.buf.subarray(FRAME_BYTES);
      const frame = new Int16Array(fb.buffer.slice(fb.byteOffset, fb.byteOffset + FRAME_BYTES));
      const ev = this._frame(frame);
      if (ev) out.push(ev);
    }
    return out;
  }

  _frame(frame) {
    const db = toDbfs(rms(frame));

    // Noise floor via slow min-statistics over a ~10 s window.
    // A percentile over a short window failed on continuous speech: speech occupied
    // >90% of the window, so the 10th percentile sat at speech level (-35 dB) and
    // every frame looked voiced. Min-statistics recovers the true floor because
    // even brief inter-word dips (150 ms at -85 dB) pin the minimum accurately.
    this.hist.push(db);
    if (this.hist.length > 250) this.hist.shift();
    if (this.hist.length >= 25) {
      let lo = Infinity;
      for (const d of this.hist) if (d < lo) lo = d;
      // smooth toward the observed minimum, but never let it drift out of range
      this.noiseDb = this.noiseDb * 0.7 + lo * 0.3;
      if (this.noiseDb > -35) this.noiseDb = -35;
      if (this.noiseDb < -70) this.noiseDb = -70;
    }

    const voiced = db > this.noiseDb + this.marginDb;

    if (this.state === 'silence') {
      this.preRoll.push(frame);
      const maxPre = Math.ceil(this.preRollMs / 40);
      if (this.preRoll.length > maxPre) this.preRoll.shift();

      if (voiced) {
        this.voicedRun++;
        if (this.voicedRun >= this.startFrames) {
          this.state = 'speech';
          this.seg = this.preRoll.slice();
          this.curSegMs = this.seg.length * 40;
          this.silenceRunMs = 0;
          this.speechRunMs = this.curSegMs;
          this.preRoll = [];
          this.voicedRun = 0;
        }
      } else {
        this.voicedRun = 0;
      }
      return null;
    }

    // state === 'speech'
    this.seg.push(frame);
    this.curSegMs += 40;
    if (voiced) {
      this.silenceRunMs = 0;
      this.speechRunMs += 40;
    } else {
      this.silenceRunMs += 40;
    }

    // Rolling draft snapshot, only while the speaker is still voiced (never
    // during the trailing silence, which means the sentence is already done).
    if (
      this.partialMs > 0 && voiced && this.silenceRunMs === 0 &&
      this.curSegMs >= this.minPartialMs &&
      this.curSegMs - this.lastPartialMs >= this.partialMs
    ) {
      this.lastPartialMs = this.curSegMs;
      return { type: 'partial', pcm: this.seg.slice(), ms: this.curSegMs };
    }

    if (this.silenceRunMs >= this.silenceMs) {
      const seg = this.seg;
      this._reset();
      if (seg.length * 40 >= this.minSpeechMs) {
        return { type: 'segment', pcm: seg };
      }
      return null;
    }

    if (this.curSegMs >= this.maxSegmentMs) {
      const seg = this.seg;
      this._reset();
      return { type: 'segment', pcm: seg, forced: true };
    }
    return null;
  }

  _reset() {
    this.state = 'silence';
    this.seg = [];
    this.silenceRunMs = 0;
    this.speechRunMs = 0;
    this.curSegMs = 0;
    this.voicedRun = 0;
    this.preRoll = [];
    this.lastPartialMs = 0;
  }

  // flush whatever is buffered (used on stop / finish)
  flush() {
    const out = [];
    if (this.state === 'speech' && this.seg.length * 40 >= this.minSpeechMs) {
      out.push({ type: 'segment', pcm: this.seg.slice(), final: true });
    }
    this._reset();
    this.buf = Buffer.alloc(0);
    return out;
  }
}

export function pcmFramesToBuffer(frames) {
  const total = frames.reduce((a, f) => a + f.length, 0);
  const out = Buffer.alloc(total * 2);
  let off = 0;
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      out.writeInt16LE(f[i], off);
      off += 2;
    }
  }
  return out;
}
