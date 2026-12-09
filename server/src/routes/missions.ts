import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { makeAuthPreHandler } from '../auth.js';
import {
  cancelBackgroundMission,
  listAccountMissions,
  startBackgroundMission,
} from '../assistant/missionRunner.js';

const createMissionSchema = z.object({
  goal: z.string().min(3).max(2000),
  notifyByCall: z.boolean().optional(),
  tz: z.string().max(64).optional(),
});

export function registerMissionRoutes(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  push: PushService,
  config: ServerConfig
) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/missions', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    return { ok: true, missions: listAccountMissions(db, accountId, 15) };
  });

  app.post('/api/missions', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = createMissionSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'وصف المهمة الخلفية مطلوب' });
    }
    const accountId = req.device!.accountId!;
    const mission = startBackgroundMission({
      db,
      hub,
      push,
      config,
      accountId,
      goal: parsed.data.goal,
      notifyByCall: parsed.data.notifyByCall,
      tz: parsed.data.tz,
    });
    return { ok: true, mission };
  });

  app.post('/api/missions/:id/cancel', { preHandler: requireAccount }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    const mission = cancelBackgroundMission(db, hub, accountId, id);
    if (!mission) return reply.code(404).send({ error: 'المهمة غير موجودة' });
    return { ok: true, mission };
  });
}
