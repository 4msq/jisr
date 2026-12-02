import { ensurePhoneIdentity, resolveApiUrl } from './api';

export type LiveVoiceId = 'Orus' | 'Charon' | 'Kore' | 'Aoede' | 'Puck' | 'Fenrir';

export interface VoiceOption {
  id: LiveVoiceId;
  nameAr: string;
  descAr: string;
  tone: 'male' | 'female';
}

export const LIVE_VOICES: VoiceOption[] = [
  { id: 'Orus', nameAr: 'أورس (Orus)', descAr: 'صوت رجالي رصين وهادئ', tone: 'male' },
  { id: 'Charon', nameAr: 'شارون (Charon)', descAr: 'صوت عميق احترافي', tone: 'male' },
  { id: 'Kore', nameAr: 'كوري (Kore)', descAr: 'صوت نسائي واضح ومتوازن', tone: 'female' },
  { id: 'Aoede', nameAr: 'أويدي (Aoede)', descAr: 'صوت دافئ طبيعي', tone: 'female' },
  { id: 'Puck', nameAr: 'باك (Puck)', descAr: 'صوت حيوي سريع الاستجابة', tone: 'male' },
  { id: 'Fenrir', nameAr: 'فنرير (Fenrir)', descAr: 'صوت قوي وحازم', tone: 'male' },
];

const AUTO_SPEAK_KEY = 'jisr_auto_speak_v1';
const VOICE_KEY = 'jisr_preferred_voice_v1';

const speakingListeners = new Set<(speaking: boolean, id: string | null) => void>();
const autoSpeakListeners = new Set<(enabled: boolean) => void>();

let currentSpeaking = false;
let currentSpeakId: string | null = null;
let activeAbort: AbortController | null = null;
let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let speechCancelled = false;
let playbackSeq = 0;

function setSpeakingState(val: boolean, id: string | null = null) {
  currentSpeaking = val;
  currentSpeakId = val ? id : null;
  for (const fn of speakingListeners) {
    try {
      fn(currentSpeaking, currentSpeakId);
    } catch {
      // ignore
    }
  }
}

export function isSpeaking(): boolean {
  return currentSpeaking;
}

export function getSpeakingId(): string | null {
  return currentSpeakId;
}

export function onSpeakingChange(fn: (speaking: boolean, id: string | null) => void): () => void {
  speakingListeners.add(fn);
  fn(currentSpeaking, currentSpeakId);
  return () => speakingListeners.delete(fn);
}

export function getAutoSpeak(): boolean {
  try {
    return localStorage.getItem(AUTO_SPEAK_KEY) === '1';
  } catch {
    return false;
  }
}

export function setAutoSpeak(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_SPEAK_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  for (const fn of autoSpeakListeners) {
    try {
      fn(enabled);
    } catch {
      // ignore
    }
  }
}

export function onAutoSpeakChange(fn: (enabled: boolean) => void): () => void {
  autoSpeakListeners.add(fn);
  fn(getAutoSpeak());
  return () => autoSpeakListeners.delete(fn);
}

export function getPreferredVoice(): LiveVoiceId {
  try {
    const saved = localStorage.getItem(VOICE_KEY);
    if (saved && LIVE_VOICES.some((v) => v.id === saved)) {
      return saved as LiveVoiceId;
    }
  } catch {
    // ignore
  }
  return 'Orus';
}

export function setPreferredVoice(voice: LiveVoiceId): void {
  try {
    localStorage.setItem(VOICE_KEY, voice);
  } catch {
    // ignore
  }
}

export function sanitizeTextForTts(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[#*_~>|]/g, ' ')
    // Strip common emoji ranges while keeping Arabic, Latin, numbers, and punctuation
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIntoChunks(text: string, maxLen = 190): string[] {
  const sentences = text
    .split(/(?<=[.!؟?\n؛])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let buf = '';
  for (const s of sentences) {
    if (!buf) {
      buf = s;
    } else if (buf.length + 1 + s.length <= maxLen) {
      buf += ' ' + s;
    } else {
      chunks.push(buf);
      buf = s;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.length > 0 ? chunks : [text];
}

function pickBestArabicVoice(): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return null;

  const arVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('ar'));
  if (arVoices.length === 0) return null;

  const preferredNames = ['majed', 'maged', 'tarik', 'hoda', 'naayf', 'laila', 'google', 'siri'];
  for (const name of preferredNames) {
    const found = arVoices.find((v) => v.name.toLowerCase().includes(name));
    if (found) return found;
  }
  const saVoice = arVoices.find((v) => v.lang.toLowerCase().includes('sa'));
  return saVoice ?? arVoices[0];
}

export function stop(): void {
  playbackSeq++;
  speechCancelled = true;

  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch {
      // ignore
    }
    activeAbort = null;
  }

  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.src = '';
    } catch {
      // ignore
    }
    activeAudio = null;
  }

  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl);
    } catch {
      // ignore
    }
    activeObjectUrl = null;
  }

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }

  setSpeakingState(false, null);
}

async function speakWithBrowserSynthesis(text: string, seq: number): Promise<void> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  const chunks = splitIntoChunks(text);
  const voice = pickBestArabicVoice();

  for (const chunk of chunks) {
    if (speechCancelled || seq !== playbackSeq) return;
    await new Promise<void>((resolve) => {
      try {
        const utt = new SpeechSynthesisUtterance(chunk);
        utt.lang = voice?.lang || 'ar-SA';
        if (voice) utt.voice = voice;
        utt.rate = 1.02;
        utt.pitch = 1.0;
        utt.onend = () => resolve();
        utt.onerror = () => resolve();
        window.speechSynthesis.speak(utt);
      } catch {
        resolve();
      }
    });
  }
}

export interface SpeakOptions {
  voice?: LiveVoiceId;
  id?: string;
  forceBrowser?: boolean;
  onStart?: () => void;
  onEnd?: () => void;
}

export async function speak(text: string, opts: SpeakOptions = {}): Promise<void> {
  const clean = sanitizeTextForTts(text);
  if (!clean) return;

  stop();
  const mySeq = playbackSeq;
  speechCancelled = false;
  const speakId = opts.id ?? `tts_${mySeq}`;
  const voice = opts.voice ?? getPreferredVoice();

  setSpeakingState(true, speakId);
  opts.onStart?.();

  let neuralSucceeded = false;

  if (!opts.forceBrowser) {
    const controller = new AbortController();
    activeAbort = controller;
    const timeout = window.setTimeout(() => controller.abort(), 16_000);
    try {
      const identity = await ensurePhoneIdentity();
      if (speechCancelled || mySeq !== playbackSeq) return;

      const res = await fetch(resolveApiUrl('/api/ai/tts'), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${identity.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: clean.slice(0, 1800), voice }),
      });

      window.clearTimeout(timeout);
      activeAbort = null;

      if (res.ok && !speechCancelled && mySeq === playbackSeq) {
        const blob = await res.blob();
        if (blob.size > 44 && !speechCancelled && mySeq === playbackSeq) {
          const url = URL.createObjectURL(blob);
          activeObjectUrl = url;
          const audio = new Audio(url);
          audio.preload = 'auto';
          activeAudio = audio;

          await new Promise<void>((resolve, reject) => {
            audio.onended = () => resolve();
            audio.onerror = () => reject(new Error('Audio playback failed'));
            const playPromise = audio.play();
            if (playPromise && typeof playPromise.then === 'function') {
              playPromise.catch(reject);
            }
          });
          neuralSucceeded = true;
        }
      }
    } catch {
      window.clearTimeout(timeout);
      activeAbort = null;
      neuralSucceeded = false;
    } finally {
      if (activeAudio && mySeq === playbackSeq) {
        activeAudio = null;
      }
      if (activeObjectUrl && mySeq === playbackSeq) {
        URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = null;
      }
    }
  }

  if (!neuralSucceeded && !speechCancelled && mySeq === playbackSeq) {
    await speakWithBrowserSynthesis(clean, mySeq);
  }

  if (mySeq === playbackSeq) {
    setSpeakingState(false, null);
    opts.onEnd?.();
  }
}
