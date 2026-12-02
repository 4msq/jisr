import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import {
  clearGeminiApiKey,
  discoverGeminiModels,
  getGeminiApiKey,
  resolveLiveModels,
  resolveTextModels,
  resolveTtsModel,
  setGeminiApiKey,
} from '../assistant/aiConfig.js';

const setKeySchema = z.object({
  apiKey: z.string().trim().min(10, 'مفتاح Gemini قصير جدًا').max(256),
});

export function registerAiRoutes(app: FastifyInstance, db: Db, config: ServerConfig) {
  // Any authenticated device (phone or desktop) may check or configure AI key
  const requireAuth = makeAuthPreHandler(db, false);

  app.get('/api/ai/status', { preHandler: requireAuth }, async () => {
    const key = getGeminiApiKey(config);
    if (!key) {
      return {
        configured: false,
        textModel: null,
        textModels: [],
        liveModels: [],
        ttsModel: null,
      };
    }

    const [textModels, liveModels, ttsModel] = await Promise.all([
      resolveTextModels(config),
      resolveLiveModels(config),
      resolveTtsModel(config),
    ]);

    return {
      configured: true,
      textModel: textModels[0] ?? null,
      textModels,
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
}
