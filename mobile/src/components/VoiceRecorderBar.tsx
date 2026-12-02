import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Mic, Play, Send, Square, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import './VoiceRecorderBar.css';

declare global {
  interface Window {
    __JISR_MOCK_SPEECH_TEXT__?: string;
    __JISR_MOCK_SPEECH_CONFIDENCE__?: number;
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  }
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string; confidence?: number }>> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

function createSilentWavBlob(durationSec = 1): Blob {
  const sampleRate = 8000;
  const numSamples = Math.max(800, Math.floor(sampleRate * durationSec));
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  return new Blob([buffer], { type: 'audio/wav' });
}

function pickSupportedRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find((c) => MediaRecorder.isTypeSupported(c));
}

export interface VoiceRecorderBarProps {
  disabled?: boolean;
  onSendVoiceText: (text: string, opts: { lowConfidence: boolean }) => void;
  onActiveChange?: (active: boolean) => void;
}

const BAR_COUNT = 16;

export const VoiceRecorderBar: React.FC<VoiceRecorderBarProps> = ({ disabled, onSendVoiceText, onActiveChange }) => {
  const [phase, setPhase] = useState<'idle' | 'recording' | 'review'>('idle');

  useEffect(() => {
    onActiveChange?.(phase !== 'idle');
  }, [phase, onActiveChange]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [transcript, setTranscript] = useState('');
  const [confidence, setConfidence] = useState<number>(0.95);
  const [transcribing, setTranscribing] = useState(false);
  const [micHint, setMicHint] = useState<string | null>(null);
  const [waveBars, setWaveBars] = useState<number[]>(() => Array(BAR_COUNT).fill(0.18));
  const [slideCancelling, setSlideCancelling] = useState(false);
  const [holdMode, setHoldMode] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const recorderMimeRef = useRef<string>('audio/webm');
  const speechRef = useRef<SpeechRecognitionLike | null>(null);
  const liveTranscriptRef = useRef<string>('');
  const liveConfRef = useRef<number>(0.95);
  const timerRef = useRef<number | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  // Hold-to-talk + slide-to-cancel tracking
  const pressStartTimeRef = useRef<number>(0);
  const pressStartXRef = useRef<number>(0);
  const holdingRef = useRef<boolean>(false);
  const slideCancelRef = useRef<boolean>(false);
  const suppressNextClickRef = useRef<boolean>(false);

  const cleanupRecordingHandles = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (meterTimerRef.current) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    try {
      speechRef.current?.stop();
    } catch {
      // ignore
    }
    speechRef.current = null;

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null;

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop();
      mediaStreamRef.current = null;
    }

    analyserRef.current = null;
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      void audioCtxRef.current.close().catch(() => {});
    }
    audioCtxRef.current = null;
  };

  useEffect(() => {
    return () => {
      cleanupRecordingHandles();
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startWaveformTicker = (analyser: AnalyserNode | null) => {
    if (meterTimerRef.current) window.clearInterval(meterTimerRef.current);
    const freqData = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    let tick = 0;

    meterTimerRef.current = window.setInterval(() => {
      tick++;
      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);
        const step = Math.max(1, Math.floor(freqData.length / BAR_COUNT));
        const next: number[] = [];
        for (let i = 0; i < BAR_COUNT; i++) {
          const val = freqData[i * step] / 255;
          next.push(Math.max(0.14, Math.min(1, val * 1.35)));
        }
        setWaveBars(next);
      } else {
        // Gentle animated fallback wave when no mic analyser (e.g. headless test)
        const next = Array.from({ length: BAR_COUNT }, (_, i) => {
          const v = 0.25 + 0.35 * Math.abs(Math.sin(tick * 0.35 + i * 0.55));
          return Number(v.toFixed(2));
        });
        setWaveBars(next);
      }
    }, 75);
  };

  const startRecording = async () => {
    if (disabled || phase !== 'idle') return;
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      setAudioUrl(null);
    }
    chunksRef.current = [];
    liveTranscriptRef.current = '';
    liveConfRef.current = 0.95;
    setTranscript('');
    setMicHint(null);
    setSlideCancelling(false);
    setElapsedSec(0);
    setPhase('recording');

    timerRef.current = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);

    // Optional deterministic mock hook for automated tests
    if (typeof window.__JISR_MOCK_SPEECH_TEXT__ === 'string') {
      liveTranscriptRef.current = window.__JISR_MOCK_SPEECH_TEXT__;
      liveConfRef.current = window.__JISR_MOCK_SPEECH_CONFIDENCE__ ?? 0.96;
      setTranscript(liveTranscriptRef.current);
    }

    // Start Web Speech API (ar-SA) when available for live Arabic interim captions
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR && !window.__JISR_MOCK_SPEECH_TEXT__) {
      try {
        const rec = new SR();
        rec.lang = 'ar-SA';
        rec.continuous = true;
        rec.interimResults = true;
        rec.onresult = (ev) => {
          const parts: string[] = [];
          let minConf = 0.95;
          for (let i = 0; i < ev.results.length; i++) {
            const alt = ev.results[i]?.[0];
            if (alt?.transcript) parts.push(alt.transcript);
            if (typeof alt?.confidence === 'number' && alt.confidence > 0) {
              minConf = Math.min(minConf, alt.confidence);
            }
          }
          const combined = parts.join(' ').trim();
          if (combined) {
            liveTranscriptRef.current = combined;
            liveConfRef.current = minConf;
            setTranscript(combined);
          }
        };
        rec.onerror = (ev) => {
          if (ev?.error === 'not-allowed') {
            setMicHint('تم رفض إذن الميكروفون. فعّل الميكروفون لهذا الموقع من إعدادات Safari ثم حاول مجددًا.');
          }
        };
        rec.start();
        speechRef.current = rec;
      } catch {
        // ignore unsupported browser speech runtime
      }
    }

    // Start MediaRecorder + AnalyserNode for live waveform & server STT fallback
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        mediaStreamRef.current = stream;

        const mime = pickSupportedRecorderMime();
        recorderMimeRef.current = mime || 'audio/webm';
        const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        mr.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
        };
        mr.start(250);
        mediaRecorderRef.current = mr;

        try {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          const ctx = new AudioCtx();
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          src.connect(analyser);
          audioCtxRef.current = ctx;
          analyserRef.current = analyser;
          startWaveformTicker(analyser);
        } catch {
          startWaveformTicker(null);
        }
      } else {
        startWaveformTicker(null);
        if (!window.__JISR_MOCK_SPEECH_TEXT__) {
          setMicHint('للتسجيل الصوتي على iPhone تأكد من فتح جسر عبر رابط HTTPS آمن.');
        }
      }
    } catch (err) {
      startWaveformTicker(null);
      if (!window.__JISR_MOCK_SPEECH_TEXT__) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setMicHint('يرجى السماح بالوصول للميكروفون من شريط العنوان في Safari ثم إعادة المحاولة.');
        } else if (name === 'NotFoundError') {
          setMicHint('لم يتم العثور على ميكروفون متصل، يمكنك كتابة النص أو تعديله مباشرة.');
        }
      }
    }
  };

  const stopToReview = async () => {
    holdingRef.current = false;
    setHoldMode(false);
    setSlideCancelling(false);
    const sec = Math.max(1, elapsedSec);
    cleanupRecordingHandles();
    setPhase('review');

    const blob =
      chunksRef.current.length > 0
        ? new Blob(chunksRef.current, { type: recorderMimeRef.current || 'audio/webm' })
        : createSilentWavBlob(sec);
    const url = URL.createObjectURL(blob);
    setAudioUrl(url);

    if (liveTranscriptRef.current.trim()) {
      setTranscript(liveTranscriptRef.current.trim());
      setConfidence(liveConfRef.current);
      return;
    }

    // Server-side Gemini STT fallback if browser SpeechRecognition yielded nothing
    setTranscribing(true);
    try {
      const ab = await blob.arrayBuffer();
      const bytes = new Uint8Array(ab);
      let bin = '';
      const limit = Math.min(bytes.length, 2_000_000);
      const step = 0x8000;
      for (let i = 0; i < limit; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, Math.min(limit, i + step)));
      }
      const res = await apiFetch<{ text: string; confidence: number }>('/api/assistant/transcribe', {
        method: 'POST',
        body: JSON.stringify({
          audioBase64: btoa(bin),
          mimeType: blob.type || recorderMimeRef.current || 'audio/webm',
        }),
      });
      if (res.text) {
        setTranscript(res.text);
        setConfidence(res.confidence || 0.88);
      }
    } catch {
      // user can type/edit transcript directly
    } finally {
      setTranscribing(false);
    }
  };

  const cancelVoice = () => {
    holdingRef.current = false;
    slideCancelRef.current = false;
    setHoldMode(false);
    setSlideCancelling(false);
    cleanupRecordingHandles();
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      setAudioUrl(null);
    }
    setTranscript('');
    setMicHint(null);
    setPhase('idle');
  };

  // Global pointer tracking for hold-to-talk + slide-to-cancel
  useEffect(() => {
    if (!holdMode) return;
    const onMove = (e: PointerEvent) => {
      if (!holdingRef.current) return;
      const dx = Math.abs(e.clientX - pressStartXRef.current);
      const shouldCancel = dx > 72;
      slideCancelRef.current = shouldCancel;
      setSlideCancelling(shouldCancel);
    };
    const onUp = () => {
      if (!holdingRef.current) return;
      holdingRef.current = false;
      setHoldMode(false);
      const heldMs = Date.now() - pressStartTimeRef.current;
      if (slideCancelRef.current) {
        cancelVoice();
        return;
      }
      // If user held down >= 420ms, release automatically stops to review (hold-to-talk).
      // If quick tap (< 420ms), stay recording in tap-to-toggle mode!
      if (heldMs >= 420) {
        void stopToReview();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holdMode]);

  if (phase === 'idle') {
    return (
      <button
        type="button"
        className="icon-btn voice-mic-trigger"
        data-testid="voice-mic-btn"
        aria-label="تسجيل رسالة صوتية"
        title="اضغط للتسجيل أو استمر بالضغط للتحدث الفوري"
        disabled={disabled}
        onPointerDown={(e) => {
          e.stopPropagation();
          if (disabled) return;
          // Only trigger hold-to-talk on primary pointer (mouse left / touch)
          if (e.button !== 0 && e.pointerType === 'mouse') return;
          pressStartTimeRef.current = Date.now();
          pressStartXRef.current = e.clientX;
          holdingRef.current = true;
          slideCancelRef.current = false;
          suppressNextClickRef.current = true;
          setHoldMode(true);
          void startRecording();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          void startRecording();
        }}
      >
        <Mic size={18} />
      </button>
    );
  }

  if (phase === 'recording') {
    return (
      <div
        className={`voice-recorder-box ${slideCancelling ? 'cancelling' : ''}`}
        data-testid="voice-recording-panel"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: 8 }}>
            <span className="voice-rec-dot" />
            <strong>{slideCancelling ? 'اترك الإصبع للإلغاء' : 'جارٍ التسجيل الصوتي…'}</strong>
            <span className="ltr-inline muted">
              {Math.floor(elapsedSec / 60)}:{String(elapsedSec % 60).padStart(2, '0')}
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="voice-stop-btn"
              onClick={() => void stopToReview()}
            >
              <Square size={14} />
              <span>إيقاف ومراجعة</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="voice-cancel-btn"
              onClick={cancelVoice}
            >
              <Trash2 size={14} />
              <span>إلغاء</span>
            </button>
          </div>
        </div>

        {/* Real-time animated waveform */}
        <div className="voice-wave-strip" aria-hidden="true">
          {waveBars.map((amp, i) => (
            <span
              key={i}
              className="voice-wave-bar"
              style={{ blockSize: `${Math.max(4, Math.round(amp * 24))}px` }}
            />
          ))}
        </div>

        {holdMode && (
          <div className="voice-slide-hint">
            <span>{slideCancelling ? 'سيتم إلغاء التسجيل عند الإفلات' : 'اترك للإنهاء أو اسحب جانبيًا للإلغاء'}</span>
          </div>
        )}

        {transcript && (
          <div className="voice-live-preview">
            <span className="muted" style={{ fontSize: '0.78rem' }}>النص الملتقط: </span>
            <span>«{transcript}»</span>
          </div>
        )}

        {micHint && (
          <div className="voice-perm-tip">
            <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{micHint}</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="voice-recorder-box"
      data-testid="voice-review-panel"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <strong>مراجعة الرسالة الصوتية قبل الإرسال</strong>
        {audioUrl && (
          <div className="row" style={{ gap: 6 }}>
            <audio ref={audioElRef} src={audioUrl} preload="metadata" data-testid="voice-audio-preview" />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="voice-play-btn"
              onClick={() => void audioElRef.current?.play().catch(() => {})}
            >
              <Play size={14} />
              <span>استماع للتسجيل</span>
            </button>
          </div>
        )}
      </div>

      {micHint && (
        <div className="voice-perm-tip">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{micHint}</span>
        </div>
      )}

      <input
        className="input"
        data-testid="voice-transcript-input"
        value={transcript}
        onChange={(e) => {
          setTranscript(e.target.value);
          setConfidence(0.99);
        }}
        placeholder={transcribing ? 'جارٍ تفريغ الصوت إلى نص عربي…' : 'راجع أو عدّل النص العربي قبل الإرسال…'}
      />

      <div className="row" style={{ justifyContent: 'space-between' }}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          data-testid="voice-discard-btn"
          onClick={cancelVoice}
        >
          <Trash2 size={14} />
          <span>حذف التسجيل</span>
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="voice-send-btn"
          disabled={!transcript.trim() || transcribing}
          onClick={() => {
            const toSend = transcript.trim();
            const isLow = confidence < 0.72;
            cancelVoice();
            onSendVoiceText(toSend, { lowConfidence: isLow });
          }}
        >
          <Send size={15} />
          <span>إرسال الأمر الصوتي</span>
        </button>
      </div>
    </div>
  );
};
