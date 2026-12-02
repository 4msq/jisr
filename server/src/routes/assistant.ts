import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import type { AssistantEngine } from '../assistant/engine.js';

const msgSchema = z.object({
  text: z.string().min(1).max(2000),
  tz: z.string().min(1).max(80).default('Asia/Riyadh'),
  now: z.string().optional(),
  context: z
    .object({
      inDesktopStream: z.boolean().optional(),
      desktopId: z.string().optional(),
      viewOnly: z.boolean().optional(),
      lowConfidence: z.boolean().optional(),
    })
    .optional(),
});

const transcribeSchema = z.object({
  audioBase64: z.string().max(15_000_000).optional(),
  mimeType: z.string().max(100).optional(),
  hintText: z.string().max(2000).optional(),
});

const confirmSchema = z.object({
  token: z.string().min(8).max(128),
  approve: z.boolean(),
});

export function registerAssistantRoutes(app: FastifyInstance, db: Db, engine: AssistantEngine) {
  const requireAuth = makeAuthPreHandler(db, true);

  app.get('/api/assistant/messages', { preHandler: requireAuth }, async (req) => {
    return { messages: engine.getHistory(req.device!.accountId!) };
  });

  app.post('/api/assistant/message', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = msgSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'الرسالة فارغة أو غير صالحة' });
    }
    const { text, tz, now, context } = parsed.data;
    return engine.handleUserMessage(req.device!.accountId!, text, tz, now, context);
  });

  app.post('/api/assistant/transcribe', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = transcribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الصوت غير صالحة' });
    }
    const res = await engine.transcribeAudio(parsed.data);
    return res;
  });

  app.post('/api/assistant/undo/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = engine.undoAction(req.device!.accountId!, id);
    if (!res.ok) return reply.code(400).send({ error: res.message });
    return res;
  });

  app.post('/api/assistant/confirm', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = confirmSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات التأكيد غير صالحة' });
    }
    const res = await engine.confirmPendingAction(
      req.device!.accountId!,
      parsed.data.token,
      parsed.data.approve
    );
    if (!res.ok) return reply.code(400).send({ error: res.error || 'تعذّر إتمام التأكيد' });
    return { ok: true, reply: res.reply };
  });
}
