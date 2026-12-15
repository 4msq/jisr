import React, { useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Brain,
  Check,
  Ear,
  Eye,
  EyeOff,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';

const DESKTOP_VOICES = [
  { id: 'Orus', label: 'Orus — صوت رجالي رصين' },
  { id: 'Charon', label: 'Charon — صوت عميق احترافي' },
  { id: 'Kore', label: 'Kore — صوت نسائي واضح' },
  { id: 'Aoede', label: 'Aoede — صوت دافئ طبيعي' },
  { id: 'Puck', label: 'Puck — صوت حيوي سريع' },
  { id: 'Fenrir', label: 'Fenrir — صوت قوي وحازم' },
] as const;

type CallPhase = 'idle' | 'connecting' | 'listening' | 'speaking' | 'tool' | 'muted';

interface CaptionLine {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  final: boolean;
}

interface PendingConfirm {
  token: string;
  summary: string;
  toolName?: string;
}

const WAKE_PREF_KEY = 'jisr_pc_wake_word_enabled';
const WAKE_STRICT_VOCATIVE_KEY = 'jisr_pc_wake_strict_vocative';
const IDLE_STANDBY_MS = 12_000;

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

function downsampleTo16k(input: Float32Array, srcRate: number): Int16Array {
  if (srcRate === 16000) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = srcRate / 16000;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = idx - i0;
    const sample = input[i0] * (1 - frac) + input[i1] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function encodeWav16k(chunks: Int16Array[]): Uint8Array {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;
  const dataLen = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);
  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(offset, c[i], true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

function playWakeChime() {
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const notes = [587.33, 880.0]; // D5 -> A5 soft glass chime
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.09);
      gain.gain.setValueAtTime(0.0001, now + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.14, now + i * 0.09 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.3);
    });
    window.setTimeout(() => void ctx.close().catch(() => {}), 650);
  } catch {
    // ignore audio chime errors
  }
}

function playCloseChime() {
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const notes = [783.99, 523.25]; // G5 -> C5 gentle descending standby chime
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.08);
      gain.gain.setValueAtTime(0.0001, now + i * 0.08);
      gain.gain.exponentialRampToValueAtTime(0.11, now + i * 0.08 + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.08 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.08);
      osc.stop(now + i * 0.08 + 0.26);
    });
    window.setTimeout(() => void ctx.close().catch(() => {}), 550);
  } catch {
    // ignore audio chime errors
  }
}

function formatSec(sec: number): string {
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

export const DesktopLiveVoice: React.FC<{
  autoStartSignal?: number;
  compactMode?: boolean;
  onExpandToAssistant?: () => void;
}> = ({ autoStartSignal = 0, compactMode = false, onExpandToAssistant }) => {
  const [phase, setPhase] = useState<CallPhase>('idle');
  const [voice, setVoice] = useState<string>('Orus');
  const [smartMode, setSmartMode] = useState<'deep' | 'fast'>('fast');
  const [screenVisionOn, setScreenVisionOn] = useState<boolean>(false);
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [modelName, setModelName] = useState('');
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmItem, setConfirmItem] = useState<PendingConfirm | null>(null);
  const [captions, setCaptions] = useState<CaptionLine[]>([]);
  const [typedInput, setTypedInput] = useState('');
  const [amp, setAmp] = useState(0);

  // Hands-free wake word ("جسر") state
  const [wakeWordEnabled, setWakeWordEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WAKE_PREF_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [strictVocative, setStrictVocative] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WAKE_STRICT_VOCATIVE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [wakeState, setWakeState] = useState<'off' | 'listening' | 'checking' | 'error'>('off');
  const [lastHeardSnippet, setLastHeardSnippet] = useState<string>('');
  const [wakeRestartTick, setWakeRestartTick] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Live Vision Co-Pilot on Desktop: stream lightweight screen frames every 3s while screenVisionOn is active
  useEffect(() => {
    if (!screenVisionOn || phase === 'idle') return;
    let cancelled = false;
    const captureAndSend = async () => {
      if (cancelled || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      try {
        const bridge = (window as unknown as {
          jisrDesktop?: { captureScreenFrame?: () => Promise<{ ok: boolean; mimeType?: string; data?: string }> };
        }).jisrDesktop;
        const frame = await bridge?.captureScreenFrame?.();
        if (!cancelled && frame?.ok && frame.data && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: 'screen_frame', mimeType: frame.mimeType || 'image/jpeg', data: frame.data })
          );
        }
      } catch {
        // ignore transient capture error
      }
    };
    void captureAndSend();
    const timer = window.setInterval(() => void captureAndSend(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [screenVisionOn, phase]);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPlayTimeRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);
  const standbyWatchdogRef = useRef<number | null>(null);
  const lastCallActivityMsRef = useRef<number>(Date.now());
  const pendingEndCallRef = useRef(false);
  const endCallFallbackTimerRef = useRef<number | null>(null);
  const localVoiceModeRef = useRef(false);
  const localBusyRef = useRef(false);
  const localCfgRef = useRef<{ serverBase: string; token: string } | null>(null);
  const localVadChunksRef = useRef<Int16Array[]>([]);
  const localVadSpeakingRef = useRef(false);
  const localVadSpeechStartRef = useRef(0);
  const localVadLastVoiceRef = useRef(0);
  const mutedRef = useRef(false);
  const readyRef = useRef(false);
  const phaseRef = useRef<CallPhase>('idle');
  const wakeWordEnabledRef = useRef(wakeWordEnabled);
  const strictVocativeRef = useRef(strictVocative);
  const pendingWakePromptRef = useRef<string | null>(null);
  const captionsEndRef = useRef<HTMLDivElement | null>(null);

  mutedRef.current = muted;
  phaseRef.current = phase;
  wakeWordEnabledRef.current = wakeWordEnabled;
  strictVocativeRef.current = strictVocative;

  useEffect(() => {
    captionsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [captions]);

  const touchCallActivity = () => {
    lastCallActivityMsRef.current = Date.now();
  };

  const clearStandbyWatchdog = () => {
    if (standbyWatchdogRef.current) {
      window.clearInterval(standbyWatchdogRef.current);
      standbyWatchdogRef.current = null;
    }
  };

  const startStandbyWatchdog = () => {
    clearStandbyWatchdog();
    touchCallActivity();
    standbyWatchdogRef.current = window.setInterval(() => {
      if (!wakeWordEnabledRef.current) return;
      if (pendingEndCallRef.current) return;
      if (phaseRef.current !== 'listening') {
        touchCallActivity();
        return;
      }
      if (activeSourcesRef.current.size > 0) {
        touchCallActivity();
        return;
      }
      if (Date.now() - lastCallActivityMsRef.current >= IDLE_STANDBY_MS) {
        playCloseChime();
        stopCall();
      }
    }, 1000);
  };

  const appendCaption = (role: 'user' | 'assistant', text: string, final: boolean) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    setCaptions((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last && last.role === role && !last.final) {
        const merged = last.text.endsWith(cleaned)
          ? last.text
          : `${last.text}${last.text && !last.text.endsWith(' ') ? ' ' : ''}${cleaned}`;
        next[next.length - 1] = { ...last, text: merged, final };
      } else {
        next.push({ id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, role, text: cleaned, final });
      }
      return next.slice(-20);
    });
  };

  const flushPlayback = () => {
    for (const s of activeSourcesRef.current) {
      try {
        s.stop();
      } catch {
        // ignore
      }
    }
    activeSourcesRef.current.clear();
    if (audioCtxRef.current) {
      nextPlayTimeRef.current = audioCtxRef.current.currentTime;
    }
  };

  const enqueueAudio = (b64: string, mimeType?: string) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    let rate = 24000;
    const rm = mimeType?.match(/rate=(\d+)/i);
    if (rm) rate = Number(rm[1]) || 24000;
    const pcm = base64ToInt16(b64);
    if (pcm.length === 0) return;

    const floatBuf = new Float32Array(pcm.length);
    let sumSq = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] / 32768;
      floatBuf[i] = v;
      sumSq += v * v;
    }
    setAmp(Math.min(1, Math.sqrt(sumSq / pcm.length) * 3.8));

    const audioBuf = ctx.createBuffer(1, floatBuf.length, rate);
    audioBuf.copyToChannel(floatBuf, 0);
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, nextPlayTimeRef.current);
    nextPlayTimeRef.current = startAt + audioBuf.duration;
    activeSourcesRef.current.add(src);
    touchCallActivity();
    src.onended = () => {
      activeSourcesRef.current.delete(src);
      if (activeSourcesRef.current.size === 0) {
        setAmp(0);
        if (pendingEndCallRef.current) {
          window.setTimeout(() => {
            if (pendingEndCallRef.current && activeSourcesRef.current.size === 0) {
              playCloseChime();
              stopCall();
            }
          }, 260);
          return;
        }
        setPhase((cur) => (cur === 'speaking' ? (mutedRef.current ? 'muted' : 'listening') : cur));
        touchCallActivity();
      }
    };
    src.start(startAt);
    setPhase('speaking');
  };

  const scheduleGracefulEndCall = (maxWaitMs = 4200) => {
    if (pendingEndCallRef.current) return;
    pendingEndCallRef.current = true;
    clearStandbyWatchdog();
    if (endCallFallbackTimerRef.current) {
      window.clearTimeout(endCallFallbackTimerRef.current);
    }
    endCallFallbackTimerRef.current = window.setTimeout(() => {
      if (pendingEndCallRef.current) {
        playCloseChime();
        stopCall();
      }
    }, maxWaitMs);
  };

  const stopCall = () => {
    readyRef.current = false;
    pendingWakePromptRef.current = null;
    pendingEndCallRef.current = false;
    if (endCallFallbackTimerRef.current) {
      window.clearTimeout(endCallFallbackTimerRef.current);
      endCallFallbackTimerRef.current = null;
    }
    clearStandbyWatchdog();
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    flushPlayback();
    localVoiceModeRef.current = false;
    localBusyRef.current = false;
    localVadChunksRef.current = [];
    localVadSpeakingRef.current = false;
    if (localAudioElRef.current) {
      try {
        localAudioElRef.current.pause();
      } catch {
        // ignore
      }
      localAudioElRef.current = null;
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // ignore
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    setPhase('idle');
    setActiveTool(null);
    setConfirmItem(null);
    setAmp(0);
  };

  const localAudioElRef = useRef<HTMLAudioElement | null>(null);

  const speakArabicLocal = async (text: string): Promise<void> => {
    const clean = text.replace(/[*_`#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 750);
    if (!clean) return;
    // 1. Studio Neural Arabic Voice (ar-SA-HamedNeural etc.) via /api/ai/tts
    const cfg = localCfgRef.current;
    if (cfg) {
      try {
        const res = await fetch(`${cfg.serverBase}/api/ai/tts`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.token}`,
          },
          body: JSON.stringify({ text: clean, voice }),
        });
        if (res.ok) {
          const blob = await res.blob();
          const objUrl = URL.createObjectURL(blob);
          await new Promise<void>((resolve) => {
            const audio = new Audio(objUrl);
            localAudioElRef.current = audio;
            const cleanup = () => {
              if (localAudioElRef.current === audio) localAudioElRef.current = null;
              URL.revokeObjectURL(objUrl);
              resolve();
            };
            audio.onended = cleanup;
            audio.onerror = cleanup;
            void audio.play().catch(cleanup);
          });
          return;
        }
      } catch {
        // fallback to system speechSynthesis
      }
    }
    // 2. Offline fallback: Windows speechSynthesis
    await new Promise<void>((resolve) => {
      try {
        if (!('speechSynthesis' in window)) {
          resolve();
          return;
        }
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(clean);
        utter.lang = 'ar-SA';
        utter.rate = 1.04;
        const voices = window.speechSynthesis.getVoices();
        const arVoice = voices.find((v) => v.lang.toLowerCase().startsWith('ar'));
        if (arVoice) utter.voice = arVoice;
        utter.onend = () => resolve();
        utter.onerror = () => resolve();
        window.speechSynthesis.speak(utter);
      } catch {
        resolve();
      }
    });
  };

  const sendLocalGemmaTurn = async (spoken: string) => {
    const trimmed = spoken.trim();
    if (!trimmed || localBusyRef.current || !localVoiceModeRef.current) return;
    if (
      /(?:(?:اقفل|أقفل|قفل|سكر|سكّر|انهي|أنهِ|إنهاء|وقف|أوقف|اغلق|أغلق)\s*(?:ال)?(?:مكالمة|مكالمه|المحادثة|المحادثه|الصوت|الجلسة|الجلسه)|مع السلامة|خلاص يكفي|اسكت|اصمت)/i.test(
        trimmed
      )
    ) {
      playCloseChime();
      stopCall();
      return;
    }
    localBusyRef.current = true;
    localVadChunksRef.current = [];
    localVadSpeakingRef.current = false;
    appendCaption('user', trimmed, true);
    setPhase('tool');
    setActiveTool('جسر المحلي (Gemma 4)');
    try {
      const res = await window.jisrDesktop.sendAssistantMessage(trimmed);
      const replyText = res?.reply?.text?.trim() || 'تم التنفيذ.';
      setActiveTool(null);
      if (!localVoiceModeRef.current) return;
      appendCaption('assistant', replyText, true);
      setPhase('speaking');
      await speakArabicLocal(replyText);
    } catch (err) {
      setActiveTool(null);
      setNotice(err instanceof Error ? err.message : 'تعذّر معالجة الطلب محليًا');
    } finally {
      localBusyRef.current = false;
      if (localVoiceModeRef.current) {
        setPhase(mutedRef.current ? 'muted' : 'listening');
        touchCallActivity();
      }
    }
  };

  const transcribeLocalUtterance = async (chunks: Int16Array[]) => {
    const cfg = localCfgRef.current;
    if (!cfg || !localVoiceModeRef.current || localBusyRef.current || chunks.length === 0) return;
    localBusyRef.current = true;
    setPhase('tool');
    setActiveTool('جسر يستمع ويفهم (Gemma 4)…');
    try {
      const wavBytes = encodeWav16k(chunks);
      const res = await fetch(`${cfg.serverBase}/api/ai/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.token}`,
        },
        body: JSON.stringify({
          audioBase64: bytesToBase64(wavBytes),
          mimeType: 'audio/wav',
        }),
      });
      if (!res.ok) {
        localBusyRef.current = false;
        setActiveTool(null);
        if (localVoiceModeRef.current) setPhase(mutedRef.current ? 'muted' : 'listening');
        return;
      }
      const data = (await res.json()) as { transcript?: string };
      const text = (data.transcript || '').trim();
      localBusyRef.current = false;
      setActiveTool(null);
      if (text && localVoiceModeRef.current) {
        await sendLocalGemmaTurn(text);
      } else if (localVoiceModeRef.current) {
        setPhase(mutedRef.current ? 'muted' : 'listening');
      }
    } catch {
      localBusyRef.current = false;
      setActiveTool(null);
      if (localVoiceModeRef.current) setPhase(mutedRef.current ? 'muted' : 'listening');
    }
  };

  const startLocalGemmaVoice = () => {
    if (!localVoiceModeRef.current || mutedRef.current || localBusyRef.current) return;
    localVadChunksRef.current = [];
    localVadSpeakingRef.current = false;
    if (pendingWakePromptRef.current) {
      const initial = pendingWakePromptRef.current;
      pendingWakePromptRef.current = null;
      if (!initial.startsWith('[')) {
        void sendLocalGemmaTurn(initial);
      } else {
        // Greet user immediately after "يا جسر" wake call!
        appendCaption('assistant', 'أهلاً، آمرني؟', true);
        setPhase('speaking');
        void speakArabicLocal('أهلاً، آمرني؟').then(() => {
          if (localVoiceModeRef.current) {
            setPhase(mutedRef.current ? 'muted' : 'listening');
            touchCallActivity();
          }
        });
      }
    }
  };

  const startCall = async (initialCommand?: string, wokeByName = false) => {
    stopCall();
    if (wokeByName) playWakeChime();
    setPhase('connecting');
    setNotice(null);
    setElapsed(0);
    setCaptions([]);

    if (initialCommand && initialCommand.trim()) {
      pendingWakePromptRef.current = initialCommand.trim();
    } else if (wokeByName) {
      pendingWakePromptRef.current =
        '[ناداك المستخدم للتو باسمك "جسر" — رد عليه فورًا بترحيب قصير جدًا مثل "أهلاً، آمرني؟" وانتظر طلبه]';
    } else {
      pendingWakePromptRef.current = null;
    }

    try {
      const cfg = await window.jisrDesktop.getLiveVoiceConfig();
      localCfgRef.current = { serverBase: cfg.serverBase, token: cfg.token };
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      nextPlayTimeRef.current = ctx.currentTime;
      if (ctx.state === 'suspended') await ctx.resume();

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        streamRef.current = stream;
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(2048, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        proc.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0);
          if (mutedRef.current || !readyRef.current) return;
          let sumSq = 0;
          for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
          const rms = Math.min(1, Math.sqrt(sumSq / input.length) * 4.5);
          if (rms > 0.14) touchCallActivity();
          if (activeSourcesRef.current.size === 0) setAmp(rms);
          const sock = wsRef.current;
          if (sock && sock.readyState === WebSocket.OPEN) {
            const pcm16 = downsampleTo16k(input, ctx.sampleRate);
            sock.send(JSON.stringify({ type: 'audio', data: int16ToBase64(pcm16) }));
          } else if (localVoiceModeRef.current && !localBusyRef.current && phaseRef.current === 'listening') {
            const pcm16 = downsampleTo16k(input, ctx.sampleRate);
            const nowMs = Date.now();
            if (rms > 0.045) {
              if (!localVadSpeakingRef.current) {
                localVadSpeakingRef.current = true;
                localVadSpeechStartRef.current = nowMs;
                localVadChunksRef.current = [];
              }
              localVadLastVoiceRef.current = nowMs;
              localVadChunksRef.current.push(pcm16);
              if (nowMs - localVadSpeechStartRef.current > 8500) {
                const captured = localVadChunksRef.current;
                localVadChunksRef.current = [];
                localVadSpeakingRef.current = false;
                void transcribeLocalUtterance(captured);
              }
            } else if (localVadSpeakingRef.current) {
              localVadChunksRef.current.push(pcm16);
              const silenceMs = nowMs - localVadLastVoiceRef.current;
              const speechMs = localVadLastVoiceRef.current - localVadSpeechStartRef.current;
              if (silenceMs >= 750) {
                const captured = localVadChunksRef.current;
                localVadChunksRef.current = [];
                localVadSpeakingRef.current = false;
                if (speechMs >= 260) {
                  void transcribeLocalUtterance(captured);
                }
              }
            }
          }
        };
        src.connect(proc);
        proc.connect(silentGain);
        silentGain.connect(ctx.destination);
        processorRef.current = proc;
      } catch {
        setNotice('تعذّر فتح ميكروفون الكمبيوتر — يمكنك استخدام خانة الكتابة بالأسفل وسيرد المتحدث صوتيًا.');
      }

      const ws = new WebSocket(cfg.wsUrl);
      wsRef.current = ws;
      timerRef.current = window.setInterval(() => setElapsed((s) => s + 1), 1000);

      ws.onopen = () => {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
        ws.send(JSON.stringify({ type: 'auth', token: cfg.token, voice, smartMode, tz }));
      };

      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          readyRef.current = true;
          setModelName(typeof msg.model === 'string' ? msg.model : '');
          setPhase(mutedRef.current ? 'muted' : 'listening');
          startStandbyWatchdog();
          if (pendingWakePromptRef.current && ws.readyState === WebSocket.OPEN) {
            const prompt = pendingWakePromptRef.current;
            pendingWakePromptRef.current = null;
            if (!prompt.startsWith('[')) {
              appendCaption('user', prompt, true);
            }
            ws.send(JSON.stringify({ type: 'text', text: prompt }));
          }
        } else if (msg.type === 'audio' && typeof msg.data === 'string') {
          enqueueAudio(msg.data, typeof msg.mimeType === 'string' ? msg.mimeType : undefined);
        } else if (msg.type === 'interrupted') {
          flushPlayback();
          setCaptions((prev) => prev.map((c) => (c.role === 'assistant' ? { ...c, final: true } : c)));
          setPhase(mutedRef.current ? 'muted' : 'listening');
          touchCallActivity();
        } else if (msg.type === 'turnComplete') {
          setCaptions((prev) => prev.map((c) => ({ ...c, final: true })));
          if (pendingEndCallRef.current && activeSourcesRef.current.size === 0) {
            window.setTimeout(() => {
              if (pendingEndCallRef.current && activeSourcesRef.current.size === 0) {
                playCloseChime();
                stopCall();
              }
            }, 220);
          } else if (activeSourcesRef.current.size === 0) {
            touchCallActivity();
          }
        } else if (msg.type === 'ui.end_call') {
          // Ensure wake-word standby stays enabled so Jisr waits to be called again!
          if (!wakeWordEnabledRef.current) toggleWakeWord(true);
          scheduleGracefulEndCall(4200);
        } else if (msg.type === 'transcript' && typeof msg.text === 'string') {
          const role = msg.role === 'user' ? 'user' : 'assistant';
          appendCaption(role, msg.text, Boolean(msg.final));
          touchCallActivity();
          // Safety net: if user explicitly asks to end the call by voice, gracefully close & return to wake standby
          if (
            role === 'user' &&
            /(?:(?:اقفل|أقفل|قفل|سكر|سكّر|انهي|أنهِ|إنهاء|وقف|أوقف|اغلق|أغلق)\s*(?:ال)?(?:مكالمة|مكالمه|المحادثة|المحادثه|الصوت|الجلسة|الجلسه)|مع السلامة|خلاص يكفي|شكرًا جسر|شكرا جسر|وقف الاستماع|ارجع للاستماع|ارجع للخلفية|اسكت|اصمت)/i.test(
              msg.text
            )
          ) {
            if (!wakeWordEnabledRef.current) toggleWakeWord(true);
            scheduleGracefulEndCall(4500);
          }
        } else if (msg.type === 'tool') {
          if (msg.status === 'running') {
            touchCallActivity();
            setActiveTool(String(msg.label || msg.name || 'الكمبيوتر'));
            setPhase('tool');
          } else {
            touchCallActivity();
            setActiveTool(null);
            setPhase(activeSourcesRef.current.size > 0 ? 'speaking' : mutedRef.current ? 'muted' : 'listening');
          }
        } else if (msg.type === 'confirm' && typeof msg.token === 'string' && typeof msg.summary === 'string') {
          setConfirmItem({ token: msg.token, summary: msg.summary, toolName: String(msg.toolName || '') });
          setPhase('tool');
        } else if (msg.type === 'local_voice') {
          // Seamless 100% Local Gemma 4 Voice Mode (VAD -> Gemma 4 Audio -> Gemma 4 Tools -> Studio Neural Arabic Voice)
          localVoiceModeRef.current = true;
          readyRef.current = true;
          phaseRef.current = 'listening';
          try {
            ws.close();
          } catch {
            // ignore
          }
          wsRef.current = null;
          setNotice(null);
          setPhase('listening');
          startLocalGemmaVoice();
        } else if (msg.type === 'unavailable' || msg.type === 'error') {
          setNotice(String(msg.reason || msg.error || 'تعذّر بدء الاتصال الصوتي'));
        }
      };

      ws.onclose = () => {
        if (localVoiceModeRef.current) return;
        readyRef.current = false;
        clearStandbyWatchdog();
        setPhase('idle');
      };
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'تعذّر بدء الاتصال الصوتي');
      setPhase('idle');
    }
  };

  // Always-on Local VAD + Hands-Free Wake Word ("جسر") listener when idle
  useEffect(() => {
    if (!wakeWordEnabled || phase !== 'idle') {
      if (!wakeWordEnabled) setWakeState('off');
      return;
    }

    let cancelled = false;
    let wakeCtx: AudioContext | null = null;
    let wakeStream: MediaStream | null = null;
    let wakeProc: ScriptProcessorNode | null = null;
    let retryTimer: number | null = null;
    let checkingInFlight = false;

    const startWakeListener = async () => {
      try {
        const cfg = await window.jisrDesktop.getLiveVoiceConfig();
        if (cancelled) return;
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        wakeStream = stream;
        const ctx = new AudioContext();
        wakeCtx = ctx;
        if (ctx.state === 'suspended') await ctx.resume();

        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(2048, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        wakeProc = proc;

        const preRoll: Int16Array[] = [];
        const maxPreRollChunks = 10; // ~420ms pre-roll so the start of "يا جسر" is never clipped
        let speaking = false;
        let speechChunks: Int16Array[] = [];
        let speechStartMs = 0;
        let lastLoudMs = 0;
        let lastCheckEndMs = 0;
        let consecutiveLoudFrames = 0;
        let voicedFrames = 0;
        let peakRms = 0;
        let noiseFloor = 0.008; // adaptive ambient room noise floor (EMA)
        const standbyEnteredMs = Date.now();

        const flushUtterance = async (chunks: Int16Array[]) => {
          if (cancelled || checkingInFlight || phaseRef.current !== 'idle') return;
          checkingInFlight = true;
          setWakeState('checking');
          try {
            const wav = encodeWav16k(chunks);
            const audioBase64 = bytesToBase64(wav);
            const res = await fetch(`${cfg.serverBase}/api/ai/wake-check`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cfg.token}`,
              },
              body: JSON.stringify({
                audioBase64,
                mimeType: 'audio/wav',
                strictVocative: strictVocativeRef.current,
              }),
            });
            if (!res.ok || cancelled) return;
            const data = (await res.json()) as {
              triggered?: boolean;
              transcript?: string;
              command?: string;
              reason?: string;
            };
            if (data.transcript) {
              setLastHeardSnippet(data.triggered ? `تم النداء: ${data.transcript}` : `تم التجاهل: ${data.transcript}`);
            }
            if (data.triggered && !cancelled && phaseRef.current === 'idle') {
              void startCall(data.command || undefined, true);
            }
          } catch {
            // ignore transient wake check error
          } finally {
            checkingInFlight = false;
            lastCheckEndMs = Date.now();
            if (!cancelled && phaseRef.current === 'idle') {
              setWakeState('listening');
            }
          }
        };

        proc.onaudioprocess = (ev) => {
          if (cancelled || phaseRef.current !== 'idle') return;
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => {});
          }
          const input = ev.inputBuffer.getChannelData(0);
          let sumSq = 0;
          for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
          const rms = Math.sqrt(sumSq / input.length);
          const pcm16 = downsampleTo16k(input, ctx.sampleRate);
          const now = Date.now();

          // Ignore residual chime/speaker tail for 1.0s right after entering standby
          if (now - standbyEnteredMs < 1000) {
            noiseFloor = Math.max(0.002, Math.min(0.028, noiseFloor * 0.92 + rms * 0.08));
            return;
          }

          const startThresh = Math.max(0.014, noiseFloor * 2.1);
          const holdThresh = Math.max(0.009, noiseFloor * 1.4);

          if (!speaking) {
            preRoll.push(pcm16);
            if (preRoll.length > maxPreRollChunks) preRoll.shift();

            if (rms > startThresh && !checkingInFlight && now - lastCheckEndMs >= 700) {
              consecutiveLoudFrames++;
              // Require 2 consecutive loud frames (~80ms) to ignore sharp clicks while reliably capturing normal "جسر" / "يا جسر"
              if (consecutiveLoudFrames >= 2) {
                speaking = true;
                speechStartMs = now;
                lastLoudMs = now;
                voicedFrames = consecutiveLoudFrames;
                peakRms = rms;
                consecutiveLoudFrames = 0;
                speechChunks = [...preRoll];
              }
            } else {
              consecutiveLoudFrames = 0;
              // Smoothly adapt ambient room noise floor during non-speech
              noiseFloor = Math.max(0.002, Math.min(0.025, noiseFloor * 0.96 + rms * 0.04));
            }
          } else {
            speechChunks.push(pcm16);
            if (rms > peakRms) peakRms = rms;
            if (rms > holdThresh) {
              lastLoudMs = now;
              voicedFrames++;
            }
            const elapsedSpeech = now - speechStartMs;
            const silenceMs = now - lastLoudMs;
            if (silenceMs >= 420 || elapsedSpeech >= 3400) {
              speaking = false;
              const captured = speechChunks;
              const capturedVoiced = voicedFrames;
              const capturedPeak = peakRms;
              speechChunks = [];
              voicedFrames = 0;
              peakRms = 0;
              // Capture even short crisp "جسر" (~180ms+, >= 3 voiced frames) reliably at normal speaking volume
              if (
                elapsedSpeech >= 180 &&
                capturedVoiced >= 3 &&
                capturedPeak >= Math.max(0.018, noiseFloor * 2.3)
              ) {
                void flushUtterance(captured);
              }
            }
          }
        };

        src.connect(proc);
        proc.connect(silentGain);
        silentGain.connect(ctx.destination);
        setWakeState('listening');
      } catch {
        if (!cancelled) {
          setWakeState('error');
          retryTimer = window.setTimeout(() => {
            if (!cancelled) setWakeRestartTick((n) => n + 1);
          }, 4000);
        }
      }
    };

    void startWakeListener();

    return () => {
      cancelled = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      if (wakeProc) {
        try {
          wakeProc.disconnect();
        } catch {
          // ignore
        }
      }
      if (wakeStream) wakeStream.getTracks().forEach((t) => t.stop());
      if (wakeCtx) void wakeCtx.close().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wakeWordEnabled, phase, wakeRestartTick]);

  // Recover background wake-word mic automatically after Windows sleep/unlock or audio device hotplug, and honor tray toggle
  useEffect(() => {
    const onDeviceChange = () => {
      if (phaseRef.current === 'idle') {
        setWakeRestartTick((n) => n + 1);
      }
    };
    try {
      navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
    } catch {
      // ignore
    }
    const unsubIpc = window.jisrDesktop?.onEvent?.((ev, payload) => {
      if (ev === 'power:resume') {
        if (phaseRef.current === 'idle') setWakeRestartTick((n) => n + 1);
      } else if (ev === 'voice:toggleWake') {
        const next = Boolean((payload as { enabled?: boolean })?.enabled);
        toggleWakeWord(next);
      }
    });
    return () => {
      try {
        navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      } catch {
        // ignore
      }
      unsubIpc?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Report live voice state to Electron main process for System Tray & Background Floating Voice Pill
  useEffect(() => {
    const lastCap = captions[captions.length - 1]?.text || '';
    try {
      window.jisrDesktop?.reportVoiceState?.({
        phase,
        activeTool,
        caption: lastCap,
        wakeEnabled: wakeWordEnabled,
      });
    } catch {
      // ignore
    }
  }, [phase, activeTool, captions, wakeWordEnabled]);

  useEffect(() => {
    if (autoStartSignal > 0 && phase === 'idle') {
      void startCall(undefined, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartSignal]);

  useEffect(() => {
    return () => stopCall();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleWakeWord = (next: boolean) => {
    setWakeWordEnabled(next);
    try {
      localStorage.setItem(WAKE_PREF_KEY, next ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const toggleStrictVocative = (next: boolean) => {
    setStrictVocative(next);
    try {
      localStorage.setItem(WAKE_STRICT_VOCATIVE_KEY, next ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const isActive = phase !== 'idle';

  // Compact persistent glass bar shown when browsing other tabs so wake-word stays alive 24/7
  if (compactMode) {
    return (
      <section
        className="card row-between"
        style={{
          marginBottom: 16,
          padding: '10px 16px',
          gap: 12,
          flexWrap: 'wrap',
          background: isActive
            ? 'linear-gradient(135deg, rgba(168, 85, 247, 0.24), rgba(10, 132, 255, 0.22))'
            : undefined,
          borderColor: isActive ? 'rgba(100, 210, 255, 0.55)' : undefined,
        }}
      >
        <div className="row" style={{ gap: 10 }}>
          <div
            style={{
              inlineSize: 34,
              blockSize: 34,
              borderRadius: 999,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: isActive
                ? 'linear-gradient(135deg, #bf5af2, #0a84ff)'
                : wakeState === 'listening' || wakeState === 'checking'
                  ? 'linear-gradient(135deg, #30d158, #0a84ff)'
                  : 'rgba(255,255,255,0.1)',
              color: '#fff',
              boxShadow: isActive ? `0 0 ${Math.round(12 + amp * 20)}px rgba(100,210,255,0.65)` : 'none',
            }}
          >
            {isActive ? <AudioLines size={17} /> : <Ear size={17} />}
          </div>
          <div>
            <strong style={{ fontSize: '0.92rem' }}>
              {isActive
                ? `المتحدث الذكي نشط (${
                    phase === 'speaking' ? 'يتحدث…' : phase === 'tool' ? `ينفّذ: ${activeTool || 'أمر'}` : 'يستمع لك'
                  }) · ${formatSec(elapsed)}`
                : wakeWordEnabled
                  ? wakeState === 'checking'
                    ? 'جارٍ تمييز النداء «جسر»…'
                    : wakeState === 'error'
                      ? 'تعذّر الوصول للميكروفون لنداء «جسر»'
                      : 'جاهز للنداء الصوتي — نادِ «جسر» في أي وقت (أو Ctrl+Shift+Space)'
                  : 'النداء الصوتي بكلمة «جسر» متوقف'}
            </strong>
            {!isActive && lastHeardSnippet && (
              <div className="sub" style={{ fontSize: '0.76rem' }}>
                آخر صوت مسموع: {lastHeardSnippet.slice(0, 60)}
              </div>
            )}
          </div>
        </div>

        <div className="row" style={{ gap: 8 }}>
          {!isActive ? (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => toggleWakeWord(!wakeWordEnabled)}
              >
                <Ear size={14} />
                <span>{wakeWordEnabled ? 'إيقاف النداء' : 'تفعيل نداء «جسر»'}</span>
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  onExpandToAssistant?.();
                  void startCall(undefined, true);
                }}
              >
                <PhoneCall size={14} />
                <span>تحدث الآن</span>
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => onExpandToAssistant?.()}>
                عرض المحادثة
              </button>
              <button type="button" className="btn danger" onClick={stopCall}>
                <PhoneOff size={14} />
                <span>إنهاء</span>
              </button>
            </>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className="card col"
      style={{
        gap: 14,
        background: isActive
          ? 'radial-gradient(circle at 20% 0%, rgba(120, 90, 255, 0.22), rgba(10, 132, 255, 0.14) 45%, var(--card) 90%)'
          : undefined,
        borderColor: isActive ? 'rgba(100, 210, 255, 0.45)' : undefined,
      }}
    >
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="row" style={{ gap: 12 }}>
          <div
            style={{
              inlineSize: 48,
              blockSize: 48,
              borderRadius: 999,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background:
                phase === 'speaking'
                  ? 'linear-gradient(135deg, #bf5af2, #0a84ff)'
                  : phase === 'tool'
                    ? 'linear-gradient(135deg, #ff9f0a, #0a84ff)'
                    : 'linear-gradient(135deg, #0a84ff, #64d2ff)',
              boxShadow: isActive ? `0 0 ${Math.round(18 + amp * 28)}px rgba(100,210,255,0.6)` : 'none',
              transform: `scale(${(1 + amp * 0.14).toFixed(3)})`,
              transition: 'transform 0.08s linear, box-shadow 0.15s ease',
              color: '#fff',
            }}
          >
            <AudioLines size={22} />
          </div>
          <div>
            <h2 style={{ margin: 0 }}>المتحدث الذكي المباشر على الكمبيوتر</h2>
            <div className="sub">
              {isActive
                ? `${
                    phase === 'connecting'
                      ? 'جارٍ الاتصال بالمتحدث الذكي…'
                      : phase === 'speaking'
                        ? 'جسر يتحدث…'
                        : phase === 'tool'
                          ? `جارٍ التنفيذ: ${activeTool || 'أمر على الكمبيوتر'}…`
                          : phase === 'muted'
                            ? 'الميكروفون مكتوم'
                            : 'متصل ويستمع إليك الآن'
                  } · ${formatSec(elapsed)} · ${modelName.includes('extended-thinking') ? 'ذكاء فائق (تفكير عميق)' : modelName || 'Gemini Live'}`
                : wakeWordEnabled
                  ? `الاستماع التلقائي مفعل — بمجرد قول «جسر» أو «يا جسر + طلبك» يرد عليك وينفّذ فورًا (أو اضغط Ctrl+Shift+Space)`
                  : 'تحدّث مباشرة عبر ميكروفون الكمبيوتر لينفّذ طلباتك فورًا بصلاحية كاملة على Windows'}
            </div>
          </div>
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn ${wakeWordEnabled ? 'primary' : ''}`}
            onClick={() => toggleWakeWord(!wakeWordEnabled)}
            title="تفعيل أو إيقاف الرد التلقائي عند مناداة اسم جسر"
          >
            <Ear size={15} />
            <span>{wakeWordEnabled ? 'نداء «جسر»: مفعل' : 'نداء «جسر»: متوقف'}</span>
          </button>

          {wakeWordEnabled && (
            <button
              type="button"
              className={`btn ${strictVocative ? 'primary' : ''}`}
              onClick={() => toggleStrictVocative(!strictVocative)}
              title="تبديل صيغة النداء: (يا جسر فقط) لدقة قصوى، أو (يا جسر / جسر)"
            >
              <span>{strictVocative ? 'صيغة: «يا جسر» فقط' : 'صيغة: يا جسر / جسر'}</span>
            </button>
          )}

          <button
            type="button"
            className={`btn ${screenVisionOn ? 'primary' : ''}`}
            onClick={() => setScreenVisionOn((v) => !v)}
            title="وضع ساعدني وأنت تشوف شاشتي — يرسل لقطة حية من شاشتك لجسر كل 3 ثوانٍ"
          >
            {screenVisionOn ? <Eye size={15} /> : <EyeOff size={15} />}
            <span>{screenVisionOn ? 'يرى شاشتك (مباشر)' : 'شوف شاشتي'}</span>
          </button>

          <button
            type="button"
            className={`btn ${smartMode === 'deep' ? 'primary' : ''}`}
            onClick={() => {
              const next: 'deep' | 'fast' = smartMode === 'deep' ? 'fast' : 'deep';
              setSmartMode(next);
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                flushPlayback();
                readyRef.current = false;
                setPhase('connecting');
                wsRef.current.send(JSON.stringify({ type: 'mode', smartMode: next }));
              }
            }}
          >
            <Brain size={15} />
            <span>{smartMode === 'deep' ? 'ذكاء فائق' : 'وضع سريع'}</span>
          </button>

          <select
            className="input"
            style={{ width: 'auto', minWidth: 185 }}
            value={voice}
            onChange={(e) => {
              const nextVoice = e.target.value;
              setVoice(nextVoice);
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                flushPlayback();
                readyRef.current = false;
                setPhase('connecting');
                wsRef.current.send(JSON.stringify({ type: 'voice', voice: nextVoice }));
              }
            }}
          >
            {DESKTOP_VOICES.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>

          {!isActive ? (
            <button type="button" className="btn primary" onClick={() => void startCall(undefined, false)}>
              <PhoneCall size={16} />
              <span>بدء التحدث المباشر</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  mutedRef.current = next;
                  if (next) {
                    wsRef.current?.readyState === WebSocket.OPEN && wsRef.current.send(JSON.stringify({ type: 'audioEnd' }));
                    setPhase('muted');
                  } else {
                    setPhase('listening');
                  }
                }}
              >
                {muted ? <MicOff size={16} /> : <Mic size={16} />}
                <span>{muted ? 'إلغاء الكتم' : 'كتم'}</span>
              </button>
              <button type="button" className="btn danger" onClick={stopCall}>
                <PhoneOff size={16} />
                <span>إنهاء</span>
              </button>
            </>
          )}
        </div>
      </div>

      {notice && <div className="error-box" style={{ margin: 0 }}>{notice}</div>}

      {confirmItem && (
        <div className="item-box row-between" style={{ borderColor: 'var(--warn)', background: 'rgba(255,159,10,0.12)' }}>
          <div className="row" style={{ gap: 8 }}>
            <ShieldAlert size={18} color="#ffd60a" />
            <div>
              <strong>تأكيد إجراء حساس على الكمبيوتر</strong>
              <div className="sub">{confirmItem.summary}</div>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                wsRef.current?.send(JSON.stringify({ type: 'confirm', token: confirmItem.token, approve: true }));
                setConfirmItem(null);
              }}
            >
              <Check size={15} />
              <span>تأكيد</span>
            </button>
            <button
              type="button"
              className="btn danger"
              onClick={() => {
                wsRef.current?.send(JSON.stringify({ type: 'confirm', token: confirmItem.token, approve: false }));
                setConfirmItem(null);
              }}
            >
              <X size={15} />
              <span>إلغاء</span>
            </button>
          </div>
        </div>
      )}

      {isActive && (
        <>
          <div
            className="item-box col"
            style={{
              gap: 6,
              maxBlockSize: 190,
              overflowY: 'auto',
              background: 'rgba(0,0,0,0.22)',
            }}
          >
            {captions.length === 0 ? (
              <div className="sub" style={{ textAlign: 'center', padding: 10 }}>
                <Sparkles size={14} style={{ verticalAlign: 'middle', marginInlineEnd: 6 }} />
                تحدّث الآن بأي طلب — مثل «شوف الشاشة وقل لي وش فيها» أو «افتح يوتيوب» أو «نظّم ملفات التنزيلات».
              </div>
            ) : (
              captions.map((c) => (
                <div key={c.id} style={{ fontSize: '0.9rem', lineHeight: 1.5 }}>
                  <strong style={{ color: c.role === 'user' ? '#64d2ff' : '#d2a8ff', marginInlineEnd: 6 }}>
                    {c.role === 'user' ? 'أنت:' : 'جسر:'}
                  </strong>
                  <span>{c.text}</span>
                </div>
              ))
            )}
            <div ref={captionsEndRef} />
          </div>

          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              const txt = typedInput.trim();
              if (!txt) return;
              if (localVoiceModeRef.current) {
                setTypedInput('');
                void sendLocalGemmaTurn(txt);
                return;
              }
              if (wsRef.current?.readyState !== WebSocket.OPEN) return;
              flushPlayback();
              appendCaption('user', txt, true);
              wsRef.current.send(JSON.stringify({ type: 'text', text: txt }));
              setTypedInput('');
            }}
          >
            <input
              className="input"
              placeholder="أو اكتب مداخلة سريعة أثناء المكالمة الصوتية..."
              value={typedInput}
              onChange={(e) => setTypedInput(e.target.value)}
            />
            <button type="submit" className="btn primary" disabled={!typedInput.trim()}>
              <Send size={15} />
              <span>إرسال</span>
            </button>
          </form>
        </>
      )}
    </section>
  );
};
