import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Phone, PhoneOff } from 'lucide-react';
import { apiFetch, phoneWs } from '../lib/api';
import { LiveAudioEngine } from '../lib/liveAudio';
import { LiveCallScreen } from './LiveCallScreen';

interface IncomingCallPayload {
  callId: string;
  topic: string;
  reason: string;
}

function playSoftRingPulse() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.12 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.12 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.38);
    });
    window.setTimeout(() => void ctx.close().catch(() => {}), 900);
  } catch {
    // ignore autoplay restriction before user gesture
  }
}

export const GlobalIncomingCallOverlay: React.FC = () => {
  const [incoming, setIncoming] = useState<IncomingCallPayload | null>(null);
  const [activeCallOpen, setActiveCallOpen] = useState(false);
  const [activePrompt, setActivePrompt] = useState<string | null>(null);
  const prewarmedRef = useRef<LiveAudioEngine | null>(null);

  // 1. Detect ?autocall=1&topic=... when user taps a ringing Bark / Push notification
  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('autocall') === '1') {
        const topic = sp.get('topic')?.trim() || 'لديك تنبيه مهم من جسر';
        const reason = sp.get('reason')?.trim() || 'reminder';
        const callId = sp.get('callId')?.trim() || `url_${Date.now()}`;
        setIncoming({
          callId,
          topic,
          reason,
        });
        void apiFetch('/api/calls/ring-ack', {
          method: 'POST',
          body: JSON.stringify({ callId }),
        }).catch(() => {});
        // Clean query params so refreshing later doesn't re-trigger
        sp.delete('autocall');
        sp.delete('topic');
        sp.delete('reason');
        sp.delete('callId');
        const nextUrl = `${window.location.pathname}${sp.toString() ? `?${sp.toString()}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', nextUrl);
      }
    } catch {
      // ignore
    }
  }, []);

  // 2. Listen for live WebSocket incoming.call pushes AND Service Worker notification clicks
  useEffect(() => {
    const unsubWs = phoneWs.onMessage((msg) => {
      const m = msg as { type?: string; callId?: string; topic?: string; reason?: string };
      if (m.type === 'incoming.call' && m.topic) {
        setIncoming({
          callId: m.callId || `ws_${Date.now()}`,
          topic: m.topic,
          reason: m.reason || 'reminder',
        });
        playSoftRingPulse();
      }
    });
    const onSwMsg = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; topic?: string; reason?: string } | undefined;
      if (data?.type === 'JISR_INCOMING_CALL' && data.topic) {
        setIncoming({
          callId: `sw_${Date.now()}`,
          topic: data.topic,
          reason: data.reason || 'reminder',
        });
        playSoftRingPulse();
      }
    };
    navigator.serviceWorker?.addEventListener?.('message', onSwMsg);
    return () => {
      unsubWs();
      navigator.serviceWorker?.removeEventListener?.('message', onSwMsg);
    };
  }, []);

  // Periodic gentle ring while incoming call overlay is visible
  useEffect(() => {
    if (!incoming || activeCallOpen) return;
    const id = window.setInterval(() => playSoftRingPulse(), 3200);
    return () => window.clearInterval(id);
  }, [incoming, activeCallOpen]);

  const handleAnswer = () => {
    if (!incoming) return;
    const topic = incoming.topic;
    void apiFetch('/api/calls/ring-ack', {
      method: 'POST',
      body: JSON.stringify({ callId: incoming.callId }),
    }).catch(() => {});
    const prompt = `[اتصلتَ أنت (جسر) بالمستخدم للتو لتنبيهه بهذا الموضوع: «${topic}». ابدأ فورًا بترحيب ودود ومباشر وأخبره بالتنبيه بوضوح تام، ثم اسأله إذا يحتاج منك تنفيذ أي شيء على الكمبيوتر أو الإجابة عن أي سؤال — وتفاعل معه بكامل ذكائك وصلاحياتك.]`;

    // Unlock iOS WebAudio inside direct tap gesture!
    const engine = new LiveAudioEngine({ onAudioChunk: () => {} });
    engine.unlockAudioContext();
    prewarmedRef.current = engine;

    setIncoming(null);
    setActivePrompt(prompt);
    setActiveCallOpen(true);
  };

  const handleDecline = () => {
    if (incoming) {
      void apiFetch('/api/calls/ring-ack', {
        method: 'POST',
        body: JSON.stringify({ callId: incoming.callId }),
      }).catch(() => {});
    }
    setIncoming(null);
  };

  const handleCloseLive = () => {
    setActiveCallOpen(false);
    setActivePrompt(null);
    prewarmedRef.current = null;
  };

  return (
    <>
      {incoming &&
        !activeCallOpen &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="مكالمة واردة من جسر"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 99999,
              background: 'radial-gradient(circle at 50% 25%, rgba(14, 165, 233, 0.34), rgba(5, 8, 20, 0.96) 65%)',
              backdropFilter: 'blur(24px)',
              WebkitBackdropFilter: 'blur(24px)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: 'max(56px, env(safe-area-inset-top)) 24px max(44px, env(safe-area-inset-bottom))',
              color: '#fff',
              textAlign: 'center',
              direction: 'rtl',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, marginTop: 24 }}>
              <div
                style={{
                  width: 96,
                  height: 96,
                  borderRadius: '50%',
                  background: 'linear-gradient(135deg, #0ea5e9, #6366f1)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 0 0 14px rgba(56, 189, 248, 0.16), 0 0 42px rgba(56, 189, 248, 0.55)',
                }}
              >
                <AudioLines size={44} color="#fff" />
              </div>
              <div style={{ fontSize: '0.92rem', opacity: 0.8, letterSpacing: '0.02em' }}>
                مكالمة ذكية تفاعلية واردة
              </div>
              <h2 style={{ margin: 0, fontSize: '1.85rem', fontWeight: 700 }}>جسر يتصل بك</h2>
              <div
                style={{
                  marginTop: 8,
                  maxWidth: 340,
                  padding: '12px 16px',
                  borderRadius: 16,
                  background: 'rgba(255,255,255,0.09)',
                  border: '1px solid rgba(255,255,255,0.16)',
                  fontSize: '0.98rem',
                  lineHeight: 1.55,
                }}
              >
                {incoming.topic}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 44, width: '100%' }}>
              <button
                type="button"
                onClick={handleDecline}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 8,
                  background: 'none',
                  border: 'none',
                  color: '#fff',
                  cursor: 'pointer',
                }}
              >
                <span
                  style={{
                    width: 68,
                    height: 68,
                    borderRadius: '50%',
                    background: '#ff3b30',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 10px 26px rgba(255, 59, 48, 0.4)',
                  }}
                >
                  <PhoneOff size={28} color="#fff" />
                </span>
                <span style={{ fontSize: '0.88rem', opacity: 0.9 }}>إغلاق</span>
              </button>

              <button
                type="button"
                onClick={handleAnswer}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 8,
                  background: 'none',
                  border: 'none',
                  color: '#fff',
                  cursor: 'pointer',
                }}
              >
                <span
                  style={{
                    width: 76,
                    height: 76,
                    borderRadius: '50%',
                    background: 'linear-gradient(135deg, #22c55e, #16a34a)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 0 0 10px rgba(34, 197, 94, 0.22), 0 12px 30px rgba(34, 197, 94, 0.5)',
                  }}
                >
                  <Phone size={32} color="#fff" />
                </span>
                <span style={{ fontSize: '0.94rem', fontWeight: 700 }}>ردّ وتحدّث مع جسر</span>
              </button>
            </div>
          </div>,
          document.body
        )}

      <LiveCallScreen
        open={activeCallOpen}
        onClose={handleCloseLive}
        prewarmedAudio={prewarmedRef.current}
        initialPrompt={activePrompt}
      />
    </>
  );
};
