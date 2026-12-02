import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AudioLines, PhoneCall, Volume2, VolumeX } from 'lucide-react';
import { AssistantChatPanel } from '../components/AssistantChatPanel';
import { LiveCallScreen } from '../components/LiveCallScreen';
import { LiveAudioEngine } from '../lib/liveAudio';
import {
  getAutoSpeak,
  getPreferredVoice,
  LIVE_VOICES,
  onAutoSpeakChange,
  setAutoSpeak,
  stop as stopTts,
} from '../lib/tts';
import '../components/VoiceRecorderBar.css';

export const AssistantPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const [liveOpen, setLiveOpen] = useState(false);
  const [autoSpeak, setAutoSpeakState] = useState<boolean>(() => getAutoSpeak());
  const prewarmedRef = useRef<LiveAudioEngine | null>(null);

  useEffect(() => {
    return onAutoSpeakChange(setAutoSpeakState);
  }, []);

  useEffect(() => {
    if (searchParams.get('live') === '1') {
      setLiveOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('live');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const handleStartLiveCall = () => {
    stopTts();
    // Unlock iOS WebKit AudioContext synchronously inside the user tap gesture
    try {
      const pre = new LiveAudioEngine({ onAudioChunk: () => {} });
      pre.unlockAudioContext();
      prewarmedRef.current = pre;
    } catch {
      prewarmedRef.current = null;
    }
    setLiveOpen(true);
  };

  const handleCloseLiveCall = () => {
    setLiveOpen(false);
    if (prewarmedRef.current) {
      prewarmedRef.current.stop();
      prewarmedRef.current = null;
    }
  };

  const toggleAutoSpeak = () => {
    const next = !autoSpeak;
    setAutoSpeak(next);
    if (!next) stopTts();
  };

  const activeVoice = LIVE_VOICES.find((v) => v.id === getPreferredVoice()) ?? LIVE_VOICES[0];

  return (
    <div className="assistant-page-layout">
      {/* Compact Unified Liquid Glass Live Voice + Auto-Speak Top Bar */}
      <div className="assistant-live-card" data-testid="live-call-card">
        <div className="row" style={{ gap: 10, minInlineSize: 0, flex: 1 }}>
          <div className="assistant-live-orb-mini" aria-hidden="true">
            <AudioLines size={20} />
          </div>
          <div className="col" style={{ gap: 1, minInlineSize: 0 }}>
            <strong style={{ fontSize: '0.93rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              المتحدث الذكي
            </strong>
            <span className="muted" style={{ fontSize: '0.75rem', lineHeight: 1.3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {activeVoice.nameAr.split(' ')[0]} · تحكم فوري بالبي سي
            </span>
          </div>
        </div>

        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className={`assistant-autospeak-icon ${autoSpeak ? 'on' : ''}`}
            data-testid="auto-speak-toggle"
            onClick={toggleAutoSpeak}
            aria-label={autoSpeak ? 'إيقاف النطق التلقائي للردود' : 'تفعيل النطق التلقائي للردود'}
            title={autoSpeak ? 'النطق التلقائي للردود: مُفعّل' : 'النطق التلقائي للردود: متوقف'}
          >
            {autoSpeak ? <Volume2 size={16} /> : <VolumeX size={16} />}
          </button>

          <button
            type="button"
            className="assistant-live-btn"
            data-testid="live-call-launch-btn"
            onClick={handleStartLiveCall}
          >
            <PhoneCall size={15} />
            <span>اتصال مباشر</span>
          </button>
        </div>
      </div>

      <AssistantChatPanel />

      <LiveCallScreen
        open={liveOpen}
        onClose={handleCloseLiveCall}
        prewarmedAudio={prewarmedRef.current}
      />
    </div>
  );
};
