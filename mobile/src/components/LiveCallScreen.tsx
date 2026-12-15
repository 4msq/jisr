import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AudioLines,
  Brain,
  Camera,
  CameraOff,
  Check,
  Eye,
  EyeOff,
  Keyboard,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  MonitorOff,
  PhoneOff,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import type { PairedDeviceDto } from '@jisr/shared';
import { apiFetch, ensurePhoneIdentity, fetchDevices, getServerBaseUrl } from '../lib/api';
import { downloadsHub } from '../lib/downloadsHub';
import { LiveAudioEngine } from '../lib/liveAudio';
import { attachGestureSurface } from '../rtc/gestures';
import { rtcSessionManager } from '../rtc/manager';
import {
  getPreferredVoice,
  LIVE_VOICES,
  setPreferredVoice,
  speak,
  stop as stopTts,
  type LiveVoiceId,
} from '../lib/tts';
import './LiveCallScreen.css';

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type CallPhase = 'connecting' | 'listening' | 'speaking' | 'tool' | 'muted';

interface CaptionEntry {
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

export interface LiveCallScreenProps {
  open: boolean;
  onClose: () => void;
  prewarmedAudio?: LiveAudioEngine | null;
  initialPrompt?: string | null;
}

function resolveLiveWsUrl(): string {
  const custom = getServerBaseUrl();
  if (custom && /^https?:\/\//i.test(custom)) {
    return custom.replace(/^http/i, 'ws') + '/ws/live';
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/live`;
}

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const LiveCallScreen: React.FC<LiveCallScreenProps> = ({ open, onClose, prewarmedAudio, initialPrompt }) => {
  const [mode, setMode] = useState<'live' | 'fallback'>('live');
  const [phase, setPhase] = useState<CallPhase>('connecting');
  const [muted, setMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [voice, setVoice] = useState<LiveVoiceId>(() => getPreferredVoice());
  const [voiceSheetOpen, setVoiceSheetOpen] = useState(false);
  const [showTextBar, setShowTextBar] = useState(false);
  const [typedText, setTypedText] = useState('');
  const [captions, setCaptions] = useState<CaptionEntry[]>([]);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  const [confirmBanner, setConfirmBanner] = useState<PendingConfirm | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inputLevel, setInputLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);
  const [modelLabel, setModelLabel] = useState<string>('');
  const [smartMode, setSmartMode] = useState<'deep' | 'fast'>('fast');

  // Live PC Screen inside Voice Call — OFF by default for pure natural voice conversation; user can toggle ON anytime
  const [showPcScreen, setShowPcScreen] = useState(false);
  // Live Phone Camera Co-Pilot ("كاميرا جسر") — stream rear/front iPhone camera directly into Gemini Live!
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraFacing, setCameraFacing] = useState<'environment' | 'user'>('environment');
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const [pcExpanded, setPcExpanded] = useState(false);
  const [aiVisionEnabled, setAiVisionEnabled] = useState(true);
  const [rtcSnap, setRtcSnap] = useState(() => rtcSessionManager.getSnapshot());
  const [selectedMonitorId, setSelectedMonitorId] = useState<string>('');
  const [pcDesktop, setPcDesktop] = useState<PairedDeviceDto | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const startedRtcHereRef = useRef(false);
  const smartModeRef = useRef<'deep' | 'fast'>('fast');
  const aiVisionRef = useRef(true);

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<LiveAudioEngine | null>(null);
  const closedRef = useRef(false);
  const readyRef = useRef(false);
  const mutedRef = useRef(false);
  const modeRef = useRef<'live' | 'fallback'>('live');
  const voiceRef = useRef<LiveVoiceId>(voice);
  const srRef = useRef<SpeechRecognitionLike | null>(null);
  const fallbackBusyRef = useRef(false);
  const captionsBoxRef = useRef<HTMLDivElement | null>(null);
  const pendingEndCallRef = useRef(false);
  const endCallTimerRef = useRef<number | null>(null);
  const initialPromptRef = useRef<string | null>(initialPrompt ?? null);
  const initialPromptSentRef = useRef(false);

  voiceRef.current = voice;
  mutedRef.current = muted;
  modeRef.current = mode;
  smartModeRef.current = smartMode;
  aiVisionRef.current = aiVisionEnabled;
  initialPromptRef.current = initialPrompt ?? null;

  useEffect(() => {
    if (!open) return;
    setRtcSnap(rtcSessionManager.getSnapshot());
    return rtcSessionManager.subscribe(() => {
      setRtcSnap(rtcSessionManager.getSnapshot());
    });
  }, [open]);

  // Discover available paired PC when Voice Call opens (do NOT auto-start screen stream unless user enables it)
  useEffect(() => {
    if (!open) {
      setShowPcScreen(false);
      setPcExpanded(false);
      return;
    }
    startedRtcHereRef.current = false;
    let cancelled = false;

    const discoverPc = async () => {
      try {
        const list = await fetchDevices();
        if (cancelled) return;
        const online = list.find((d) => d.online && d.permissions.view) ?? list.find((d) => d.online) ?? list[0] ?? null;
        setPcDesktop(online);
      } catch {
        // ignore if offline
      }
    };
    void discoverPc();

    return () => {
      cancelled = true;
      if (startedRtcHereRef.current) {
        startedRtcHereRef.current = false;
        rtcSessionManager.stopByUser();
      }
    };
  }, [open]);

  const sortedMonitors = useMemo(
    () => [...rtcSnap.monitors].sort((a, b) => a.left - b.left),
    [rtcSnap.monitors]
  );

  useEffect(() => {
    if (sortedMonitors.length === 0) return;
    if (!selectedMonitorId || !sortedMonitors.some((m) => m.id === selectedMonitorId)) {
      const primary = sortedMonitors.find((m) => m.isPrimary) ?? sortedMonitors[0];
      if (primary) setSelectedMonitorId(primary.id);
    }
  }, [sortedMonitors, selectedMonitorId]);

  const activeMonitorId = selectedMonitorId || sortedMonitors[0]?.id || '';
  const activePcStream = activeMonitorId ? rtcSnap.streams.get(activeMonitorId) ?? null : null;

  useEffect(() => {
    const el = videoElRef.current;
    if (el && activePcStream && el.srcObject !== activePcStream) {
      el.srcObject = activePcStream;
      void el.play().catch(() => {});
    }
  }, [activePcStream, showPcScreen, pcExpanded]);

  // Interactive touch control on the live PC screen right inside the voice call
  useEffect(() => {
    if (!open || !showPcScreen || !activeMonitorId || rtcSnap.phase !== 'connected') return;
    const sess = rtcSessionManager.getSession();
    const el = videoElRef.current;
    if (!sess || !el || rtcSnap.controlDenied) return;
    return attachGestureSurface(el, sess, {
      monitorId: activeMonitorId,
      getZoomPan: () => ({ zoom: 1, panX: 0, panY: 0 }),
      setZoomPan: () => {},
      isViewOnly: () => false,
      isPanMode: () => false,
      consumeNextRightClick: () => false,
      onLocalCursor: () => {},
    });
  }, [open, showPcScreen, activeMonitorId, rtcSnap.phase, rtcSnap.controlDenied, activePcStream]);

  // Live Phone Camera Co-Pilot ("كاميرا جسر"): stream rear/front camera frames to Gemini Live every 2.5s
  const sendCameraFrameNow = () => {
    const sock = wsRef.current;
    const vid = cameraVideoRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN || !vid || vid.readyState < 2 || !vid.videoWidth) return;
    const canvas = document.createElement('canvas');
    const maxW = 960;
    const scale = Math.min(1, maxW / vid.videoWidth);
    canvas.width = Math.max(160, Math.round(vid.videoWidth * scale));
    canvas.height = Math.max(90, Math.round(vid.videoHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    const b64 = canvas.toDataURL('image/jpeg', 0.68).split(',')[1];
    if (b64) {
      sock.send(JSON.stringify({ type: 'screen_frame', mimeType: 'image/jpeg', data: b64 }));
    }
  };

  useEffect(() => {
    if (!open || !cameraOn) {
      if (cameraStreamRef.current) {
        cameraStreamRef.current.getTracks().forEach((t) => t.stop());
        cameraStreamRef.current = null;
      }
      return;
    }
    let cancelled = false;
    let timer: number | null = null;

    const startCam = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: cameraFacing, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cameraStreamRef.current = stream;
        if (cameraVideoRef.current) {
          cameraVideoRef.current.srcObject = stream;
          void cameraVideoRef.current.play().catch(() => {});
        }
        timer = window.setInterval(() => {
          if (readyRef.current && modeRef.current === 'live') {
            sendCameraFrameNow();
          }
        }, 2500);
      } catch {
        if (!cancelled) {
          setNotice('تعذّر تشغيل كاميرا الجوال — تأكد من منح إذن الكاميرا.');
          setCameraOn(false);
        }
      }
    };
    void startCam();

    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
      if (cameraStreamRef.current) {
        cameraStreamRef.current.getTracks().forEach((t) => t.stop());
        cameraStreamRef.current = null;
      }
    };
  }, [open, cameraOn, cameraFacing]);

  // Live AI Vision: stream lightweight JPEG frames of the PC screen into Gemini Live every 4s
  useEffect(() => {
    if (!open || !showPcScreen || !aiVisionEnabled) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const interval = window.setInterval(() => {
      if (!aiVisionRef.current || !readyRef.current || modeRef.current !== 'live') return;
      const sock = wsRef.current;
      const vid = videoElRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN || !vid || vid.readyState < 2 || !vid.videoWidth || !ctx) {
        return;
      }
      const maxW = 960;
      const scale = Math.min(1, maxW / vid.videoWidth);
      const w = Math.max(160, Math.round(vid.videoWidth * scale));
      const h = Math.max(90, Math.round(vid.videoHeight * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(vid, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.62);
      const b64 = dataUrl.split(',')[1];
      if (b64) {
        sock.send(JSON.stringify({ type: 'screen_frame', mimeType: 'image/jpeg', data: b64 }));
      }
    }, 4000);
    return () => window.clearInterval(interval);
  }, [open, showPcScreen, aiVisionEnabled]);

  useEffect(() => {
    const el = captionsBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [captions]);

  const appendOrUpdateCaption = (role: 'user' | 'assistant', text: string, isFinal: boolean, appendDelta = true) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    setCaptions((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last && last.role === role && !last.final) {
        const merged = appendDelta
          ? last.text.endsWith(cleaned)
            ? last.text
            : `${last.text}${last.text && !last.text.endsWith(' ') && !cleaned.startsWith(' ') ? ' ' : ''}${cleaned}`
          : cleaned;
        next[next.length - 1] = { ...last, text: merged, final: isFinal };
      } else {
        next.push({
          id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role,
          text: cleaned,
          final: isFinal,
        });
      }
      return next.slice(-18);
    });
  };

  const finalizeCaptions = (role?: 'user' | 'assistant') => {
    setCaptions((prev) =>
      prev.map((c) => (!role || c.role === role ? { ...c, final: true } : c))
    );
  };

  const stopFallbackRecognition = () => {
    if (srRef.current) {
      try {
        srRef.current.onend = null;
        srRef.current.onresult = null;
        srRef.current.onerror = null;
        srRef.current.stop();
      } catch {
        // ignore
      }
      srRef.current = null;
    }
  };

  const sendFallbackTurn = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || fallbackBusyRef.current || closedRef.current) return;
    fallbackBusyRef.current = true;
    stopFallbackRecognition();
    appendOrUpdateCaption('user', trimmed, true, false);
    setPhase('tool');

    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
      const res = await apiFetch<{ reply: { text: string } }>('/api/assistant/message', {
        method: 'POST',
        body: JSON.stringify({
          text: trimmed,
          tz,
          now: new Date().toISOString(),
          context: { inDesktopStream: false },
        }),
      });
      if (closedRef.current) return;
      const replyText = res.reply?.text || 'تم تنفيذ طلبك.';
      appendOrUpdateCaption('assistant', replyText, true, false);
      setPhase('speaking');
      setOutputLevel(0.65);

      await speak(replyText, { voice: voiceRef.current });
      setOutputLevel(0);
    } catch (err) {
      if (!closedRef.current) {
        setNotice(err instanceof Error ? err.message : 'تعذّر معالجة الأمر الصوتي');
      }
    } finally {
      fallbackBusyRef.current = false;
      if (!closedRef.current) {
        setPhase(mutedRef.current ? 'muted' : 'listening');
        if (!mutedRef.current) {
          startFallbackRecognition();
        }
      }
    }
  };

  const startFallbackRecognition = () => {
    if (closedRef.current || mutedRef.current || fallbackBusyRef.current) return;
    stopFallbackRecognition();

    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) {
      setShowTextBar(true);
      setNotice('المتصفح لا يدعم التقاط الصوت المستمر؛ يمكنك الكتابة وسيرد عليك المساعد صوتيًا.');
      return;
    }

    try {
      const rec = new SR();
      rec.lang = 'ar-SA';
      rec.continuous = false;
      rec.interimResults = true;
      let latestFinal = '';

      rec.onresult = (ev) => {
        let interim = '';
        for (let i = 0; i < ev.results.length; i++) {
          const item = ev.results[i];
          const t = item?.[0]?.transcript || '';
          if (item?.isFinal) latestFinal += ' ' + t;
          else interim += ' ' + t;
        }
        const preview = (latestFinal + ' ' + interim).trim();
        if (preview) {
          setInputLevel(0.62);
          appendOrUpdateCaption('user', preview, false, false);
        }
      };

      rec.onerror = (ev) => {
        setInputLevel(0);
        if (ev?.error === 'not-allowed') {
          setNotice('يرجى السماح بصلاحية الميكروفون من إعدادات Safari للتحدث الصوتي.');
          setShowTextBar(true);
        }
      };

      rec.onend = () => {
        setInputLevel(0);
        if (closedRef.current || modeRef.current !== 'fallback') return;
        const spoken = latestFinal.trim();
        if (spoken) {
          void sendFallbackTurn(spoken);
        } else if (!mutedRef.current && !fallbackBusyRef.current) {
          window.setTimeout(() => {
            if (!closedRef.current && !mutedRef.current && !fallbackBusyRef.current && modeRef.current === 'fallback') {
              startFallbackRecognition();
            }
          }, 350);
        }
      };

      rec.start();
      srRef.current = rec;
      setPhase('listening');
    } catch {
      setShowTextBar(true);
    }
  };

  const enterFallbackMode = (reason?: string) => {
    if (closedRef.current || modeRef.current === 'fallback') return;
    modeRef.current = 'fallback';
    setMode('fallback');
    if (reason) setNotice(reason);
    audioRef.current?.stop();
    audioRef.current = null;
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    setPhase(mutedRef.current ? 'muted' : 'listening');
    if (initialPromptRef.current && !initialPromptSentRef.current) {
      initialPromptSentRef.current = true;
      void sendFallbackTurn(initialPromptRef.current);
      return;
    }
    if (!mutedRef.current) {
      startFallbackRecognition();
    }
  };

  useEffect(() => {
    if (!open) return;

    closedRef.current = false;
    readyRef.current = false;
    initialPromptSentRef.current = false;
    modeRef.current = 'live';
    setMode('live');
    setPhase('connecting');
    setElapsedSec(0);
    setCaptions([]);
    setConfirmBanner(null);
    setActiveToolName(null);
    setNotice(null);
    setInputLevel(0);
    setOutputLevel(0);
    stopTts();

    const timer = window.setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);

    const startLiveSession = async () => {
      try {
        const identity = await ensurePhoneIdentity();
        if (closedRef.current) return;

        // Reuse the EXACT pre-unlocked LiveAudioEngine from the user tap gesture (critical for iOS Safari audio playback!)
        const liveEngine =
          prewarmedAudio ??
          new LiveAudioEngine({
            onAudioChunk: () => {},
          });
        liveEngine.setCallbacks({
          onAudioChunk: (pcm16B64, level) => {
            setInputLevel(level);
            const sock = wsRef.current;
            if (sock && sock.readyState === WebSocket.OPEN && readyRef.current && !mutedRef.current) {
              sock.send(JSON.stringify({ type: 'audio', data: pcm16B64 }));
            }
          },
          onInputLevel: (level) => {
            setInputLevel(level);
          },
          onOutputLevel: (level, playing) => {
            setOutputLevel(level);
            if (!closedRef.current && modeRef.current === 'live') {
              if (playing) {
                setPhase('speaking');
              } else {
                if (pendingEndCallRef.current) {
                  window.setTimeout(() => {
                    if (pendingEndCallRef.current && !closedRef.current && !liveEngine.isPlaying()) {
                      pendingEndCallRef.current = false;
                      onClose();
                    }
                  }, 280);
                  return;
                }
                setPhase((cur) => (cur === 'speaking' ? (mutedRef.current ? 'muted' : 'listening') : cur));
              }
            }
          },
        });
        liveEngine.unlockAudioContext();
        audioRef.current = liveEngine;

        // Start microphone capture
        try {
          await liveEngine.startCapture();
        } catch (micErr) {
          if (closedRef.current) return;
          setNotice(
            micErr instanceof Error
              ? micErr.message
              : 'تعذّر الوصول للميكروفون — تأكد من السماح بصلاحية الميكروفون أو استخدم الإدخال النصي بالأسفل.'
          );
          setShowTextBar(true);
        }

        if (closedRef.current) {
          liveEngine.stop();
          return;
        }

        const ws = new WebSocket(resolveLiveWsUrl());
        wsRef.current = ws;

        const connectGuard = window.setTimeout(() => {
          if (!readyRef.current && !closedRef.current && modeRef.current === 'live') {
            enterFallbackMode('استغرق الاتصال المباشر وقتًا طويلًا — تم التبديل للوضع الصوتي البديل.');
          }
        }, 14_000);

        ws.onopen = () => {
          if (closedRef.current) return;
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
          ws.send(
            JSON.stringify({
              type: 'auth',
              token: identity.token,
              voice: voiceRef.current,
              smartMode: smartModeRef.current,
              tz,
            })
          );
        };

        ws.onmessage = (ev) => {
          if (closedRef.current) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          } catch {
            return;
          }

          if (msg.type === 'ready') {
            window.clearTimeout(connectGuard);
            readyRef.current = true;
            setModelLabel(typeof msg.model === 'string' ? msg.model : '');
            setNotice(null);
            setPhase(mutedRef.current ? 'muted' : 'listening');
            if (initialPromptRef.current && initialPromptRef.current.trim() && !initialPromptSentRef.current && ws.readyState === WebSocket.OPEN) {
              initialPromptSentRef.current = true;
              ws.send(JSON.stringify({ type: 'text', text: initialPromptRef.current.trim() }));
            }
            return;
          }

          if (msg.type === 'local_voice') {
            window.clearTimeout(connectGuard);
            enterFallbackMode();
            setNotice(null);
            return;
          }

          if (msg.type === 'unavailable') {
            window.clearTimeout(connectGuard);
            enterFallbackMode(
              typeof msg.reason === 'string' ? msg.reason : 'تم التبديل للوضع الصوتي البديل.'
            );
            return;
          }

          if (msg.type === 'audio' && typeof msg.data === 'string') {
            liveEngine.enqueuePcmAudio(msg.data, typeof msg.mimeType === 'string' ? msg.mimeType : undefined);
            setPhase('speaking');
            return;
          }

          if (msg.type === 'interrupted') {
            liveEngine.flushPlayback();
            finalizeCaptions('assistant');
            setPhase(mutedRef.current ? 'muted' : 'listening');
            return;
          }

          if (msg.type === 'turnComplete') {
            finalizeCaptions();
            if (pendingEndCallRef.current && !liveEngine.isPlaying()) {
              window.setTimeout(() => {
                if (pendingEndCallRef.current && !closedRef.current && !liveEngine.isPlaying()) {
                  pendingEndCallRef.current = false;
                  onClose();
                }
              }, 240);
              return;
            }
            if (!liveEngine.isPlaying()) {
              setPhase(mutedRef.current ? 'muted' : 'listening');
            }
            return;
          }

          if (msg.type === 'ui.end_call') {
            if (!pendingEndCallRef.current) {
              pendingEndCallRef.current = true;
              if (endCallTimerRef.current) window.clearTimeout(endCallTimerRef.current);
              endCallTimerRef.current = window.setTimeout(() => {
                if (pendingEndCallRef.current && !closedRef.current) {
                  pendingEndCallRef.current = false;
                  onClose();
                }
              }, 4000);
            }
            return;
          }

          if (msg.type === 'transcript' && typeof msg.text === 'string') {
            const role = msg.role === 'user' ? 'user' : 'assistant';
            appendOrUpdateCaption(role, msg.text, Boolean(msg.final), true);
            if (
              role === 'user' &&
              /(?:(?:اقفل|أقفل|قفل|سكر|سكّر|انهي|أنهِ|إنهاء|وقف|أوقف|اغلق|أغلق)\s*(?:ال)?(?:مكالمة|مكالمه|المحادثة|المحادثه|الصوت|الجلسة|الجلسه)|مع السلامة|خلاص يكفي|وقف الاستماع)/i.test(
                msg.text
              ) &&
              !pendingEndCallRef.current
            ) {
              pendingEndCallRef.current = true;
              if (endCallTimerRef.current) window.clearTimeout(endCallTimerRef.current);
              endCallTimerRef.current = window.setTimeout(() => {
                if (pendingEndCallRef.current && !closedRef.current) {
                  pendingEndCallRef.current = false;
                  onClose();
                }
              }, 4200);
            }
            return;
          }

          if (msg.type === 'tool') {
            if (msg.status === 'running') {
              const display =
                typeof msg.label === 'string' && msg.label
                  ? msg.label
                  : typeof msg.name === 'string'
                    ? msg.name
                    : 'الكمبيوتر';
              setActiveToolName(display);
              setPhase('tool');
            } else {
              setActiveToolName(null);
              setPhase(liveEngine.isPlaying() ? 'speaking' : mutedRef.current ? 'muted' : 'listening');
            }
            return;
          }

          if (msg.type === 'confirm' && typeof msg.token === 'string' && typeof msg.summary === 'string') {
            setConfirmBanner({
              token: msg.token,
              summary: msg.summary,
              toolName: typeof msg.toolName === 'string' ? msg.toolName : undefined,
            });
            setPhase('tool');
            return;
          }

          if (msg.type === 'confirm.cancelled') {
            setConfirmBanner(null);
            return;
          }

          if (msg.type === 'ui.show_screen') {
            setShowPcScreen(true);
            if (typeof msg.screenNumber === 'number') {
              const found = rtcSessionManager
                .getSnapshot()
                .monitors.find((m) => m.windowsNumber === msg.screenNumber);
              if (found) setSelectedMonitorId(found.id);
            }
            return;
          }

          if (msg.type === 'ui.file_download' && typeof msg.downloadId === 'string') {
            void downloadsHub.handleIncomingPcPush({
              downloadId: msg.downloadId,
              name: typeof msg.name === 'string' ? msg.name : 'ملف',
              size: typeof msg.size === 'number' ? msg.size : 0,
              mime: typeof msg.mime === 'string' ? msg.mime : 'application/octet-stream',
              desktopName: typeof msg.desktopName === 'string' ? msg.desktopName : 'الكمبيوتر',
              sha256: typeof msg.sha256 === 'string' ? msg.sha256 : null,
            });
            return;
          }

          if (msg.type === 'ui.file_upload_request' && typeof msg.reqId === 'string') {
            const reqId = msg.reqId;
            void downloadsHub.handleUploadRequest({
              reqId,
              query: typeof msg.query === 'string' ? msg.query : undefined,
              catalogItemId: typeof msg.catalogItemId === 'string' ? msg.catalogItemId : null,
              destFolder: typeof msg.destFolder === 'string' ? msg.destFolder : null,
              openAfterSave: Boolean(msg.openAfterSave),
              prompt:
                typeof msg.prompt === 'string' && msg.prompt
                  ? msg.prompt
                  : 'اختر ملفًا أو صورة لإرسالها إلى الكمبيوتر',
              onComplete: (names, dest) => {
                const sock = wsRef.current;
                if (sock && sock.readyState === WebSocket.OPEN && readyRef.current) {
                  sock.send(
                    JSON.stringify({
                      type: 'text',
                      text: `[تحديث تلقائي من الجوال]: تم رفع وحفظ ${names.join('، ')} بنجاح على الكمبيوتر في ${dest || 'مجلد التنزيلات'}. أخبر المستخدم بذلك باختصار.`,
                    })
                  );
                }
              },
            });
            return;
          }

          if (msg.type === 'notice' && typeof msg.message === 'string') {
            setNotice(msg.message);
            return;
          }

          if (msg.type === 'error' && typeof msg.error === 'string') {
            setNotice(msg.error);
          }
        };

        ws.onerror = () => {
          // handled by onclose
        };

        ws.onclose = () => {
          window.clearTimeout(connectGuard);
          if (closedRef.current || modeRef.current === 'fallback') return;
          if (!readyRef.current) {
            enterFallbackMode('تعذّر بدء البث المباشر — تم التبديل تلقائيًا للوضع الصوتي البديل.');
          } else {
            setNotice('انقطع الاتصال بالمتحدث المباشر.');
            setPhase('muted');
          }
        };
      } catch (err) {
        if (!closedRef.current) {
          enterFallbackMode(err instanceof Error ? err.message : 'تم التحويل للوضع الصوتي البديل.');
        }
      }
    };

    void startLiveSession();

    return () => {
      closedRef.current = true;
      pendingEndCallRef.current = false;
      if (endCallTimerRef.current) {
        window.clearTimeout(endCallTimerRef.current);
        endCallTimerRef.current = null;
      }
      window.clearInterval(timer);
      stopFallbackRecognition();
      stopTts();
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      if (audioRef.current) {
        audioRef.current.stop();
        audioRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.classList.add('jisr-live-call-open');
    return () => {
      document.body.style.overflow = prevOverflow;
      document.documentElement.classList.remove('jisr-live-call-open');
    };
  }, [open]);

  if (!open) return null;

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    mutedRef.current = next;
    if (mode === 'live') {
      audioRef.current?.setMuted(next);
      if (next) {
        wsRef.current?.readyState === WebSocket.OPEN && wsRef.current.send(JSON.stringify({ type: 'audioEnd' }));
        setInputLevel(0);
        setPhase('muted');
      } else {
        setPhase(audioRef.current?.isPlaying() ? 'speaking' : 'listening');
      }
    } else {
      if (next) {
        stopFallbackRecognition();
        setPhase('muted');
      } else {
        setPhase('listening');
        startFallbackRecognition();
      }
    }
  };

  const handleSelectVoice = (nextVoice: LiveVoiceId) => {
    setVoice(nextVoice);
    voiceRef.current = nextVoice;
    setPreferredVoice(nextVoice);
    setVoiceSheetOpen(false);
    if (mode === 'live' && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      audioRef.current?.flushPlayback();
      readyRef.current = false;
      setPhase('connecting');
      wsRef.current.send(JSON.stringify({ type: 'voice', voice: nextVoice }));
    }
  };

  const toggleSmartMode = () => {
    const next: 'deep' | 'fast' = smartMode === 'deep' ? 'fast' : 'deep';
    setSmartMode(next);
    smartModeRef.current = next;
    if (mode === 'live' && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      audioRef.current?.flushPlayback();
      readyRef.current = false;
      setPhase('connecting');
      wsRef.current.send(JSON.stringify({ type: 'mode', smartMode: next }));
    }
  };

  const togglePcScreen = () => {
    const next = !showPcScreen;
    setShowPcScreen(next);
    if (!next) {
      setPcExpanded(false);
      if (startedRtcHereRef.current) {
        startedRtcHereRef.current = false;
        rtcSessionManager.stopByUser();
      }
    } else if (pcDesktop && pcDesktop.online && pcDesktop.permissions.view) {
      const cur = rtcSessionManager.getSnapshot();
      if (cur.purpose !== 'desktop' || (cur.phase !== 'connected' && cur.phase !== 'connecting' && cur.phase !== 'requesting')) {
        startedRtcHereRef.current = true;
        void rtcSessionManager.start(pcDesktop, 'desktop', { pcAudio: false });
      }
    }
  };

  const handleConfirmDecision = (approve: boolean) => {
    if (!confirmBanner) return;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'confirm',
          token: confirmBanner.token,
          approve,
        })
      );
    }
    setConfirmBanner(null);
  };

  const handleSendTyped = (e: React.FormEvent) => {
    e.preventDefault();
    const txt = typedText.trim();
    if (!txt) return;
    setTypedText('');
    if (mode === 'live') {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && readyRef.current) {
        audioRef.current?.flushPlayback();
        appendOrUpdateCaption('user', txt, true, false);
        wsRef.current.send(JSON.stringify({ type: 'text', text: txt }));
      }
    } else {
      void sendFallbackTurn(txt);
    }
  };

  const statusText = (() => {
    if (phase === 'connecting') return 'جارٍ الاتصال…';
    if (phase === 'tool') return 'جارٍ تنفيذ طلب على الكمبيوتر…';
    if (phase === 'speaking') return 'يتحدث…';
    if (phase === 'muted') return 'الميكروفون مكتوم';
    return mode === 'fallback' ? 'متصل محليًا — يستمع' : 'متصل — يستمع';
  })();

  const activeVoiceMeta = LIVE_VOICES.find((v) => v.id === voice) ?? LIVE_VOICES[0];
  const orbAmp = Math.max(inputLevel, outputLevel);
  const barMultipliers = [0.45, 0.85, 1.0, 0.78, 0.52];

  const overlay = (
    <div
      className="live-call-overlay"
      data-phase={phase}
      data-testid="live-call-screen"
      onClick={() => audioRef.current?.unlockAudioContext()}
    >
      <div className="live-call-ambient" aria-hidden="true" />

      {/* Top Glass Bar */}
      <div className="live-call-top">
        <div className="live-status-pill" data-testid="live-call-status">
          <span className="live-status-dot" />
          <span>{statusText}</span>
        </div>

        <div className="live-meta-pills">
          <button
            type="button"
            className={`live-smart-pill ${smartMode === 'deep' ? 'deep' : ''}`}
            data-testid="live-call-smart-mode-btn"
            onClick={toggleSmartMode}
            title="التبديل بين الذكاء الفائق (التفكير العميق) والاستجابة السريعة"
          >
            <Brain size={14} />
            <span>{smartMode === 'deep' ? 'ذكاء فائق' : 'سريع'}</span>
          </button>
          <div className="live-timer-pill ltr-inline" data-testid="live-call-timer">
            {formatTimer(elapsedSec)}
          </div>
        </div>
      </div>

      {/* Center Stage: Live PC Screen + Luminous Orb & Live Arabic Captions */}
      <div className={`live-call-stage ${showPcScreen ? 'with-screen' : ''} ${pcExpanded ? 'screen-expanded' : ''}`}>
        {cameraOn && (
          <div
            style={{
              position: 'relative',
              width: '100%',
              maxWidth: 380,
              borderRadius: 18,
              overflow: 'hidden',
              border: '1px solid rgba(100,210,255,0.45)',
              background: '#050810',
              boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
            }}
          >
            <video
              ref={cameraVideoRef}
              autoPlay
              playsInline
              muted
              style={{ width: '100%', maxHeight: 210, objectFit: 'cover', display: 'block' }}
            />
            <div
              className="row-between"
              style={{
                position: 'absolute',
                bottom: 8,
                left: 8,
                right: 8,
                padding: '4px 8px',
                borderRadius: 12,
                background: 'rgba(10,14,24,0.72)',
                backdropFilter: 'blur(10px)',
              }}
            >
              <span style={{ fontSize: '0.74rem', color: '#64d2ff', fontWeight: 600 }}>
                كاميرا جسر الحية
              </span>
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ padding: '3px 8px', fontSize: '0.72rem' }}
                  onClick={sendCameraFrameNow}
                >
                  التقط الآن
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ padding: '3px 8px' }}
                  onClick={() => setCameraFacing((f) => (f === 'environment' ? 'user' : 'environment'))}
                  aria-label="تبديل الكاميرا"
                >
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>
          </div>
        )}

        {showPcScreen && (
          <div className={`live-pc-panel ${pcExpanded ? 'expanded' : ''}`} data-testid="live-call-pc-screen">
            <div className="live-pc-panel-bar">
              <div className="row" style={{ gap: 6, minInlineSize: 0 }}>
                <Monitor size={14} color="#64d2ff" />
                <span className="live-pc-title">
                  {pcDesktop?.name || 'شاشة الكمبيوتر'}
                  {rtcSnap.phase === 'connected' ? ' · مباشر' : rtcSnap.phase === 'connecting' || rtcSnap.phase === 'requesting' ? ' · جارٍ البث…' : ''}
                </span>
              </div>
              <div className="row" style={{ gap: 5 }}>
                {sortedMonitors.length >= 2 &&
                  sortedMonitors.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`live-pc-mini-btn ${activeMonitorId === m.id ? 'active' : ''}`}
                      onClick={() => setSelectedMonitorId(m.id)}
                    >
                      ش{m.windowsNumber}
                    </button>
                  ))}
                <button
                  type="button"
                  className={`live-pc-mini-btn ${aiVisionEnabled ? 'vision-on' : ''}`}
                  onClick={() => setAiVisionEnabled((v) => !v)}
                  title={aiVisionEnabled ? 'المتحدث يرى الشاشة مباشرة' : 'تفعيل رؤية الشاشة للمتحدث'}
                >
                  {aiVisionEnabled ? <Eye size={13} /> : <EyeOff size={13} />}
                  <span>عين الذكاء</span>
                </button>
                <button
                  type="button"
                  className="live-pc-mini-btn"
                  onClick={() => setPcExpanded((e) => !e)}
                  aria-label={pcExpanded ? 'تصغير الشاشة' : 'تكبير الشاشة'}
                >
                  {pcExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                </button>
              </div>
            </div>

            <div className="live-pc-video-wrap">
              {activePcStream ? (
                <video
                  ref={videoElRef}
                  autoPlay
                  playsInline
                  muted
                  className="live-pc-video"
                />
              ) : (
                <div className="live-pc-placeholder">
                  <Monitor size={24} color="rgba(100,210,255,0.72)" />
                  <span>
                    {!pcDesktop
                      ? 'لم يتم ربط كمبيوتر بعد — اربطه من الإعدادات لعرض الشاشة هنا.'
                      : !pcDesktop.online
                        ? 'الكمبيوتر غير متصل حاليًا — افتح برنامج جسر على Windows.'
                        : rtcSnap.phase === 'failed'
                          ? rtcSnap.phaseReason || 'تعذّر بدء بث الشاشة'
                          : 'جارٍ تشغيل بث شاشة الكمبيوتر المباشر…'}
                  </span>
                  {pcDesktop?.online && (rtcSnap.phase === 'failed' || rtcSnap.phase === 'ended' || rtcSnap.phase === 'idle') && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        startedRtcHereRef.current = true;
                        void rtcSessionManager.start(pcDesktop, 'desktop', { pcAudio: false });
                      }}
                    >
                      إعادة فتح الشاشة
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {!pcExpanded && (
          <div className={`live-voice-row ${showPcScreen ? 'compact' : ''}`}>
            <div
              className={`live-orb-wrap ${showPcScreen ? 'compact' : ''}`}
              style={{ ['--orb-amp' as string]: orbAmp.toFixed(3) }}
            >
              <div className="live-orb-ring ring-3" />
              <div className="live-orb-ring ring-2" />
              <div className="live-orb-ring ring-1" />
              <div className="live-orb-core">
                <div className="live-orb-shimmer" />
                <div className="live-wave-bars" aria-hidden="true">
                  {barMultipliers.map((mult, idx) => {
                    const base = phase === 'connecting' ? 10 : 7;
                    const height = Math.round(base + orbAmp * (showPcScreen ? 20 : 34) * mult);
                    return (
                      <span
                        key={idx}
                        className="live-wave-bar"
                        style={{ blockSize: `${Math.min(showPcScreen ? 26 : 44, Math.max(6, height))}px` }}
                      />
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="live-persona-caption" style={{ textAlign: showPcScreen ? 'start' : 'center' }}>
              <div className="live-persona-name">المتحدث الذكي — جسر</div>
              <div className="live-persona-sub">
                {activeVoiceMeta.nameAr} · {mode === 'fallback' ? 'الوضع البديل' : smartMode === 'deep' ? 'تفكير عميق' : 'صوت عصبي فوري'}
                {activeToolName ? ` · ${activeToolName}` : ''}
              </div>
            </div>
          </div>
        )}

        {notice && <div className="live-error-pill">{notice}</div>}

        <div
          ref={captionsBoxRef}
          className={`live-captions-box ${showPcScreen ? 'compact' : ''}`}
          data-testid="live-call-captions"
        >
          {captions.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'rgba(255,255,255,0.6)', fontSize: '0.86rem', paddingBlock: 10 }}>
              <Sparkles size={15} style={{ verticalAlign: 'middle', marginInlineEnd: 6 }} />
              تحدّث بطبيعية بالعربية — يمكنك مقاطعة المتحدث في أي لحظة أو طلب تنفيذ أوامر على كمبيوترك.
            </div>
          ) : (
            captions.map((c) => (
              <div key={c.id} className={`live-caption-line ${c.role}`}>
                <span className="live-caption-role">{c.role === 'user' ? 'أنت' : 'جسر'}</span>
                <span>{c.text}</span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Confirmation Banner for Sensitive PC Tools */}
      {confirmBanner && (
        <div className="live-confirm-banner" data-testid="live-call-confirm-banner">
          <div className="row" style={{ gap: 8 }}>
            <ShieldAlert size={20} color="#ffd60a" />
            <strong>تأكيد إجراء على الكمبيوتر</strong>
          </div>
          <div style={{ fontSize: '0.9rem', lineHeight: 1.45 }}>{confirmBanner.summary}</div>
          <div className="live-confirm-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => handleConfirmDecision(false)}
            >
              إلغاء
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => handleConfirmDecision(true)}
            >
              تأكيد التنفيذ
            </button>
          </div>
        </div>
      )}

      {/* Optional Quick Text Interjection Bar */}
      {showTextBar && (
        <form className="live-text-bar" onSubmit={handleSendTyped}>
          <input
            className="live-text-input"
            value={typedText}
            onChange={(e) => setTypedText(e.target.value)}
            placeholder="اكتب مداخلة سريعة للمتحدث..."
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            style={{ borderRadius: 999 }}
            disabled={!typedText.trim()}
            aria-label="إرسال"
          >
            <Send size={15} />
          </button>
        </form>
      )}

      {/* Bottom Glass Controls */}
      <div className="live-call-dock">
        <button
          type="button"
          className={`live-dock-btn ${muted ? 'active' : ''}`}
          data-testid="live-call-mute-btn"
          onClick={toggleMute}
          aria-label={muted ? 'إلغاء الكتم' : 'كتم الميكروفون'}
        >
          {muted ? <MicOff size={21} /> : <Mic size={21} />}
          <span className="live-dock-btn-label">{muted ? 'مكتوم' : 'كتم'}</span>
        </button>

        <button
          type="button"
          className={`live-dock-btn ${cameraOn ? 'active' : ''}`}
          data-testid="live-call-camera-btn"
          onClick={() => setCameraOn((v) => !v)}
          aria-label={cameraOn ? 'إيقاف كاميرا جسر' : 'تشغيل كاميرا جسر'}
        >
          {cameraOn ? <Camera size={20} /> : <CameraOff size={20} />}
          <span className="live-dock-btn-label">{cameraOn ? 'إيقاف الكام' : 'كاميرا'}</span>
        </button>

        <button
          type="button"
          className={`live-dock-btn ${showPcScreen ? 'active' : ''}`}
          data-testid="live-call-screen-btn"
          onClick={togglePcScreen}
          aria-label={showPcScreen ? 'إخفاء شاشة الكمبيوتر' : 'إظهار شاشة الكمبيوتر'}
        >
          {showPcScreen ? <Monitor size={20} /> : <MonitorOff size={20} />}
          <span className="live-dock-btn-label">{showPcScreen ? 'إخفاء الشاشة' : 'شاشة PC'}</span>
        </button>

        <button
          type="button"
          className={`live-dock-btn ${voiceSheetOpen ? 'active' : ''}`}
          data-testid="live-call-voice-btn"
          onClick={() => setVoiceSheetOpen(true)}
          aria-label="اختيار الصوت"
        >
          <AudioLines size={21} />
          <span className="live-dock-btn-label">الصوت</span>
        </button>

        <button
          type="button"
          className={`live-dock-btn ${showTextBar ? 'active' : ''}`}
          onClick={() => setShowTextBar((v) => !v)}
          aria-label="إدخال نصي"
        >
          <Keyboard size={20} />
          <span className="live-dock-btn-label">كتابة</span>
        </button>

        <button
          type="button"
          className="live-end-btn"
          data-testid="live-call-end-btn"
          onClick={onClose}
        >
          <PhoneOff size={19} />
          <span>إنهاء</span>
        </button>
      </div>

      {/* Voice Selector Glass Sheet */}
      {voiceSheetOpen && (
        <div
          className="live-sheet-backdrop"
          onClick={() => setVoiceSheetOpen(false)}
          data-testid="live-voice-sheet"
        >
          <div className="live-voice-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong style={{ fontSize: '1.05rem' }}>اختر صوت المتحدث الاحترافي</strong>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setVoiceSheetOpen(false)}
                aria-label="إغلاق"
              >
                <X size={18} />
              </button>
            </div>
            <div style={{ fontSize: '0.84rem', color: 'rgba(255,255,255,0.68)' }}>
              يُطبّق الصوت المختار فورًا على الاتصال المباشر وعلى قراءة ردود المساعد.
            </div>
            <div className="col" style={{ gap: 8 }}>
              {LIVE_VOICES.map((v) => {
                const selected = v.id === voice;
                return (
                  <button
                    key={v.id}
                    type="button"
                    className={`live-voice-option ${selected ? 'selected' : ''}`}
                    data-testid={`live-voice-opt-${v.id}`}
                    onClick={() => handleSelectVoice(v.id)}
                  >
                    <div className="col" style={{ gap: 2 }}>
                      <strong>{v.nameAr}</strong>
                      <span style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.72)' }}>
                        {v.descAr}
                      </span>
                    </div>
                    {selected && <Check size={18} color="#64d2ff" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay;
};
