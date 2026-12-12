import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import {
  clearGeminiApiKey,
  discoverGeminiModels,
  getGeminiApiKey,
  getLocalAiSettings,
  resolveLiveModels,
  resolveLocalGemmaModel,
  resolveTextModels,
  resolveTtsModel,
  setGeminiApiKey,
  setLocalAiSettings,
} from '../assistant/aiConfig.js';
import { clearOllamaStatusCache, getOllamaStatus } from '../assistant/ollama.js';

const setKeySchema = z.object({
  apiKey: z.string().trim().min(10, 'مفتاح Gemini قصير جدًا').max(256),
});

export function registerAiRoutes(app: FastifyInstance, db: Db, config: ServerConfig) {
  // Any authenticated device (phone or desktop) may check or configure AI key
  const requireAuth = makeAuthPreHandler(db, false);

  app.get('/api/ai/status', { preHandler: requireAuth }, async () => {
    const [key, localGemma] = [getGeminiApiKey(config), await resolveLocalGemmaModel()];
    if (!key && !localGemma) {
      return {
        configured: false,
        provider: null,
        localModel: null,
        textModel: null,
        textModels: [],
        liveModels: [],
        ttsModel: null,
      };
    }

    const [textModels, liveModels, ttsModel] = key
      ? await Promise.all([
          resolveTextModels(config),
          resolveLiveModels(config),
          resolveTtsModel(config),
        ])
      : [[], [], null];

    const primaryText = localGemma ? `ollama/${localGemma.model}` : (textModels[0] ?? null);
    const mergedTextModels = localGemma
      ? [`ollama/${localGemma.model}`, ...textModels]
      : textModels;

    return {
      configured: true,
      provider: localGemma ? 'ollama' : 'gemini',
      localModel: localGemma?.model ?? null,
      textModel: primaryText,
      textModels: mergedTextModels,
      liveModels,
      ttsModel,
    };
  });

  app.post('/api/ai/key', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = setKeySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'مفتاح API غير صالح' });
    }

    const apiKey = parsed.data.apiKey;
    try {
      const discovered = await discoverGeminiModels(config, apiKey);
      if (discovered.textModels.length === 0) {
        return reply.code(400).send({
          error: 'المفتاح صالح لكنه لا يملك صلاحية الوصول إلى نماذج Gemini النصية.',
        });
      }
      setGeminiApiKey(config, apiKey);
      return {
        ok: true,
        configured: true,
        textModel: discovered.textModels[0] ?? null,
        textModels: discovered.textModels,
        liveModels: discovered.liveModels,
        ttsModel: discovered.ttsModels[0] ?? null,
      };
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'فشل التحقق من مفتاح Gemini API',
      });
    }
  });

  app.delete('/api/ai/key', { preHandler: requireAuth }, async () => {
    clearGeminiApiKey(config);
    return { ok: true, configured: false };
  });

  // Loopback-only local Gemma 4 status & direct connection endpoints for Desktop app
  const isLoopbackIp = (ip: string | undefined) =>
    ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

  app.get('/api/ai/local/status', async (req, reply) => {
    if (!isLoopbackIp(req.ip)) {
      return reply.code(403).send({ error: 'مسموح من الجهاز المحلي فقط' });
    }
    const cfg = getLocalAiSettings();
    const st = await getOllamaStatus(cfg.baseUrl, cfg.model);
    return {
      ok: true,
      provider: cfg.provider,
      preferredModel: cfg.model,
      baseUrl: cfg.baseUrl,
      available: st.available,
      activeModel: st.activeModel,
      models: st.models,
    };
  });

  app.post('/api/ai/local/connect', async (req, reply) => {
    if (!isLoopbackIp(req.ip)) {
      return reply.code(403).send({ error: 'مسموح من الجهاز المحلي فقط' });
    }
    const body = (req.body || {}) as {
      provider?: 'ollama' | 'gemini';
      model?: string;
      baseUrl?: string;
    };
    const provider = body.provider === 'gemini' ? 'gemini' : 'ollama';
    const next = setLocalAiSettings({
      provider,
      ...(body.model ? { model: body.model } : {}),
      ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
    });
    clearOllamaStatusCache();
    const st = provider === 'ollama' ? await getOllamaStatus(next.baseUrl, next.model) : null;
    return {
      ok: true,
      provider: next.provider,
      model: next.model,
      baseUrl: next.baseUrl,
      available: provider === 'ollama' ? Boolean(st?.available) : Boolean(getGeminiApiKey(config)),
      activeModel: provider === 'ollama' ? (st?.activeModel ?? null) : null,
    };
  });
}
