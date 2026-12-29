import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { hashToken, newId, randomToken } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';
import type { PairedDeviceDto } from '@jisr/shared';

const reclaimPairingItemSchema = z.object({
  pairingId: z.string().min(6),
  deviceId: z.string().min(6),
  accountId: z.string().min(6).optional(),
  name: z.string().min(1).max(80),
  publicKey: z.string().min(20),
  permissions: z.object({
    view: z.boolean().default(true),
    control: z.boolean().default(true),
    files: z.boolean().default(true),
    unattended: z.boolean().default(true),
  }),
});

const reclaimDeviceSchema = z.object({
  kind: z.enum(['phone', 'desktop']),
  deviceId: z.string().min(6),
  accountId: z.string().min(6).optional(),
  token: z.string().min(16),
  name: z.string().min(1).max(80),
  publicKey: z.string().min(20),
  timezone: z.string().min(1).max(60).optional(),
  shortcutKey: z.string().min(12).optional(),
  ts: z.number(),
  sig: z.string().min(20),
  pairings: z.array(reclaimPairingItemSchema).max(20).optional(),
});

function verifyEcdsaSignature(publicKeySpkiB64: string, message: string, sigB64: string): boolean {
  try {
    const keyObj = crypto.createPublicKey({
      key: Buffer.from(publicKeySpkiB64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(
      'sha256',
      Buffer.from(message, 'utf8'),
      { key: keyObj, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sigB64, 'base64')
    );
  } catch {
    return false;
  }
}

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

  // Cryptographic Self-Healing Forever Pairing:
  // If a cloud container restarts/migrates with an empty DB, a previously paired Phone or Desktop
  // proves ownership via its hardware-stored ECDSA P-256 private key and restores its exact identity,
  // token, Apple Pay shortcutKey, and pairings seamlessly with ZERO QR re-scan!
  app.post('/api/devices/reclaim', async (req, reply) => {
    const parsed = reclaimDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات استعادة الربط الدائم غير صالحة' });
    }
    const data = parsed.data;
    if (Math.abs(now().getTime() - data.ts) > 10 * 60_000) {
      return reply.code(400).send({ error: 'انتهت صلاحية توقيع الاستعادة — أعد المحاولة' });
    }

    const sigPayload = `reclaim|${data.kind}|${data.deviceId}|${data.accountId || ''}|${data.ts}`;
    if (!verifyEcdsaSignature(data.publicKey, sigPayload, data.sig)) {
      return reply.code(403).send({ error: 'فشل التحقق من التوقيع التشفيري للجهاز' });
    }

    const nowIso = now().toISOString();
    const tokenHash = hashToken(data.token);

    // Never reclaim a device that was explicitly revoked by the user
    const existingDev = db
      .prepare('SELECT id, public_key, revoked_at, account_id FROM devices WHERE id = ?')
      .get(data.deviceId) as
      | { id: string; public_key: string; revoked_at: string | null; account_id: string | null }
      | undefined;

    if (existingDev?.revoked_at) {
      return reply.code(403).send({ error: 'تم إلغاء صلاحية هذا الجهاز مسبقًا' });
    }
    if (existingDev && existingDev.public_key !== data.publicKey) {
      return reply.code(403).send({ error: 'تعارض في المفتاح العام للجهاز' });
    }

    db.exec('BEGIN;');
    try {
      if (data.kind === 'phone') {
        const accountId = data.accountId || existingDev?.account_id || newId();
        const tz = data.timezone || 'Asia/Riyadh';

        db.prepare(
          `INSERT OR IGNORE INTO accounts (id, timezone, settings_json, created_at)
           VALUES (?, ?, '{}', ?)`
        ).run(accountId, tz, nowIso);
        db.prepare(`INSERT OR IGNORE INTO call_settings (account_id) VALUES (?)`).run(accountId);

        if (!existingDev) {
          db.prepare(
            `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
             VALUES (?, ?, 'phone', ?, ?, ?, ?, ?)`
          ).run(data.deviceId, accountId, data.name, data.publicKey, tokenHash, nowIso, nowIso);
        } else {
          db.prepare(
            `UPDATE devices SET account_id = ?, name = ?, token_hash = ?, last_seen_at = ? WHERE id = ?`
          ).run(accountId, data.name, tokenHash, nowIso, data.deviceId);
        }

        // Restore permanent Apple Pay / Shortcut webhook key if preserved by phone
        if (data.shortcutKey) {
          db.prepare(
            `INSERT OR IGNORE INTO shortcut_tokens (account_id, token_hash, token_plain, created_at, last_used_at)
             VALUES (?, ?, ?, ?, NULL)`
          ).run(accountId, hashToken(data.shortcutKey), data.shortcutKey, nowIso);
        }

        // Restore saved desktop pairings (using deterministic placeholder token until desktop itself reclaims)
        for (const p of data.pairings || []) {
          const deskExists = db.prepare('SELECT id, revoked_at FROM devices WHERE id = ?').get(p.deviceId) as
            | { id: string; revoked_at: string | null }
            | undefined;
          if (deskExists?.revoked_at) continue;
          if (!deskExists) {
            db.prepare(
              `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
               VALUES (?, ?, 'desktop', ?, ?, ?, ?, ?)`
            ).run(p.deviceId, accountId, p.name, p.publicKey, hashToken(`pending:${p.deviceId}`), nowIso, nowIso);
          }
          const pairExists = db
            .prepare('SELECT id, revoked_at FROM pairings WHERE phone_id = ? AND desktop_id = ?')
            .get(data.deviceId, p.deviceId) as { id: string; revoked_at: string | null } | undefined;
          if (!pairExists) {
            db.prepare(
              `INSERT OR IGNORE INTO pairings
               (id, account_id, phone_id, desktop_id, perm_view, perm_control, perm_files, perm_unattended, revoked_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
            ).run(
              p.pairingId,
              accountId,
              data.deviceId,
              p.deviceId,
              p.permissions.view ? 1 : 0,
              p.permissions.control ? 1 : 0,
              p.permissions.files ? 1 : 0,
              p.permissions.unattended ? 1 : 0,
              nowIso
            );
          }
        }
      } else {
        // Desktop reclaim
        const primaryAccountId = data.pairings?.[0]?.accountId || existingDev?.account_id || null;
        if (primaryAccountId) {
          db.prepare(
            `INSERT OR IGNORE INTO accounts (id, timezone, settings_json, created_at)
             VALUES (?, 'Asia/Riyadh', '{}', ?)`
          ).run(primaryAccountId, nowIso);
          db.prepare(`INSERT OR IGNORE INTO call_settings (account_id) VALUES (?)`).run(primaryAccountId);
        }

        if (!existingDev) {
          db.prepare(
            `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
             VALUES (?, ?, 'desktop', ?, ?, ?, ?, ?)`
          ).run(data.deviceId, primaryAccountId, data.name, data.publicKey, tokenHash, nowIso, nowIso);
        } else {
          db.prepare(
            `UPDATE devices SET name = ?, token_hash = ?, last_seen_at = ?, account_id = COALESCE(account_id, ?) WHERE id = ?`
          ).run(data.name, tokenHash, nowIso, primaryAccountId, data.deviceId);
        }

        for (const p of data.pairings || []) {
          const phoneRow = db
            .prepare('SELECT id, account_id, revoked_at FROM devices WHERE id = ?')
            .get(p.deviceId) as { id: string; account_id: string | null; revoked_at: string | null } | undefined;
          if (phoneRow?.revoked_at) continue;
          const acctId = phoneRow?.account_id || p.accountId || primaryAccountId;
          if (!acctId) continue;

          db.prepare(
            `INSERT OR IGNORE INTO accounts (id, timezone, settings_json, created_at)
             VALUES (?, 'Asia/Riyadh', '{}', ?)`
          ).run(acctId, nowIso);
          db.prepare(`INSERT OR IGNORE INTO call_settings (account_id) VALUES (?)`).run(acctId);

          if (!phoneRow) {
            db.prepare(
              `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
               VALUES (?, ?, 'phone', ?, ?, ?, ?, ?)`
            ).run(p.deviceId, acctId, p.name, p.publicKey, hashToken(`pending:${p.deviceId}`), nowIso, nowIso);
          }

          const pairExists = db
            .prepare('SELECT id, revoked_at FROM pairings WHERE phone_id = ? AND desktop_id = ?')
            .get(p.deviceId, data.deviceId) as { id: string; revoked_at: string | null } | undefined;
          if (!pairExists) {
            db.prepare(
              `INSERT OR IGNORE INTO pairings
               (id, account_id, phone_id, desktop_id, perm_view, perm_control, perm_files, perm_unattended, revoked_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
            ).run(
              p.pairingId,
              acctId,
              p.deviceId,
              data.deviceId,
              p.permissions.view ? 1 : 0,
              p.permissions.control ? 1 : 0,
              p.permissions.files ? 1 : 0,
              p.permissions.unattended ? 1 : 0,
              nowIso
            );
          }
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    return { ok: true, reclaimed: true, deviceId: data.deviceId };
  });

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
