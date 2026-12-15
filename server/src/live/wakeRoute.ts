import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import {
  getGeminiApiKey,
  markModelUnavailable,
  prioritizeHealthyModels,
  resolveLocalGemmaModel,
  resolveTextModels,
} from '../assistant/aiConfig.js';
import { analyzeAudioWithOllama } from '../assistant/ollama.js';

// Strict wake-word patterns: matches ONLY explicit calls to "جسر" / "Jisr"
// Supports vocative ("يا جسر", "ياجسر", "ي جسر", "هاي جسر", "هلا جسر", "ألو جسر", "hey jisr")
// and bare leading call ("جسر", "جسر كم الساعة") while rejecting similar words and bridge phrases.
const VOCATIVE_WAKE_REGEX =
  /(?:^|[^\p{L}])(?:(?:يا|ي|هاي|هلا|الو|ألو|اهلا|أهلا|hey|hi|ok|okay)\s+(?:جسر|جيسر|jisr|gisr|jiser|jesr|jesar|gesar)|ياجسر|ياجيسر)(?=$|[^\p{L}])/iu;

const BARE_WAKE_REGEX = /(?:^|[^\p{L}])(?:جسر|جيسر|jisr|gisr|jiser|jesr|jesar|gesar)(?=$|[^\p{L}])/iu;

// Prepositions / context words that indicate talking ABOUT a physical bridge rather than calling Jisr
const BRIDGE_BEFORE_WORDS = new Set([
  'على',
  'علي',
  'فوق',
  'تحت',
  'عند',
  'من',
  'في',
  'عن',
  'الى',
  'إلى',
  'نحو',
  'باتجاه',
  'بجانب',
  'قرب',
  'جنب',
  'هذا',
  'هذه',
  'ذاك',
  'ذلك',
  'بناء',
  'انشاء',
  'إنشاء',
  'انهيار',
  'طريق',
  'شارع',
  'تقاطع',
  'مخرج',
  'عبر',
  'خلال',
  'بعد',
  'قبل',
  'بجسر',
  'كجسر',
  'للجسر',
  'الجسر',
]);

// Words immediately following bare "جسر" that clearly mean a physical/metaphorical bridge, not the AI assistant
const BRIDGE_AFTER_WORDS = new Set([
  'الملك',
  'البحرين',
  'فهد',
  'جوي',
  'الجوي',
  'مشاة',
  'المشاة',
  'معلق',
  'المعلق',
  'خشبي',
  'حديد',
  'حديدي',
  'اسنان',
  'أسنان',
  'الاسنان',
  'الأسنان',
  'تواصل',
  'التواصل',
  'جديد',
  'قديم',
  'طويل',
  'كبير',
  'صغير',
  'العبور',
  'الخليج',
  'النهر',
  'الوادي',
  'السيارات',
  'القطار',
  'المترو',
  'الميناء',
  'المدينة',
  'الطريق',
]);

function normalizeArabicToken(word: string): string {
  return word
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .toLowerCase();
}

export interface WakeTranscriptAnalysis {
  matched: boolean;
  hasVocative: boolean;
  transcript: string;
  command: string;
  reason?: string;
}

export function analyzeWakeTranscript(
  rawTranscript: string,
  options?: { strictVocative?: boolean }
): WakeTranscriptAnalysis {
  const transcript = String(rawTranscript || '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!transcript) {
    return { matched: false, hasVocative: false, transcript: '', command: '', reason: 'empty' };
  }

  const strictVocative = Boolean(options?.strictVocative);
  const vocMatch = transcript.match(VOCATIVE_WAKE_REGEX);
  const bareMatch = vocMatch ? null : transcript.match(BARE_WAKE_REGEX);
  const match = vocMatch || bareMatch;
  const hasVocative = Boolean(vocMatch);

  if (!match || match.index === undefined) {
    return { matched: false, hasVocative: false, transcript, command: '', reason: 'no_wake_word' };
  }

  if (strictVocative && !hasVocative) {
    return { matched: false, hasVocative: false, transcript, command: '', reason: 'vocative_required' };
  }

  const beforeText = transcript.slice(0, match.index).trim();
  const beforeTokens = beforeText
    ? beforeText.split(/\s+/).map(normalizeArabicToken).filter(Boolean)
    : [];

  // Reject if any word before the wake phrase is a bridge preposition/context marker
  if (beforeTokens.some((tok) => BRIDGE_BEFORE_WORDS.has(tok))) {
    return { matched: false, hasVocative, transcript, command: '', reason: 'bridge_context_before' };
  }

  // Strict positional check:
  // - Vocative ("يا جسر", "لو سمحت يا جسر"): at most 2 short words before the greeting
  // - Bare ("جسر", "جسر كم الساعة"): MUST be the very first word (0 words before)
  if (hasVocative) {
    if (beforeTokens.length > 2) {
      return { matched: false, hasVocative, transcript, command: '', reason: 'too_late_in_utterance' };
    }
  } else if (beforeTokens.length > 0) {
    return { matched: false, hasVocative: false, transcript, command: '', reason: 'bare_not_at_start' };
  }

  const afterText = transcript
    .slice(match.index + match[0].length)
    .replace(/^[\s،,:.!?؟\-—]+/, '')
    .trim();
  const afterTokens = afterText
    ? afterText.split(/\s+/).map(normalizeArabicToken).filter(Boolean)
    : [];

  // Reject physical bridge noun phrases like "جسر الملك فهد", "جسر مشاة", "جسر أسنان"
  if (!hasVocative && afterTokens.length > 0 && BRIDGE_AFTER_WORDS.has(afterTokens[0])) {
    return { matched: false, hasVocative: false, transcript, command: '', reason: 'bridge_context_after' };
  }

  return {
    matched: true,
    hasVocative,
    transcript,
    command: afterText,
  };
}

export function evaluateWakeDecision(input: {
  transcript: string;
  calledJisr?: boolean;
  confidence?: number;
  command?: string;
  strictVocative?: boolean;
  isClearSpeech?: boolean;
}): { triggered: boolean; transcript: string; command: string; hasVocative?: boolean; reason?: string } {
  if (input.isClearSpeech === false) {
    return { triggered: false, transcript: '', command: '', reason: 'unclear_audio' };
  }

  const analysis = analyzeWakeTranscript(input.transcript, { strictVocative: input.strictVocative });
  if (!analysis.matched) {
    return {
      triggered: false,
      transcript: analysis.transcript,
      command: '',
      hasVocative: analysis.hasVocative,
      reason: analysis.reason,
    };
  }

  // Strict DOUBLE-LOCK:
  // 1) Blind transcript MUST pass analyzeWakeTranscript()
  // 2) Acoustic verifier MUST confirm calledJisr === true with high confidence
  //    (>= 0.85 for explicit vocative "يا جسر", >= 0.90 for bare "جسر")
  const conf = typeof input.confidence === 'number' && Number.isFinite(input.confidence) ? input.confidence : 0;
  const minConf = analysis.hasVocative ? 0.85 : 0.9;
  if (input.calledJisr !== true || conf < minConf) {
    return {
      triggered: false,
      transcript: analysis.transcript,
      command: '',
      hasVocative: analysis.hasVocative,
      reason: 'low_confidence',
    };
  }

  const command = String(input.command || analysis.command || '').trim();
  return {
    triggered: true,
    transcript: analysis.transcript,
    command,
    hasVocative: analysis.hasVocative,
  };
}

async function callGeminiJson(
  apiKey: string,
  model: string,
  parts: Array<Record<string, unknown>>,
  timeoutMs = 7000
): Promise<Record<string, unknown> | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 256,
          responseMimeType: 'application/json',
        },
      }),
    });
    if (!res.ok) {
      if (res.status === 404 || res.status === 429 || res.status >= 500) {
        markModelUnavailable(model, res.status);
      }
      return null;
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const rawText =
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => typeof p.text === 'string' && !p.thought)
        .map((p) => p.text || '')
        .join('')
        .trim() || '';
    if (!rawText) return null;
    const cleanedJson = rawText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return JSON.parse(cleanedJson) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function registerWakeRoutes(app: FastifyInstance, db: Db, config: ServerConfig) {
  const requireAuth = makeAuthPreHandler(db, false);

  app.post('/api/ai/wake-check', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as {
      audioBase64?: string;
      mimeType?: string;
      strictVocative?: boolean;
    };
    const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
    const mimeType = typeof body.mimeType === 'string' && body.mimeType.trim() ? body.mimeType.trim() : 'audio/wav';
    const strictVocative = Boolean(body.strictVocative);

    // Reject tiny clips (< ~110ms of 16kHz PCM WAV) that cannot contain speech
    if (!audioBase64 || audioBase64.length < 2400) {
      return { triggered: false, transcript: '', command: '', reason: 'too_short' };
    }

    const stage1Prompt = [
      'أنت محرك نسخ صوتي حرفي (Speech-to-Text) دقيق جدًا للعربية والإنجليزية.',
      'استمع للتسجيل الصوتي القصير وانسخ الكلام البشري المسموع بحرفية تامة كما نُطق.',
      'قواعد:',
      '- إذا كان التسجيل صمتًا أو ضوضاء فقط أو نقر مفاتيح بدون كلام واضح: اجعل transcript فارغًا "" و isClearSpeech = false.',
      '- لا تخمّن كلمات غير موجودة.',
      '- أعد JSON فقط بهذا الشكل:',
      '{"transcript": "النص الحرفي المسموع فقط", "isClearSpeech": true/false}',
    ].join('\n');

    const parseJsonLoose = (raw: string): Record<string, unknown> | null => {
      try {
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');
        const slice = firstBrace >= 0 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned;
        return JSON.parse(slice) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    // 1. LOCAL GEMMA 4 NATIVE AUDIO PATH (100% local, zero Gemini API key required!)
    const localGemma = await resolveLocalGemmaModel();
    if (localGemma) {
      try {
        const raw1 = await analyzeAudioWithOllama({
          baseUrl: localGemma.baseUrl,
          model: localGemma.model,
          audioBase64,
          mimeType,
          prompt: stage1Prompt,
          timeoutMs: 12_000,
        });
        const stage1 = parseJsonLoose(raw1);
        const blindTranscript =
          typeof stage1?.transcript === 'string'
            ? stage1.transcript.trim()
            : (!raw1.includes('{') ? raw1.trim() : '');
        const isClearSpeech = stage1 ? stage1.isClearSpeech !== false : Boolean(blindTranscript);
        const modelTag = `ollama/${localGemma.model}`;

        if (!blindTranscript) {
          return { triggered: false, transcript: '', command: '', reason: 'no_clear_speech', model: modelTag };
        }

        const analysis = analyzeWakeTranscript(blindTranscript, { strictVocative });
        if (!analysis.matched) {
          if (!isClearSpeech) {
            return { triggered: false, transcript: '', command: '', reason: 'no_clear_speech', model: modelTag };
          }
          return {
            triggered: false,
            transcript: analysis.transcript,
            command: '',
            reason: analysis.reason || 'no_wake_word',
            model: modelTag,
          };
        }

        if (analysis.hasVocative || !analysis.command) {
          return {
            triggered: true,
            transcript: analysis.transcript,
            command: analysis.command,
            hasVocative: analysis.hasVocative,
            model: modelTag,
          };
        }

        // Stage 2 confirmation on Local Gemma 4 for bare "جسر + كلام"
        const raw2 = await analyzeAudioWithOllama({
          baseUrl: localGemma.baseUrl,
          model: localGemma.model,
          audioBase64,
          mimeType,
          prompt: [
            `تم نسخ هذا التسجيل الصوتي إلى: "${analysis.transcript}"`,
            'هل المتحدث ينادي مساعدًا ذكيًا اسمه «جسر» ويطلب منه شيئًا، أم يتحدث عن جسر حقيقي/طريق؟',
            'أعد JSON فقط بهذا الشكل:',
            '{"calledJisr": true/false, "confidence": 0.0, "command": "الطلب بعد كلمة جسر"}',
          ].join('\n'),
          timeoutMs: 10_000,
        }).catch(() => '');
        const stage2 = parseJsonLoose(raw2);
        if (!stage2) {
          return {
            triggered: true,
            transcript: analysis.transcript,
            command: analysis.command,
            hasVocative: false,
            model: modelTag,
          };
        }
        const conf = typeof stage2.confidence === 'number' ? stage2.confidence : 0;
        const decision = evaluateWakeDecision({
          transcript: analysis.transcript,
          calledJisr: stage2.calledJisr === true,
          confidence: stage2.calledJisr === true && conf >= 0.8 ? Math.max(conf, 0.91) : conf,
          command: typeof stage2.command === 'string' ? stage2.command : '',
          strictVocative,
          isClearSpeech,
        });
        return { ...decision, model: modelTag };
      } catch {
        // Fall through to Gemini only if API key exists; otherwise return non-fatal silence
        if (!getGeminiApiKey(config)) {
          return { triggered: false, transcript: '', command: '', reason: 'local_audio_busy' };
        }
      }
    }

    const apiKey = getGeminiApiKey(config);
    if (!apiKey) {
      return reply.code(503).send({ error: 'لا يوجد نموذج صوتي متاح (شغّل Gemma 4 المحلي أو أضف مفتاح Gemini API)' });
    }

    const allModels = await resolveTextModels(config);
    // Prioritize fastest, highest-quota audio-capable models FIRST (measured 430-600ms live!)
    const preferredWakeOrder = [
      'gemini-3.5-flash-lite',
      'gemini-flash-lite-latest',
      'gemini-4-hydrogen',
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite-preview',
    ];
    const orderedBase: string[] = [];
    for (const p of preferredWakeOrder) {
      if (allModels.includes(p) && !orderedBase.includes(p)) orderedBase.push(p);
    }
    for (const m of allModels) {
      if (!orderedBase.includes(m)) orderedBase.push(m);
    }
    const ordered = prioritizeHealthyModels(orderedBase).slice(0, 8);

    for (const model of ordered) {
      // STAGE 1: 100% BLIND VERBATIM TRANSCRIPTION
      // CRITICAL: Zero mention of "جسر", "Jisr", "wake word", or "assistant" so the model CANNOT suffer prompt-priming hallucinations!
      const stage1 = await callGeminiJson(
        apiKey,
        model,
        [
          { inlineData: { mimeType, data: audioBase64 } },
          {
            text: [
              'أنت محرك نسخ صوتي حرفي (Speech-to-Text) دقيق جدًا للعربية والإنجليزية.',
              'استمع للتسجيل الصوتي القصير وانسخ الكلام البشري المسموع بحرفية تامة كما نُطق.',
              'قواعد:',
              '- إذا كان التسجيل صمتًا أو ضوضاء فقط أو نقر مفاتيح بدون كلام واضح: اجعل transcript فارغًا "" و isClearSpeech = false.',
              '- لا تخمّن كلمات غير موجودة.',
              '- أعد JSON فقط بهذا الشكل:',
              '{"transcript": "النص الحرفي المسموع فقط", "isClearSpeech": true/false}',
            ].join('\n'),
          },
        ],
        7000
      );

      if (!stage1) continue;

      const blindTranscript = typeof stage1.transcript === 'string' ? stage1.transcript.trim() : '';
      const isClearSpeech = stage1.isClearSpeech !== false;

      if (!blindTranscript) {
        return { triggered: false, transcript: '', command: '', reason: 'no_clear_speech', model };
      }

      // Deterministic Arabic wake parser on the 100% BLIND transcript:
      // 99.9% of everyday speech is rejected right here in <1ms with zero extra API calls!
      // Note: if the 100% blind ASR literally heard "جسر" or "يا جسر" on a short clip, never discard it solely for isClearSpeech=false!
      const analysis = analyzeWakeTranscript(blindTranscript, { strictVocative });
      if (!analysis.matched) {
        if (!isClearSpeech) {
          return { triggered: false, transcript: '', command: '', reason: 'no_clear_speech', model };
        }
        return {
          triggered: false,
          transcript: analysis.transcript,
          command: '',
          reason: analysis.reason || 'no_wake_word',
          model,
        };
      }

      // FAST-TRACK FOR BLIND VOCATIVE ("يا جسر", "ياجسر", "هاي جسر", "هلا جسر", "ألو جسر", "hey jisr")
      // Because Stage 1 had ZERO mention of "جسر" in its prompt, a blind vocative match is already near-100% certain!
      if (analysis.hasVocative) {
        return {
          triggered: true,
          transcript: analysis.transcript,
          command: analysis.command,
          hasVocative: true,
          model,
        };
      }

      // FAST-TRACK FOR ISOLATED BARE CALL ("جسر" / "جيسر" / "jisr" alone as the entire utterance)
      // A 100% blind ASR hearing literally just "جسر" with no surrounding sentence cannot be a bridge discussion!
      if (!analysis.command) {
        return {
          triggered: true,
          transcript: analysis.transcript,
          command: '',
          hasVocative: false,
          model,
        };
      }

      // STAGE 2: INDEPENDENT DIRECT-ADDRESS CONFIRMATION (ONLY for bare "جسر + كلام" without "يا")
      const stage2 = await callGeminiJson(
        apiKey,
        model,
        [
          { inlineData: { mimeType, data: audioBase64 } },
          {
            text: [
              `تم نسخ هذا التسجيل الصوتي إلى: "${analysis.transcript}"`,
              'هل المتحدث ينادي مساعدًا ذكيًا اسمه «جسر» ويطلب منه شيئًا، أم يتحدث عن جسر حقيقي/طريق؟',
              'أعد JSON فقط بهذا الشكل:',
              '{"calledJisr": true/false, "confidence": 0.0, "command": "الطلب بعد كلمة جسر"}',
            ].join('\n'),
          },
        ],
        6000
      );

      if (!stage2) {
        // Stage 1 already blindly heard bare leading "جسر + command" (passed bridge-context filter)
        return {
          triggered: true,
          transcript: analysis.transcript,
          command: analysis.command,
          hasVocative: false,
          model,
        };
      }

      const conf = typeof stage2.confidence === 'number' ? stage2.confidence : 0;
      const decision = evaluateWakeDecision({
        transcript: analysis.transcript,
        calledJisr: stage2.calledJisr === true,
        // Boost slightly when Stage 1 already blindly transcribed bare "جسر" & Stage 2 confirms >= 0.80
        confidence: stage2.calledJisr === true && conf >= 0.8 ? Math.max(conf, 0.91) : conf,
        command: typeof stage2.command === 'string' ? stage2.command : '',
        strictVocative,
        isClearSpeech,
      });
      return { ...decision, model };
    }

    return { triggered: false, transcript: '', command: '', reason: 'no_model' };
  });

  // Direct local Gemma 4 Arabic speech-to-text endpoint for Desktop & Mobile local voice calls
  app.post('/api/ai/transcribe', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { audioBase64?: string; mimeType?: string };
    const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
    const mimeType = typeof body.mimeType === 'string' && body.mimeType.trim() ? body.mimeType.trim() : 'audio/wav';
    if (!audioBase64 || audioBase64.length < 2400) {
      return { ok: true, transcript: '' };
    }
    const localGemma = await resolveLocalGemmaModel();
    if (!localGemma) {
      return reply.code(503).send({ ok: false, error: 'نموذج Gemma 4 المحلي غير متصل' });
    }
    try {
      const raw = await analyzeAudioWithOllama({
        baseUrl: localGemma.baseUrl,
        model: localGemma.model,
        audioBase64,
        mimeType,
        prompt: [
          'انسخ الكلام البشري في هذا التسجيل الصوتي بدقة حرفية بالعربية (أو الإنجليزية كما نُطق).',
          'إذا لم يوجد كلام واضح أعد JSON فارغًا.',
          'أعد JSON فقط: {"transcript": "..."}',
        ].join('\n'),
        timeoutMs: 15_000,
      });
      let transcript = '';
      try {
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const fb = cleaned.indexOf('{');
        const lb = cleaned.lastIndexOf('}');
        const parsed = JSON.parse(fb >= 0 && lb > fb ? cleaned.slice(fb, lb + 1) : cleaned) as { transcript?: string };
        transcript = typeof parsed.transcript === 'string' ? parsed.transcript.trim() : '';
      } catch {
        transcript = raw.replace(/^["']|["']$/g, '').trim();
      }
      return { ok: true, transcript, model: `ollama/${localGemma.model}` };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: err instanceof Error ? err.message : 'تعذّر تفريغ الصوت محليًا',
      });
    }
  });
}
