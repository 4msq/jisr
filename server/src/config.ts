import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir =
  typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(currentDir, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, 'data'));

export interface ServerConfig {
  port: number;
  publicUrl: string;
  lanUrl: string;
  tailscaleUrl: string;
  lanHttpsPort: number;
  databasePath: string;
  defaultTimezone: string;
  stunUrls: string[];
  turnUrls: string[];
  turnSharedSecret: string;
  turnTtlSeconds: number;
  callProvider: 'mock' | 'twilio';
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioFromNumber: string;
  twilioVerifyServiceSid: string;
  ttsLanguage: string;
  ttsVoice: string;
  supportedCountries: string[];
  callPricingNote: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  geminiApiKey: string;
  assistantModel: string;
  tlsCert: string;
  tlsKey: string;
  devSelfSigned: boolean;
  mobileDistDir: string;
  migrationsDir: string;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const port = Number(process.env.PORT || 3456);
  const publicUrl = (
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://localhost:${port}`
  ).replace(/\/+$/, '');
  const lanUrl = (process.env.LAN_URL || '').replace(/\/+$/, '');
  const tailscaleUrl = (process.env.TAILSCALE_URL || '').replace(/\/+$/, '');
  const lanHttpsPort = Number(process.env.LAN_HTTPS_PORT || 0);
  const stunRaw = process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302';
  const turnRaw = process.env.TURN_URLS ?? '';
  const countriesRaw = process.env.SUPPORTED_COUNTRIES ?? 'SA,AE,KW,QA,BH,OM,EG,JO';

  return {
    port,
    publicUrl,
    lanUrl,
    tailscaleUrl,
    lanHttpsPort,
    databasePath: process.env.DATABASE_PATH || path.join(DATA_DIR, 'jisr.sqlite'),
    defaultTimezone: process.env.DEFAULT_TIMEZONE || 'Asia/Riyadh',
    stunUrls: stunRaw.split(',').map((s) => s.trim()).filter(Boolean),
    turnUrls: turnRaw.split(',').map((s) => s.trim()).filter(Boolean),
    turnSharedSecret: process.env.TURN_SHARED_SECRET || '',
    turnTtlSeconds: Number(process.env.TURN_TTL_SECONDS || 600),
    callProvider: process.env.CALL_PROVIDER === 'twilio' ? 'twilio' : 'mock',
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
    twilioVerifyServiceSid: process.env.TWILIO_VERIFY_SERVICE_SID || '',
    ttsLanguage: process.env.TTS_LANGUAGE || 'ar-XA',
    ttsVoice: process.env.TTS_VOICE || 'Google.ar-XA-Standard-B',
    supportedCountries: countriesRaw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    callPricingNote:
      process.env.CALL_PRICING_NOTE ||
      'تُحتسب مكالمات التذكير ورسائل التحقق وفق تسعيرة مزود الاتصالات (مثل Twilio) حسب الدولة ومدة المكالمة.',
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    assistantModel: process.env.ASSISTANT_MODEL || 'gemini-2.5-flash',
    tlsCert: process.env.TLS_CERT || '',
    tlsKey: process.env.TLS_KEY || '',
    devSelfSigned: process.env.DEV_SELF_SIGNED === '1',
    mobileDistDir: process.env.MOBILE_DIST_DIR || path.join(REPO_ROOT, 'mobile', 'dist'),
    migrationsDir: process.env.MIGRATIONS_DIR || path.join(SERVER_ROOT, 'migrations'),
    ...overrides,
  };
}
