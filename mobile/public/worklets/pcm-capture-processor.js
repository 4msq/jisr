// AudioWorkletProcessor: downsamples microphone Float32 audio to 16kHz mono Int16 PCM
// Posts ~40ms chunks (640 samples = 1280 bytes) with RMS level (0..1) for reactive UI

const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 640; // 40ms @ 16kHz

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / TARGET_RATE;
    this._phase = 0;
    this._prevSample = 0;
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outIndex = 0;
    this._sumSq = 0;
    this._muted = false;

    this.port.onmessage = (ev) => {
      if (ev.data && typeof ev.data.muted === 'boolean') {
        this._muted = ev.data.muted;
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel || channel.length === 0) return true;

    if (this._muted) {
      this._outIndex = 0;
      this._sumSq = 0;
      this._phase = 0;
      return true;
    }

    const len = channel.length;
    const ratio = this._ratio;
    let phase = this._phase;

    while (phase < len) {
      const idx = Math.floor(phase);
      const frac = phase - idx;
      const s0 = idx === 0 && phase < 1 ? this._prevSample : channel[idx];
      const s1 = idx + 1 < len ? channel[idx + 1] : channel[len - 1];
      const sample = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));

      this._sumSq += clamped * clamped;
      this._out[this._outIndex++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this._outIndex >= CHUNK_SAMPLES) {
        const rms = Math.sqrt(this._sumSq / CHUNK_SAMPLES);
        const level = Math.min(1, rms * 3.8);
        const transfer = this._out.buffer;
        this.port.postMessage({ pcm: transfer, level }, [transfer]);
        this._out = new Int16Array(CHUNK_SAMPLES);
        this._outIndex = 0;
        this._sumSq = 0;
      }

      phase += ratio;
    }

    this._prevSample = channel[len - 1];
    this._phase = phase - len;
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
