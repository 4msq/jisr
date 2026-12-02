import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { hashToken, newId, randomToken } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';
import type { PairedDeviceDto } from '@jisr/shared';

const updatePermsSchema = z.object({
  view: z.boolean().optional(),
  control: z.boolean().optional(),
  files: z.boolean().optional(),
  unattended: z.boolean().optional(),
});

const linkClaimSchema = z.object({
  token: z.string().min(16),
  phonePublicKey: z.string().min(20),
  phoneName: z.string().min(1).max(80).optional(),
});

interface LinkTokenEntry {
  sourcePhoneId: string;
  accountId: string;
  sourcePhoneName: string;
  expiresAtMs: number;
}

export function registerDeviceRoutes(app: FastifyInstance, db: Db, hub: WsHub, now: () => Date) {
  const requireAuth = makeAuthPreHandler(db, false);
  const requirePhoneAccount = makeAuthPreHandler(db, true);
  const linkTokens = new Map<string, LinkTokenEntry>();

  const pruneExpiredLinkTokens = () => {
    const t = now().getTime();
    for (const [k, v] of linkTokens) {
      if (v.expiresAtMs <= t) linkTokens.delete(k);
    }
  };

  // Generate single-use 10-minute link transfer token to carry pairing seamlessly across URLs/origins
  app.post('/api/devices/link-token', { preHandler: requirePhoneAccount }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'phone') {
      return reply.code(403).send({ error: 'هذا الإجراء مخصص للجوال فقط' });
    }
    pruneExpiredLinkTokens();
    const token = randomToken(32);
    const expiresAtMs = now().getTime() + 10 * 60_000;
    linkTokens.set(token, {
      sourcePhoneId: dev.deviceId,
      accountId: dev.accountId!,
      sourcePhoneName: dev.name,
      expiresAtMs,
    });
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  });

  // Claim a link transfer token on a new origin: creates a sibling phone in the same account and clones active pairings
  app.post('/api/devices/link-claim', async (req, reply) => {
    const parsed = linkClaimSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات نقل الربط غير صالحة' });
    }
    pruneExpiredLinkTokens();
    const { token, phonePublicKey, phoneName } = parsed.data;
    const entry = linkTokens.get(token);
    if (!entry) {
      return reply.code(404).send({ error: 'رمز نقل الربط غير صالح أو تم استخدامه مسبقًا' });
    }
    linkTokens.delete(token);

    if (entry.expiresAtMs < now().getTime()) {
      return reply.code(410).send({ error: 'انتهت صلاحية رابط نقل الربط — أنشئ رابطًا جديدًا من الإعدادات' });
    }

    const acct = db
      .prepare('SELECT id, timezone FROM accounts WHERE id = ?')
      .get(entry.accountId) as { id: string; timezone: string } | undefined;
    if (!acct) {
      return reply.code(404).send({ error: 'الحساب غير موجود' });
    }

    const sourcePairings = db
      .prepare(
        `SELECT desktop_id, perm_view, perm_control, perm_files, perm_unattended
         FROM pairings
         WHERE phone_id = ? AND revoked_at IS NULL`
      )
      .all(entry.sourcePhoneId) as Array<{
      desktop_id: string;
      perm_view: number;
      perm_control: number;
      perm_files: number;
      perm_unattended: number;
    }>;

    const newDeviceId = newId();
    const newDeviceToken = randomToken(32);
    const tokenHash = hashToken(newDeviceToken);
    const finalName = phoneName?.trim() || entry.sourcePhoneName || 'آيفوني';
    const nowIso = now().toISOString();

    db.exec('BEGIN;');
    try {
      db.prepare(
        `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
         VALUES (?, ?, 'phone', ?, ?, ?, ?, ?)`
      ).run(newDeviceId, entry.accountId, finalName, phonePublicKey, tokenHash, nowIso, nowIso);

      const insertPairing = db.prepare(
        `INSERT INTO pairings (id, account_id, phone_id, desktop_id, perm_view, perm_control, perm_files, perm_unattended, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      );
      for (const p of sourcePairings) {
        insertPairing.run(
          newId(),
          entry.accountId,
          newDeviceId,
          p.desktop_id,
          p.perm_view,
          p.perm_control,
          p.perm_files,
          p.perm_unattended,
          nowIso
        );
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    for (const p of sourcePairings) {
      hub.sendToDevice(p.desktop_id, { type: 'pairings.changed' });
    }

    return reply.code(201).send({
      accountId: entry.accountId,
      deviceId: newDeviceId,
      token: newDeviceToken,
      timezone: acct.timezone,
    });
  });

  app.get('/api/devices', { preHandler: requireAuth }, async (req) => {
    const dev = req.device!;
    const isPhone = dev.kind === 'phone';
    const rows = db
      .prepare(
        isPhone
          ? `SELECT p.id as pairing_id, d.id as device_id, d.kind, d.name, d.public_key,
                    p.perm_view, p.perm_control, p.perm_files, p.perm_unattended,
                    d.last_seen_at, p.last_session_at
             FROM pairings p
             JOIN devices d ON d.id = p.desktop_id
             WHERE p.phone_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL
             ORDER BY p.created_at DESC`
          : `SELECT p.id as pairing_id, d.id as device_id, d.kind, d.name, d.public_key,
                    p.perm_view, p.perm_control, p.perm_files, p.perm_unattended,
                    d.last_seen_at, p.last_session_at
             FROM pairings p
             JOIN devices d ON d.id = p.phone_id
             WHERE p.desktop_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL
             ORDER BY p.created_at DESC`
      )
      .all(dev.deviceId) as Array<{
      pairing_id: string;
      device_id: string;
      kind: 'phone' | 'desktop';
      name: string;
      public_key: string;
      perm_view: number;
      perm_control: number;
      perm_files: number;
      perm_unattended: number;
      last_seen_at: string | null;
      last_session_at: string | null;
    }>;

    const devices: PairedDeviceDto[] = rows.map((r) => ({
      pairingId: r.pairing_id,
      deviceId: r.device_id,
      kind: r.kind,
      name: r.name,
      publicKey: r.public_key,
      permissions: {
        view: Boolean(r.perm_view),
        control: Boolean(r.perm_control),
        files: Boolean(r.perm_files),
        unattended: Boolean(r.perm_unattended),
      },
      online: hub.isDeviceOnline(r.device_id),
      lastSeenAt: r.last_seen_at,
      lastSessionAt: r.last_session_at,
    }));

    return { devices };
  });

  app.patch('/api/devices/pairings/:pairingId', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'desktop') {
      return reply.code(403).send({ error: 'تعديل الصلاحيات متاح من إعدادات الكمبيوتر فقط' });
    }
    const { pairingId } = req.params as { pairingId: string };
    const parsed = updatePermsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات غير صالحة' });
    }

    const row = db
      .prepare(
        `SELECT id, phone_id, desktop_id, perm_view, perm_control, perm_files, perm_unattended
         FROM pairings WHERE id = ? AND desktop_id = ? AND revoked_at IS NULL`
      )
      .get(pairingId, dev.deviceId) as
      | {
          id: string;
          phone_id: string;
          desktop_id: string;
          perm_view: number;
          perm_control: number;
          perm_files: number;
          perm_unattended: number;
        }
      | undefined;

    if (!row) return reply.code(404).send({ error: 'الاقتران غير موجود' });

    const next = {
      view: parsed.data.view ?? Boolean(row.perm_view),
      control: parsed.data.control ?? Boolean(row.perm_control),
      files: parsed.data.files ?? Boolean(row.perm_files),
      unattended: parsed.data.unattended ?? Boolean(row.perm_unattended),
    };

    db.prepare(
      `UPDATE pairings
       SET perm_view = ?, perm_control = ?, perm_files = ?, perm_unattended = ?
       WHERE id = ?`
    ).run(
      next.view ? 1 : 0,
      next.control ? 1 : 0,
      next.files ? 1 : 0,
      next.unattended ? 1 : 0,
      pairingId
    );

    hub.sendToDevice(row.phone_id, {
      type: 'pairing.updated',
      pairingId,
      permissions: next,
    });
    hub.sendToDevice(row.desktop_id, {
      type: 'pairing.updated',
      pairingId,
      permissions: next,
    });

    return { pairingId, permissions: next };
  });

  app.delete('/api/devices/pairings/:pairingId', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    const { pairingId } = req.params as { pairingId: string };

    const row = db
      .prepare(
        `SELECT id, phone_id, desktop_id
         FROM pairings
         WHERE id = ? AND (phone_id = ? OR desktop_id = ?) AND revoked_at IS NULL`
      )
      .get(pairingId, dev.deviceId, dev.deviceId) as
      | { id: string; phone_id: string; desktop_id: string }
      | undefined;

    if (!row) return reply.code(404).send({ error: 'الاقتران غير موجود' });

    const nowIso = now().toISOString();
    db.prepare('UPDATE pairings SET revoked_at = ? WHERE id = ?').run(nowIso, pairingId);

    hub.closeSessionsForPairing(pairingId, 'تم إلغاء الاقتران وإنهاء الجلسة');
    hub.sendToDevice(row.phone_id, {
      type: 'pairing.revoked',
      pairingId,
      reason: 'تم إلغاء الاقتران',
    });
    hub.sendToDevice(row.desktop_id, {
      type: 'pairing.revoked',
      pairingId,
      reason: 'تم إلغاء الاقتران',
    });

    return { revoked: true, pairingId };
  });
}
