import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';

const subSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

export function registerPushRoutes(app: FastifyInstance, db: Db, config: ServerConfig, now: () => Date) {
  const requireAuth = makeAuthPreHandler(db, false);

  app.get('/api/push/vapid-key', { preHandler: requireAuth }, async () => {
    return { publicKey: config.vapidPublicKey || null };
  });

  app.post('/api/push/subscribe', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    const parsed = subSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الاشتراك غير صالحة' });
    }
    const { endpoint, keys } = parsed.data;
    db.prepare(
      `INSERT INTO push_subscriptions (id, device_id, endpoint, keys_json, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, keys_json = excluded.keys_json`
    ).run(newId(), dev.deviceId, endpoint, JSON.stringify(keys), now().toISOString());

    return { ok: true };
  });
}
