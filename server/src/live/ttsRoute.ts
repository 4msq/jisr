import type { FastifyInstance } from 'fastify';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { getGeminiApiKey, resolveTtsModels } from '../assistant/aiConfig.js';

const EDGE_NEURAL_VOICE_MAP: Record<LiveVoiceName, string> = {
  Orus: 'ar-SA-HamedNeural',      // صوت سعودي رجالي فخم وعميق
  Charon: 'ar-AE-HamdanNeural',   // صوت خليجي رجالي رصين
  Fenrir: 'ar-KW-FahedNeural',    // صوت خليجي قوي وحازم
  Puck: 'ar-EG-ShakirNeural',     // صوت عربي حيوي وسريع
  Kore: 'ar-SA-ZariyahNeural',    // صوت سعودي نسائي واضح
  Aoede: 'ar-AE-FatimaNeural',    // صوت خليجي دافئ وطبيعي
};

const edgeTtsCache = new Map<string, { audio: Buffer; voice: string }>();

async function synthesizeEdgeNeuralTts(
  text: string,
  voiceName: LiveVoiceName
): Promise<{ audio: Buffer; contentType: string; model: string }> {
  const clean = cleanTextForSpeech(text);
  if (!clean) {
    throw new Error('لا يوجد نص قابل للقراءة الصوتية');
  }
  const edgeVoice = EDGE_NEURAL_VOICE_MAP[voiceName] || 'ar-SA-HamedNeural';
  const cacheKey = `${edgeVoice}::${clean}`;
  if (clean.length <= MAX_CACHE_TEXT_LEN) {
    const hit = edgeTtsCache.get(cacheKey);
    if (hit) {
      return { audio: hit.audio, contentType: 'audio/mpeg', model: `neural/${hit.voice}` };
    }
  }

  const tts = new MsEdgeTTS();
  await tts.setMetadata(edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(clean);
  const chunks: Buffer[] = [];
  for await (const chunk of audioStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const audio = Buffer.concat(chunks);
  if (audio.length < 256) {
    throw new Error('بيانات الصوت العصبي فارغة');
  }
  if (clean.length <= MAX_CACHE_TEXT_LEN) {
    edgeTtsCache.set(cacheKey, { audio, voice: edgeVoice });
    if (edgeTtsCache.size > MAX_CACHE_ITEMS) {
      const oldest = edgeTtsCache.keys().next().value;
      if (oldest !== undefined) edgeTtsCache.delete(oldest);
    }
  }
  return { audio, contentType: 'audio/mpeg', model: `neural/${edgeVoice}` };
}

export const ALLOWED_LIVE_VOICES = ['Orus', 'Charon', 'Kore', 'Aoede', 'Puck', 'Fenrir'] as const;
export type LiveVoiceName = (typeof ALLOWED_LIVE_VOICES)[number];

export function normalizeVoiceName(raw?: string): LiveVoiceName {
  if (!raw) return 'Orus';
  const match = ALLOWED_LIVE_VOICES.find((v) => v.toLowerCase() === raw.trim().toLowerCase());
  return match ?? 'Orus';
}

const ttsBodySchema = z.object({
  text: z.string().min(1).max(2400),
  voice: z.string().max(40).optional(),
});

// LRU cache for recent short phrases (up to 40 entries)
const MAX_CACHE_ITEMS = 40;
const MAX_CACHE_TEXT_LEN = 360;
const ttsCache = new Map<string, { wav: Buffer; model: string }>();

function cacheGet(key: string): { wav: Buffer; model: string } | undefined {
  const hit = ttsCache.get(key);
  if (!hit) return undefined;
  // Refresh recency
  ttsCache.delete(key);
  ttsCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, val: { wav: Buffer; model: string }) {
  if (ttsCache.has(key)) ttsCache.delete(key);
  ttsCache.set(key, val);
  if (ttsCache.size > MAX_CACHE_ITEMS) {
    const oldest = ttsCache.keys().next().value;
    if (oldest !== undefined) ttsCache.delete(oldest);
  }
}

export function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_~>|]/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function wrapPcm16AsWav(pcm: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function parseSampleRateFromMime(mimeType: string, fallback = 24000): number {
  const m = /rate=(\d+)/i.exec(mimeType);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) return parsed;
  }
  return fallback;
}

export async function synthesizeGeminiTts(
  config: ServerConfig,
  text: string,
  voiceName: LiveVoiceName
): Promise<{ wav: Buffer; model: string }> {
  const key = getGeminiApiKey(config);
  if (!key) {
    throw new Error('لم يتم إعداد مفتاح Gemini على الخادم');
  }

  const clean = cleanTextForSpeech(text);
  if (!clean) {
    throw new Error('لا يوجد نص قابل للقراءة الصوتية');
  }

  const cacheKey = `${voiceName}::${clean}`;
  if (clean.length <= MAX_CACHE_TEXT_LEN) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const models = await resolveTtsModels(config);
  if (models.length === 0) {
    throw new Error('لا توجد نماذج نطق صوتي متاحة حاليًا');
  }

  const prompt = `اقرأ النص التالي بصوت عربي احترافي طبيعي وواضح فقط دون أي إضافة:\n${clean}`;
  let lastError = 'تعذّر توليد الصوت من نماذج Gemini';

  for (const model of models) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        }),
      });

      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        lastError = `${model}: HTTP ${res.status} ${errTxt.slice(0, 140)}`;
        continue;
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { mimeType?: string; data?: string };
            }>;
          };
        }>;
      };

      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const audioPart = parts.find((p) => p.inlineData?.data && p.inlineData?.mimeType?.toLowerCase().startsWith('audio/'));
      if (!audioPart?.inlineData?.data) {
        lastError = `${model}: لم يُرجع النموذج بيانات صوتية`;
        continue;
      }

      const mime = (audioPart.inlineData.mimeType || '').toLowerCase();
      const rawBuf = Buffer.from(audioPart.inlineData.data, 'base64');
      let wavBuf: Buffer;

      if (mime.startsWith('audio/wav') || mime.startsWith('audio/x-wav') || rawBuf.subarray(0, 4).toString('ascii') === 'RIFF') {
        wavBuf = rawBuf;
      } else if (mime.startsWith('audio/l16') || mime.startsWith('audio/pcm')) {
        const rate = parseSampleRateFromMime(mime, 24000);
        wavBuf = wrapPcm16AsWav(rawBuf, rate, 1, 16);
      } else {
        // Fallback: if unrecognized raw audio format, wrap as 24kHz PCM if not RIFF
        wavBuf = wrapPcm16AsWav(rawBuf, 24000, 1, 16);
      }

      const out = { wav: wavBuf, model };
      if (clean.length <= MAX_CACHE_TEXT_LEN) {
        cacheSet(cacheKey, out);
      }
      return out;
    } catch (err) {
      lastError = `${model}: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      clearTimeout(timeout);
    }
  }

  throw new Error(lastError);
}

export function registerTtsRoutes(app: FastifyInstance, db: Db, config: ServerConfig) {
  const auth = makeAuthPreHandler(db, false);

  app.post('/api/ai/tts', { preHandler: auth }, async (req, reply) => {
    const parsed = ttsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'النص المطلوب نطقه غير صالح' });
    }

    const voiceName = normalizeVoiceName(parsed.data.voice);
    // 1. Prefer Gemini TTS when Gemini API key is configured (original behavior)
    if (getGeminiApiKey(config)) {
      try {
        const { wav, model } = await synthesizeGeminiTts(config, parsed.data.text, voiceName);
        return reply
          .header('Content-Type', 'audio/wav')
          .header('Cache-Control', 'private, max-age=300')
          .header('X-Jisr-Tts-Model', model)
          .header('X-Jisr-Tts-Voice', voiceName)
          .send(wav);
      } catch {
        // Fallback to Neural TTS below if Gemini TTS fails
      }
    }

    // 2. Fallback: Studio-grade Microsoft Neural Arabic Voice (ar-SA-HamedNeural etc.)
    try {
      const { audio, contentType, model } = await synthesizeEdgeNeuralTts(parsed.data.text, voiceName);
      return reply
        .header('Content-Type', contentType)
        .header('Cache-Control', 'private, max-age=300')
        .header('X-Jisr-Tts-Model', model)
        .header('X-Jisr-Tts-Voice', voiceName)
        .send(audio);
    } catch (err) {
      return reply.code(503).send({
        error: 'تعذّر تشغيل النطق الاحترافي حاليًا',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
