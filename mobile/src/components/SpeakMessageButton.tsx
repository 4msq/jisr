import React, { useEffect, useState } from 'react';
import { Square, Volume2 } from 'lucide-react';
import { onSpeakingChange, speak, stop } from '../lib/tts';

export interface SpeakMessageButtonProps {
  text: string;
  messageId: string;
}

export const SpeakMessageButton: React.FC<SpeakMessageButtonProps> = ({ text, messageId }) => {
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    return onSpeakingChange((speaking, id) => {
      setActiveId(speaking ? id : null);
    });
  }, []);

  const isThisSpeaking = activeId === messageId;

  return (
    <button
      type="button"
      className="icon-btn"
      data-testid={`speak-msg-${messageId}`}
      aria-label={isThisSpeaking ? 'إيقاف القراءة الصوتية' : 'استماع للرد صوتيًا'}
      title={isThisSpeaking ? 'إيقاف القراءة' : 'استماع للرد'}
      style={{
        inlineSize: 28,
        blockSize: 28,
        minInlineSize: 28,
        minBlockSize: 28,
        padding: 0,
        borderRadius: 999,
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (isThisSpeaking) {
          stop();
        } else {
          void speak(text, { id: messageId });
        }
      }}
    >
      {isThisSpeaking ? <Square size={12} /> : <Volume2 size={14} />}
    </button>
  );
};
