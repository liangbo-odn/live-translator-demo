// Mic capture -> mono Int16 @ target rate (default 16 kHz), 40 ms chunks.
// Runs on the audio thread, resampling with linear interpolation so the main
// thread never touches raw float audio.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const target = options.processorOptions?.targetSampleRate || 16000;
    this.ratio = sampleRate / target;
    this.inBuf = new Float32Array(0);
    this.readPos = 0;
    this.out = [];
    this.chunk = Math.round(target * 0.04); // 40 ms
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.inBuf = new Float32Array(0);
        this.readPos = 0;
        this.out = [];
      }
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;

    const merged = new Float32Array(this.inBuf.length + ch.length);
    merged.set(this.inBuf, 0);
    merged.set(ch, this.inBuf.length);
    this.inBuf = merged;

    while (this.readPos + 1 < this.inBuf.length) {
      const i0 = Math.floor(this.readPos);
      const f = this.readPos - i0;
      this.out.push(this.inBuf[i0] * (1 - f) + this.inBuf[i0 + 1] * f);
      this.readPos += this.ratio;
    }
    const drop = Math.floor(this.readPos);
    if (drop > 0) {
      this.inBuf = this.inBuf.slice(drop);
      this.readPos -= drop;
    }

    while (this.out.length >= this.chunk) {
      const i16 = new Int16Array(this.chunk);
      for (let i = 0; i < this.chunk; i++) {
        const s = Math.max(-1, Math.min(1, this.out[i]));
        i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.out = this.out.slice(this.chunk);
      this.port.postMessage(i16.buffer, [i16.buffer]);
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
