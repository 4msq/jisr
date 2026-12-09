// iOS-safe full-duplex Live Audio Engine:
// - Captures mic at native rate -> 16kHz Int16 PCM base64 chunks (~40ms) via AudioWorklet (with ScriptProcessor fallback)
// - Plays back 24kHz Int16 PCM base64 chunks via jitter-smoothed AudioBufferSourceNode queue
// - Instant flushPlayback() for low-latency barge-in when interrupted
// - Real-time input & output amplitude meters (0..1) for reactive Liquid Glass orb

const TARGET_CAPTURE_RATE = 16000;
const CAPTURE_CHUNK_SAMPLES = 640; // 40ms @ 16kHz
const DEFAULT_PLAYBACK_RATE = 24000;

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  // Ensure even byte length for Int16Array
  const evenLen = len - (len % 2);
  return new Int16Array(bytes.buffer, 0, evenLen / 2);
}

function parseSampleRate(mimeType?: string, fallback = DEFAULT_PLAYBACK_RATE): number {
  if (!mimeType) return fallback;
  const m = /rate=(\d+)/i.exec(mimeType);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 8000 && n <= 96000) return n;
  }
  return fallback;
}

export interface LiveAudioCallbacks {
  onAudioChunk: (pcm16Base64: string, inputLevel: number) => void;
  onInputLevel?: (level: number) => void;
  onOutputLevel?: (level: number, isPlaying: boolean) => void;
}

export class LiveAudioEngine {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silentSink: GainNode | null = null;
  private outGain: GainNode | null = null;
  private outAnalyser: AnalyserNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private meterTimer: number | null = null;
  private analyserBuf: Float32Array | null = null;
  private muted = false;
  private started = false;
  private callbacks: LiveAudioCallbacks;

  // Fallback ScriptProcessor resampler state
  private fbPhase = 0;
  private fbOut = new Int16Array(CAPTURE_CHUNK_SAMPLES);
  private fbIdx = 0;
  private fbSumSq = 0;

  constructor(callbacks: LiveAudioCallbacks) {
    this.callbacks = callbacks;
  }

  setCallbacks(callbacks: LiveAudioCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Must be called synchronously inside a user gesture (tap/click) on iOS Safari
   * to unlock AudioContext playback before async getUserMedia or WebSocket setup.
   */
  unlockAudioContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    try {
      // Play a 1-sample silent buffer to satisfy strict iOS WebKit autoplay unlock
      const silent = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch {
      // ignore
    }
    return this.ctx;
  }

  async startCapture(): Promise<void> {
    if (this.started) return;
    const ctx = this.unlockAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }

    // Prepare playback output graph
    this.outGain = ctx.createGain();
    this.outGain.gain.value = 1.0;
    this.outAnalyser = ctx.createAnalyser();
    this.outAnalyser.fftSize = 256;
    this.analyserBuf = new Float32Array(this.outAnalyser.fftSize);
    this.outGain.connect(this.outAnalyser);
    this.outAnalyser.connect(ctx.destination);

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('المتصفح لا يدعم الوصول إلى الميكروفون (تأكد من فتح التطبيق عبر HTTPS)');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
    this.stream = stream;

    const src = ctx.createMediaStreamSource(stream);
    this.sourceNode = src;

    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    this.silentSink = sink;

    let workletOk = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        await ctx.audioWorklet.addModule('/worklets/pcm-capture-processor.js');
        const node = new AudioWorkletNode(ctx, 'pcm-capture-processor');
        node.port.onmessage = (ev) => {
          if (this.muted || !this.started) return;
          const payload = ev.data as { pcm?: ArrayBuffer; level?: number };
          if (!payload?.pcm) return;
          const level = typeof payload.level === 'number' ? payload.level : 0;
          this.callbacks.onInputLevel?.(level);
          const b64 = arrayBufferToBase64(payload.pcm);
          this.callbacks.onAudioChunk(b64, level);
        };
        src.connect(node);
        node.connect(sink);
        this.workletNode = node;
        workletOk = true;
      } catch {
        workletOk = false;
      }
    }

    if (!workletOk) {
      // Fallback to ScriptProcessorNode (widely supported including older WebKit)
      const sp = ctx.createScriptProcessor(2048, 1, 1);
      const ratio = ctx.sampleRate / TARGET_CAPTURE_RATE;
      this.fbPhase = 0;
      this.fbIdx = 0;
      this.fbSumSq = 0;

      sp.onaudioprocess = (ev) => {
        if (this.muted || !this.started) return;
        const input = ev.inputBuffer.getChannelData(0);
        const len = input.length;
        let phase = this.fbPhase;

        while (phase < len) {
          const idx = Math.floor(phase);
          const frac = phase - idx;
          const s0 = input[idx] ?? 0;
          const s1 = idx + 1 < len ? input[idx + 1] : s0;
          const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
          this.fbSumSq += sample * sample;
          this.fbOut[this.fbIdx++] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);

          if (this.fbIdx >= CAPTURE_CHUNK_SAMPLES) {
            const rms = Math.sqrt(this.fbSumSq / CAPTURE_CHUNK_SAMPLES);
            const level = Math.min(1, rms * 3.8);
            const copy = this.fbOut.buffer.slice(0);
            this.fbIdx = 0;
            this.fbSumSq = 0;
            this.callbacks.onInputLevel?.(level);
            this.callbacks.onAudioChunk(arrayBufferToBase64(copy), level);
          }
          phase += ratio;
        }
        this.fbPhase = phase - len;
      };
      src.connect(sp);
      sp.connect(sink);
      this.scriptNode = sp;
    }

    this.started = true;
    this.startOutputMeter();
  }

  private startOutputMeter() {
    this.stopOutputMeter();
    this.meterTimer = window.setInterval(() => {
      const playing = this.activeSources.size > 0;
      if (!playing || !this.outAnalyser || !this.analyserBuf) {
        this.callbacks.onOutputLevel?.(0, false);
        return;
      }
      this.outAnalyser.getFloatTimeDomainData(this.analyserBuf as Float32Array<ArrayBuffer>);
      let sum = 0;
      for (let i = 0; i < this.analyserBuf.length; i++) {
        const v = this.analyserBuf[i];
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.analyserBuf.length);
      this.callbacks.onOutputLevel?.(Math.min(1, rms * 4.2), true);
    }, 50);
  }

  private stopOutputMeter() {
    if (this.meterTimer !== null) {
      window.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
  }

  enqueuePcmAudio(base64: string, mimeType?: string): void {
    if (!this.ctx || !this.outGain) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    const pcm16 = base64ToInt16(base64);
    if (pcm16.length === 0) return;

    const rate = parseSampleRate(mimeType, DEFAULT_PLAYBACK_RATE);
    const audioBuf = this.ctx.createBuffer(1, pcm16.length, rate);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < pcm16.length; i++) {
      ch[i] = pcm16[i] / 32768;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.outGain);

    const now = this.ctx.currentTime;
    // Small 25ms lead-in cushion when starting a fresh burst so playback stays glitch-free
    const startAt = this.nextPlayTime > now + 0.005 ? this.nextPlayTime : now + 0.025;
    this.nextPlayTime = startAt + audioBuf.duration;

    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      try {
        src.disconnect();
      } catch {
        // ignore
      }
      if (this.activeSources.size === 0) {
        this.callbacks.onOutputLevel?.(0, false);
      }
    };

    try {
      src.start(startAt);
    } catch {
      this.activeSources.delete(src);
    }
  }

  /**
   * Immediately halts all queued/playing AI audio for responsive barge-in.
   */
  flushPlayback(): void {
    for (const src of Array.from(this.activeSources)) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    this.callbacks.onOutputLevel?.(0, false);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ muted });
      } catch {
        // ignore
      }
    }
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    if (muted) {
      this.callbacks.onInputLevel?.(0);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  isPlaying(): boolean {
    return this.activeSources.size > 0;
  }

  stop(): void {
    this.started = false;
    this.stopOutputMeter();
    this.flushPlayback();

    try {
      this.workletNode?.port.close();
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;

    try {
      this.scriptNode?.disconnect();
    } catch {
      // ignore
    }
    this.scriptNode = null;

    try {
      this.sourceNode?.disconnect();
      this.silentSink?.disconnect();
      this.outGain?.disconnect();
      this.outAnalyser?.disconnect();
    } catch {
      // ignore
    }
    this.sourceNode = null;
    this.silentSink = null;
    this.outGain = null;
    this.outAnalyser = null;

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }

    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}
