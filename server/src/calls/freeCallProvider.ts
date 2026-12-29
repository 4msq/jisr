import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, type ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';

const FREE_CALL_SETTINGS_PATH = path.join(DATA_DIR, 'free-call-settings.json');

export interface FreeCallSettings {
  telegramUsername: string;
  barkKey: string;
  enableForReminders: boolean;
  enableForAlerts: boolean;
  preferredAppUrl: string;
  nativeRingPulses: number;
  updatedAt?: string;
}

const DEFAULT_SETTINGS: FreeCallSettings = {
  telegramUsername: '',
  barkKey: '',
  enableForReminders: true,
  enableForAlerts: true,
  preferredAppUrl: '',
  nativeRingPulses: 3,
};

const pendingRingTimers = new Map<string, NodeJS.Timeout[]>();

export function cancelPendingRingPulses(callId?: string): number {
  let cancelled = 0;
  if (callId) {
    const timers = pendingRingTimers.get(callId);
    if (timers) {
      for (const t of timers) clearTimeout(t);
      cancelled += timers.length;
      pendingRingTimers.delete(callId);
    }
    return cancelled;
  }
  for (const [id, timers] of pendingRingTimers.entries()) {
    for (const t of timers) clearTimeout(t);
    cancelled += timers.length;
    pendingRingTimers.delete(id);
  }
  return cancelled;
}

export function getFreeCallSettings(config?: ServerConfig): FreeCallSettings {
  const defaultUrl = (config?.tailscaleUrl || config?.lanUrl || config?.publicUrl || '').replace(/\/+$/, '');
  const envBark = String(process.env.BARK_KEY || '').trim();
  const envTg = normalizeTelegramUsername(String(process.env.TELEGRAM_USERNAME || ''));
  if (process.env.VITEST === 'true') {
    return { ...DEFAULT_SETTINGS, preferredAppUrl: defaultUrl };
  }
  try {
    if (fs.existsSync(FREE_CALL_SETTINGS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(FREE_CALL_SETTINGS_PATH, 'utf8')) as Partial<FreeCallSettings>;
      return {
        telegramUsername: normalizeTelegramUsername(parsed.telegramUsername || '') || envTg,
        barkKey: String(parsed.barkKey || '').trim() || envBark,
        enableForReminders: parsed.enableForReminders !== false,
        enableForAlerts: parsed.enableForAlerts !== false,
        preferredAppUrl: String(parsed.preferredAppUrl || defaultUrl).trim().replace(/\/+$/, ''),
        nativeRingPulses: Math.max(1, Math.min(5, Number(parsed.nativeRingPulses ?? 3) || 3)),
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    // ignore corrupt file
  }
  return {
    ...DEFAULT_SETTINGS,
    telegramUsername: envTg,
    barkKey: envBark,
    preferredAppUrl: defaultUrl,
  };
}

export function normalizeTelegramUsername(raw: string): string {
  const cleaned = raw.trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@+/, '').trim();
  return cleaned ? `@${cleaned}` : '';
}

export function saveFreeCallSettings(patch: Partial<FreeCallSettings>, config?: ServerConfig): FreeCallSettings {
  const cur = getFreeCallSettings(config);
  const next: FreeCallSettings = {
    telegramUsername:
      patch.telegramUsername !== undefined
        ? normalizeTelegramUsername(patch.telegramUsername)
        : cur.telegramUsername,
    barkKey: patch.barkKey !== undefined ? String(patch.barkKey).trim() : cur.barkKey,
    enableForReminders:
      patch.enableForReminders !== undefined ? Boolean(patch.enableForReminders) : cur.enableForReminders,
    enableForAlerts: patch.enableForAlerts !== undefined ? Boolean(patch.enableForAlerts) : cur.enableForAlerts,
    preferredAppUrl:
      patch.preferredAppUrl !== undefined
        ? String(patch.preferredAppUrl).trim().replace(/\/+$/, '')
        : cur.preferredAppUrl,
    nativeRingPulses:
      patch.nativeRingPulses !== undefined
        ? Math.max(1, Math.min(5, Math.round(Number(patch.nativeRingPulses) || 3)))
        : cur.nativeRingPulses,
    updatedAt: new Date().toISOString(),
  };

  if (process.env.VITEST !== 'true') {
    fs.mkdirSync(path.dirname(FREE_CALL_SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(FREE_CALL_SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8');
  }
  return next;
}

export function hasExternalFreeCallConfigured(settings: FreeCallSettings): boolean {
  return Boolean(settings.telegramUsername || settings.barkKey);
}

export function buildInteractiveCallUrl(baseUrl: string, topic: string, reason = 'reminder'): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({
    autocall: '1',
    topic: topic.slice(0, 180),
    reason: reason.slice(0, 40),
  });
  return `${cleanBase}/?${qs.toString()}`;
}

export function normalizeBarkEndpoint(rawInput: string): { endpoint: string | null; error?: string } {
  const raw = rawInput.trim();
  if (!raw) return { endpoint: null, error: 'مفتاح Bark غير مُدخل' };

  // Extract URL even if user pasted a full `curl -X GET 'https://api.day.app/KEY/...'` snippet
  const urlMatch = raw.match(/https?:\/\/[^\s'"]+/i);
  if (urlMatch) {
    try {
      const u = new URL(urlMatch[0]);
      const segments = u.pathname.split('/').filter(Boolean);
      const firstSeg = segments[0] || '';
      if (!firstSeg || /^your[_-]?key$/i.test(firstSeg)) {
        return {
          endpoint: null,
          error: 'هذا رابط المثال (YOUR_KEY) — افتح تطبيق Bark وانسخ المفتاح/الرابط الحقيقي من أعلى التطبيق.',
        };
      }
      return { endpoint: `${u.origin}/${encodeURIComponent(firstSeg)}` };
    } catch {
      return { endpoint: null, error: 'صيغة رابط Bark غير صالحة' };
    }
  }

  const keyOnly = raw.replace(/^\/+|\/+$/g, '').split('/')[0] || '';
  if (!keyOnly || /^your[_-]?key$/i.test(keyOnly) || /\s/.test(keyOnly)) {
    return {
      endpoint: null,
      error: 'هذا ليس مفتاح Bark صالحًا — افتح تطبيق Bark وانسخ الرابط أو المفتاح الحقيقي من أعلى الشاشة.',
    };
  }
  return { endpoint: `https://api.day.app/${encodeURIComponent(keyOnly)}` };
}

async function sendBarkCriticalRing(
  barkKeyOrUrl: string,
  title: string,
  body: string,
  liveCallUrl: string,
  iconUrl?: string
): Promise<{ ok: boolean; error?: string }> {
  const parsed = normalizeBarkEndpoint(barkKeyOrUrl);
  if (!parsed.endpoint) {
    return { ok: false, error: parsed.error || 'مفتاح Bark غير صالح' };
  }
  const endpoint = `${parsed.endpoint}?call=1&sound=ringtone&level=critical&volume=10`;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      signal: ac.signal,
      body: JSON.stringify({
        title,
        subtitle: 'مكالمة صوتية ذكية',
        body,
        level: 'critical',
        volume: 10,
        call: '1',
        sound: 'ringtone',
        group: 'جسر',
        isArchive: '1',
        ...(iconUrl ? { icon: iconUrl } : {}),
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, error: `Bark HTTP ${res.status}: ${txt.slice(0, 120)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Bark network error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendBarkInstantMessage(
  config: ServerConfig,
  title: string,
  body: string,
  targetPath = '/budget'
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  if (process.env.VITEST === 'true') return { ok: true, skipped: true };
  const settings = getFreeCallSettings(config);
  if (!settings.barkKey) return { ok: false, skipped: true };
  const parsed = normalizeBarkEndpoint(settings.barkKey);
  if (!parsed.endpoint) return { ok: false, error: parsed.error };

  const baseUrl = (settings.preferredAppUrl || config.tailscaleUrl || config.publicUrl || '').replace(/\/+$/, '');
  const openUrl = baseUrl ? `${baseUrl}${targetPath}` : undefined;
  const iconUrl = baseUrl ? `${baseUrl}/icon-192.png` : undefined;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 7000);
  try {
    const res = await fetch(parsed.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      signal: ac.signal,
      body: JSON.stringify({
        title,
        body,
        level: 'timeSensitive',
        group: 'ميزانية جسر',
        isArchive: '1',
        ...(openUrl ? { url: openUrl } : {}),
        ...(iconUrl ? { icon: iconUrl } : {}),
      }),
    });
    if (!res.ok) return { ok: false, error: `Bark HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Bark error' };
  } finally {
    clearTimeout(timer);
  }
}

async function sendTelegramCallMeBot(
  telegramUsername: string,
  spokenText: string
): Promise<{ ok: boolean; error?: string }> {
  const user = normalizeTelegramUsername(telegramUsername);
  if (!user) return { ok: false, error: 'Telegram username not set' };

  // Strip emojis, dashes, quotes & special symbols that can crash CallMeBot's TTS voice synthesizer
  const cleanText = spokenText
    .replace(/[^\p{L}\p{N}\s،,.؟?]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 170);

  const url =
    `https://api.callmebot.com/start.php?source=web` +
    `&user=${encodeURIComponent(user)}` +
    `&text=${encodeURIComponent(cleanText || 'أهلا بك معك جسر')}` +
    `&lang=ar-XA-Standard-B&rpt=2&cc=yes`;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  try {
    const res = await fetch(url, { method: 'GET', signal: ac.signal });
    const txt = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, error: `CallMeBot HTTP ${res.status}: ${txt.slice(0, 120)}` };
    }
    if (/not\s+authorized|please\s+authorize/i.test(txt)) {
      return {
        ok: false,
        error: 'يرجى تفعيل بوت @CallMeBot_txtbot في تيليجرام مرة واحدة أولًا عبر الرابط في الإعدادات.',
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'CallMeBot network error' };
  } finally {
    clearTimeout(timer);
  }
}

export interface FreeCallDispatchResult {
  ok: boolean;
  callId: string;
  liveCallUrl: string;
  channels: {
    inAppWs: boolean;
    bark: { attempted: boolean; ok: boolean; error?: string };
    telegram: { attempted: boolean; ok: boolean; error?: string };
    webPush: boolean;
  };
}

/**
 * Rings the user's iPhone for FREE across all configured channels (Telegram CallMeBot real voice call,
 * Bark 30-second Critical Ring with 1-tap launch into full-IQ Interactive Gemini Live Call,
 * In-App Incoming Call screen via WebSocket, and Web Push).
 */
export async function dispatchFreeInteractiveCall(opts: {
  accountId: string;
  topic: string;
  spokenMessage?: string;
  reason?: 'reminder' | 'alert' | 'direct' | 'test';
  config: ServerConfig;
  hub?: WsHub;
  push?: PushService;
  settingsOverride?: FreeCallSettings;
}): Promise<FreeCallDispatchResult> {
  const settings = opts.settingsOverride ?? getFreeCallSettings(opts.config);
  const baseUrl = (
    settings.preferredAppUrl ||
    opts.config.tailscaleUrl ||
    opts.config.lanUrl ||
    opts.config.publicUrl ||
    'https://100.75.105.37:3457'
  ).replace(/\/+$/, '');

  const callId = `fcall_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const reason = opts.reason || 'reminder';
  const liveCallUrl = buildInteractiveCallUrl(baseUrl, opts.topic, reason);
  const spoken =
    opts.spokenMessage?.trim() ||
    `أهلاً، معك جسر! ${opts.topic}. افتح تطبيق جسر للتحدث معي مباشرة.`;

  // 1. Instant In-App Incoming Call screen if Jisr PWA is open on the phone
  let inAppWs = false;
  if (opts.hub && opts.accountId) {
    opts.hub.sendToAccountPhones(opts.accountId, {
      type: 'incoming.call',
      callId,
      topic: opts.topic,
      reason,
      createdAt: new Date().toISOString(),
    });
    inAppWs = true;
  }

  // 2. Parallel external free ringing (Bark Critical 30s Ring + Telegram CallMeBot Voice Call + Web Push)
  const [barkRes, tgRes, pushRes] = await Promise.all([
    settings.barkKey
      ? sendBarkCriticalRing(
          settings.barkKey,
          'جسر',
          `${opts.topic} — اضغط للرد والتحدث مع جسر الآن`,
          liveCallUrl,
          `${baseUrl}/icon-192.png`
        ).then((r) => ({ attempted: true, ...r }))
      : Promise.resolve({ attempted: false, ok: false }),
    settings.telegramUsername
      ? sendTelegramCallMeBot(settings.telegramUsername, spoken).then((r) => ({ attempted: true, ...r }))
      : Promise.resolve({ attempted: false, ok: false }),
    opts.push && opts.accountId
      ? opts.push
          .sendToAccountPhones(opts.accountId, {
            title: '📞 جسر يتصل بك الآن',
            body: `${opts.topic} — اضغط للرد والتحدث مباشرة`,
            url: `/?autocall=1&topic=${encodeURIComponent(opts.topic.slice(0, 180))}&reason=${encodeURIComponent(reason)}&callId=${encodeURIComponent(callId)}`,
            tag: `jisr-ring-${callId}-1`,
            vibrate: [300, 150, 300, 150, 400],
          })
          .then((sent) => sent > 0)
          .catch(() => false)
      : Promise.resolve(false),
  ]);

  // Schedule repeated native Jisr Web Push ring pulses (2..N) every 2.8s so the saved Jisr app itself rings like an incoming call
  const pulses = Math.max(1, Math.min(5, settings.nativeRingPulses ?? 3));
  if (pushRes && opts.push && opts.accountId && pulses > 1 && process.env.VITEST !== 'true') {
    const timers: NodeJS.Timeout[] = [];
    for (let p = 2; p <= pulses; p++) {
      const t = setTimeout(() => {
        void opts.push!
          .sendToAccountPhones(opts.accountId, {
            title: `📞 جسر يتصل بك… (${p}/${pulses})`,
            body: `${opts.topic} — اضغط للرد والتحدث مع جسر`,
            url: `/?autocall=1&topic=${encodeURIComponent(opts.topic.slice(0, 180))}&reason=${encodeURIComponent(reason)}&callId=${encodeURIComponent(callId)}`,
            tag: `jisr-ring-${callId}-${p}`,
            vibrate: [300, 150, 300, 150, 400],
          })
          .catch(() => {});
        if (p === pulses) pendingRingTimers.delete(callId);
      }, (p - 1) * 2800);
      t.unref?.();
      timers.push(t);
    }
    pendingRingTimers.set(callId, timers);
  }

  const anySucceeded = Boolean(barkRes.ok || tgRes.ok || pushRes || inAppWs);
  return {
    ok: anySucceeded,
    callId,
    liveCallUrl,
    channels: {
      inAppWs,
      bark: barkRes,
      telegram: tgRes,
      webPush: pushRes,
    },
  };
}
