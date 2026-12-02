import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { hashToken, newId, randomToken } from '../crypto.js';
import type { AccountSettings } from '@jisr/shared';

const DEFAULT_SETTINGS: AccountSettings = {
  weekStartDay: 6, // Saturday
  workStartHour: '09:00',
  workEndHour: '22:00',
  lastViewMode: 'dual',
};

const createAccountSchema = z.object({
  phoneName: z.string().min(1).max(80).default('جوالي'),
  phonePublicKey: z.string().min(20),
  timezone: z.string().min(1).max(60).optional(),
});

const updateSettingsSchema = z.object({
  timezone: z.string().min(1).max(60).optional(),
  settings: z
    .object({
      weekStartDay: z.number().int().min(0).max(6).optional(),
      workStartHour: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      workEndHour: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      lastViewMode: z.enum(['single', 'dual']).optional(),
      lastMonitorId: z.string().optional(),
    })
    .optional(),
});

export function registerAccountRoutes(app: FastifyInstance, db: Db, config: ServerConfig, now: () => Date) {
  app.post('/api/accounts', async (req, reply) => {
    const parsed = createAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات غير صالحة', details: parsed.error.flatten() });
    }
    const { phoneName, phonePublicKey, timezone } = parsed.data;
    const tz = timezone || config.defaultTimezone;
    const nowIso = now().toISOString();
    const accountId = newId();
    const deviceId = newId();
    const token = randomToken(32);
    const tokenHash = hashToken(token);

    db.exec('BEGIN;');
    try {
      db.prepare('INSERT INTO accounts (id, timezone, settings_json, created_at) VALUES (?, ?, ?, ?)').run(
        accountId,
        tz,
        JSON.stringify(DEFAULT_SETTINGS),
        nowIso
      );
      db.prepare(
        `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
         VALUES (?, ?, 'phone', ?, ?, ?, ?, ?)`
      ).run(deviceId, accountId, phoneName, phonePublicKey, tokenHash, nowIso, nowIso);
      db.prepare(
        `INSERT INTO call_settings (account_id) VALUES (?)`
      ).run(accountId);
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    return reply.code(201).send({
      accountId,
      deviceId,
      token,
      timezone: tz,
      settings: DEFAULT_SETTINGS,
    });
  });

  const requireAuth = makeAuthPreHandler(db, true);

  app.get('/api/accounts/me', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    const acct = db
      .prepare('SELECT id, timezone, settings_json, created_at FROM accounts WHERE id = ?')
      .get(dev.accountId!) as { id: string; timezone: string; settings_json: string; created_at: string } | undefined;

    if (!acct) return reply.code(404).send({ error: 'الحساب غير موجود' });

    let settings: AccountSettings;
    try {
      settings = { ...DEFAULT_SETTINGS, ...JSON.parse(acct.settings_json) };
    } catch {
      settings = DEFAULT_SETTINGS;
    }

    return {
      accountId: acct.id,
      deviceId: dev.deviceId,
      deviceName: dev.name,
      timezone: acct.timezone,
      settings,
    };
  });

  app.patch('/api/accounts/settings', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'إعدادات غير صالحة' });
    }
    const acct = db
      .prepare('SELECT timezone, settings_json FROM accounts WHERE id = ?')
      .get(dev.accountId!) as { timezone: string; settings_json: string } | undefined;
    if (!acct) return reply.code(404).send({ error: 'الحساب غير موجود' });

    const currentSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(acct.settings_json || '{}') };
    const nextSettings = parsed.data.settings ? { ...currentSettings, ...parsed.data.settings } : currentSettings;
    const nextTz = parsed.data.timezone ?? acct.timezone;

    db.prepare('UPDATE accounts SET timezone = ?, settings_json = ? WHERE id = ?').run(
      nextTz,
      JSON.stringify(nextSettings),
      dev.accountId!
    );

    return { timezone: nextTz, settings: nextSettings };
  });
}
