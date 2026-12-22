// Sequential playback of 24 kHz PCM16 chunks arriving from the model.
// Chunks are queued (never overlapped) so translated speech stays intelligible
// even when the network delivers them in bursts.
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const srcRate = options.processorOptions?.sourceSampleRate || 24000;
    this.ratio = srcRate / sampleRate;
    this.queue = [];
    this.cur = null;
    this.pos = 0;
    this.playing = false;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d === 'clear') {
        this.queue = [];
        this.cur = null;
        this.pos = 0;
        this.playing = false;
        return;
      }
      const i16 = new Int16Array(d);
      const f32 = new Float32Array(i16.length);
      for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 0x8000;
      this.queue.push(f32);
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    out.fill(0);

    let i = 0;
    while (i < out.length) {
      if (!this.cur) {
        if (this.queue.length === 0) {
          if (this.playing) {
            this.playing = false;
            this.port.postMessage('idle');
          }
          break;
        }
        this.cur = this.queue.shift();
        this.pos = 0;
        this.playing = true;
        this.port.postMessage('playing');
      }
      const i0 = Math.floor(this.pos);
      const f = this.pos - i0;
      if (i0 + 1 >= this.cur.length) {
        this.cur = null;
        continue;
      }
      out[i] = this.cur[i0] * (1 - f) + this.cur[i0 + 1] * f;
      this.pos += this.ratio;
      i++;
    }
    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
