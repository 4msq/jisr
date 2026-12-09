import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { hashToken, newId, randomToken } from '../crypto.js';
import { computeKeyFingerprint, computeSasCode } from '@jisr/shared';
import type { WsHub } from '../ws/hub.js';

const registerDesktopSchema = z.object({
  name: z.string().min(1).max(80),
  publicKey: z.string().min(20),
});

const claimSchema = z.object({
  pairingId: z.string().min(1),
  secret: z.string().min(8),
  phonePublicKey: z.string().min(20),
  phoneName: z.string().min(1).max(80).default('جوالي'),
});

const directPairSchema = z.object({
  desktopId: z.string().min(1),
  phoneName: z.string().min(1).max(80).optional(),
  phonePublicKey: z.string().min(20).optional(),
});

const decisionSchema = z.object({
  approve: z.boolean(),
  permissions: z
    .object({
      view: z.boolean().default(true),
      control: z.boolean().default(true),
      files: z.boolean().default(true),
      unattended: z.boolean().default(false),
    })
    .optional(),
});

export function registerPairingRoutes(
  app: FastifyInstance,
  db: Db,
  config: ServerConfig,
  hub: WsHub,
  now: () => Date
) {
  const requireAuth = makeAuthPreHandler(db, false);
  const requirePhoneAccount = makeAuthPreHandler(db, true);

  // Light in-memory rate limit for unauthenticated discovery endpoint
  const discoverHits = new Map<string, { count: number; resetAt: number }>();

  // Discover desktops registered on this server (zero-QR direct IP pairing)
  app.get('/api/pairing/discover', async (req, reply) => {
    const ip = req.ip || 'unknown';
    const nowMs = now().getTime();
    if (discoverHits.size > 500) {
      for (const [k, v] of discoverHits) {
        if (v.resetAt <= nowMs) discoverHits.delete(k);
      }
    }
    const entry = discoverHits.get(ip);
    if (entry && entry.resetAt > nowMs) {
      if (entry.count >= 60) {
        return reply.code(429).send({ error: 'تم تجاوز حد طلبات الاكتشاف، حاول بعد لحظات' });
      }
      entry.count += 1;
    } else {
      discoverHits.set(ip, { count: 1, resetAt: nowMs + 60_000 });
    }

    const rows = db
      .prepare(
        `SELECT id, name, last_seen_at
         FROM devices
         WHERE kind = 'desktop' AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, created_at DESC`
      )
      .all() as Array<{ id: string; name: string; last_seen_at: string | null }>;

    const desktops = rows
      .map((r) => ({
        desktopId: r.id,
        name: r.name,
        online: hub.isDeviceOnline(r.id),
        lastSeenAt: r.last_seen_at,
      }))
      .sort((a, b) => Number(b.online) - Number(a.online));

    return desktops;
  });

  // Direct IP pairing request from phone (zero QR required; desktop approves 6-digit SAS)
  app.post('/api/pairing/direct', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'phone') {
      return reply.code(403).send({ error: 'هذا الإجراء مخصص للجوال فقط' });
    }
    if (!dev.accountId) {
      return reply.code(403).send({ error: 'الجهاز غير مرتبط بحساب بعد' });
    }

    const parsed = directPairSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات طلب الربط المباشر غير صالحة' });
    }

    const { desktopId } = parsed.data;
    const desktop = db
      .prepare(
        `SELECT id, name, public_key
         FROM devices
         WHERE id = ? AND kind = 'desktop' AND revoked_at IS NULL`
      )
      .get(desktopId) as { id: string; name: string; public_key: string } | undefined;

    if (!desktop) {
      return reply.code(404).send({ error: 'الكمبيوتر المطلوب غير موجود' });
    }
    if (!hub.isDeviceOnline(desktop.id)) {
      return reply.code(409).send({ error: 'الكمبيوتر غير متصل حاليًا — تأكد من تشغيل تطبيق جسر على الكمبيوتر' });
    }

    const phoneName = parsed.data.phoneName?.trim() || dev.name || 'جوالي';
    const phonePublicKey = parsed.data.phonePublicKey || dev.publicKey;
    if (phoneName !== dev.name || phonePublicKey !== dev.publicKey) {
      db.prepare('UPDATE devices SET name = ?, public_key = ? WHERE id = ?').run(
        phoneName,
        phonePublicKey,
        dev.deviceId
      );
    }

    const pairingId = newId();
    const secret = randomToken(18);
    const secretHash = hashToken(secret);
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + 120_000);
    const expiresAtIso = expiresAt.toISOString();

    // Expire previous open sessions for this desktop
    db.prepare(
      `UPDATE pairing_sessions SET status = 'expired' WHERE desktop_id = ? AND status = 'open'`
    ).run(desktop.id);

    db.prepare(
      `INSERT INTO pairing_sessions (id, desktop_id, secret_hash, expires_at, status, phone_device_id, phone_public_key, phone_name, created_at)
       VALUES (?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`
    ).run(
      pairingId,
      desktop.id,
      secretHash,
      expiresAtIso,
      dev.deviceId,
      phonePublicKey,
      phoneName,
      createdAt.toISOString()
    );

    const sas = await computeSasCode(pairingId, desktop.public_key, phonePublicKey);

    hub.sendToDevice(desktop.id, {
      type: 'pairing.direct_request',
      pairingId,
      phoneId: dev.deviceId,
      phoneName,
      sas,
      expiresAt: expiresAtIso,
    });

    return reply.code(201).send({
      pairingId,
      sas,
      expiresAt: expiresAtIso,
      desktopName: desktop.name,
      status: 'claimed',
    });
  });

  // Desktop registers itself once (gets persistent desktopId + bearer token)
  app.post('/api/desktops/register', async (req, reply) => {
    const parsed = registerDesktopSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الجهاز غير صالحة' });
    }
    const { name, publicKey } = parsed.data;
    const desktopId = newId();
    const token = randomToken(32);
    const tokenHash = hashToken(token);
    const nowIso = now().toISOString();

    db.prepare(
      `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, last_seen_at, created_at)
       VALUES (?, NULL, 'desktop', ?, ?, ?, ?, ?)`
    ).run(desktopId, name, publicKey, tokenHash, nowIso, nowIso);

    return reply.code(201).send({ desktopId, token });
  });

  // Desktop opens a 2-minute single-use pairing session
  app.post('/api/pairing/sessions', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'desktop') {
      return reply.code(403).send({ error: 'هذا الإجراء مخصص لعميل الكمبيوتر فقط' });
    }

    const pairingId = newId();
    const secret = randomToken(18);
    const secretHash = hashToken(secret);
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + 120_000);

    // Expire previous open sessions for this desktop
    db.prepare(
      `UPDATE pairing_sessions SET status = 'expired' WHERE desktop_id = ? AND status = 'open'`
    ).run(dev.deviceId);

    db.prepare(
      `INSERT INTO pairing_sessions (id, desktop_id, secret_hash, expires_at, status, created_at)
       VALUES (?, ?, ?, ?, 'open', ?)`
    ).run(pairingId, dev.deviceId, secretHash, expiresAt.toISOString(), createdAt.toISOString());

    const fingerprint = await computeKeyFingerprint(dev.publicKey);
    const preferredServerUrl = config.tailscaleUrl || config.publicUrl || config.lanUrl;
    const payload = {
      pairingId,
      secret,
      desktopId: dev.deviceId,
      desktopKeyFingerprint: fingerprint,
      server: preferredServerUrl,
      tailscaleUrl: config.tailscaleUrl || undefined,
      lanUrl: config.lanUrl || undefined,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const qrUrl = `${preferredServerUrl}/pair#${encoded}`;

    return reply.code(201).send({
      pairingId,
      secret,
      expiresAt: expiresAt.toISOString(),
      qrUrl,
      desktopKeyFingerprint: fingerprint,
    });
  });

  // Desktop polls its current pairing session status (to see when claimed & display SAS)
  app.get('/api/pairing/sessions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    const { id } = req.params as { id: string };
    const sess = db
      .prepare(
        `SELECT id, desktop_id, expires_at, status, phone_device_id, phone_public_key, phone_name
         FROM pairing_sessions WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          desktop_id: string;
          expires_at: string;
          status: string;
          phone_device_id: string | null;
          phone_public_key: string | null;
          phone_name: string | null;
        }
      | undefined;

    if (!sess) return reply.code(404).send({ error: 'جلسة الاقتران غير موجودة' });
    if (dev.kind === 'desktop' && sess.desktop_id !== dev.deviceId) {
      return reply.code(403).send({ error: 'غير مصرح' });
    }
    if (dev.kind === 'phone' && sess.phone_device_id !== dev.deviceId) {
      return reply.code(403).send({ error: 'غير مصرح' });
    }

    if ((sess.status === 'open' || sess.status === 'claimed') && Date.parse(sess.expires_at) < now().getTime()) {
      db.prepare(`UPDATE pairing_sessions SET status = 'expired' WHERE id = ?`).run(id);
      sess.status = 'expired';
    }

    let sas: string | null = null;
    if (sess.phone_public_key) {
      const desktop = db
        .prepare('SELECT public_key FROM devices WHERE id = ?')
        .get(sess.desktop_id) as { public_key: string } | undefined;
      if (desktop) {
        sas = await computeSasCode(sess.id, desktop.public_key, sess.phone_public_key);
      }
    }

    let pairing = null;
    if (sess.status === 'approved' && sess.phone_device_id) {
      const pRow = db
        .prepare(
          `SELECT p.id, p.perm_view, p.perm_control, p.perm_files, p.perm_unattended,
                  d.id as desktop_id, d.name as desktop_name, d.public_key as desktop_public_key
           FROM pairings p
           JOIN devices d ON d.id = p.desktop_id
           WHERE p.phone_id = ? AND p.desktop_id = ? AND p.revoked_at IS NULL`
        )
        .get(sess.phone_device_id, sess.desktop_id) as
        | {
            id: string;
            perm_view: number;
            perm_control: number;
            perm_files: number;
            perm_unattended: number;
            desktop_id: string;
            desktop_name: string;
            desktop_public_key: string;
          }
        | undefined;
      if (pRow) {
        pairing = {
          pairingId: pRow.id,
          desktopId: pRow.desktop_id,
          desktopName: pRow.desktop_name,
          desktopPublicKey: pRow.desktop_public_key,
          permissions: {
            view: Boolean(pRow.perm_view),
            control: Boolean(pRow.perm_control),
            files: Boolean(pRow.perm_files),
            unattended: Boolean(pRow.perm_unattended),
          },
        };
      }
    }

    return {
      pairingId: sess.id,
      status: sess.status,
      expiresAt: sess.expires_at,
      phoneId: sess.phone_device_id,
      phoneName: sess.phone_name,
      phonePublicKey: sess.phone_public_key,
      sas,
      pairing,
    };
  });

  // Phone claims the QR pairing session
  app.post('/api/pairing/claim', { preHandler: requirePhoneAccount }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'phone') {
      return reply.code(403).send({ error: 'هذا الإجراء مخصص للجوال فقط' });
    }
    const parsed = claimSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الاقتران غير صالحة' });
    }
    const { pairingId, secret, phonePublicKey, phoneName } = parsed.data;

    const sess = db
      .prepare(
        `SELECT ps.id, ps.desktop_id, ps.secret_hash, ps.expires_at, ps.status,
                d.name as desktop_name, d.public_key as desktop_public_key
         FROM pairing_sessions ps
         JOIN devices d ON d.id = ps.desktop_id
         WHERE ps.id = ?`
      )
      .get(pairingId) as
      | {
          id: string;
          desktop_id: string;
          secret_hash: string;
          expires_at: string;
          status: string;
          desktop_name: string;
          desktop_public_key: string;
        }
      | undefined;

    if (!sess) {
      return reply.code(404).send({ error: 'رمز الاقتران غير موجود' });
    }

    if (Date.parse(sess.expires_at) < now().getTime()) {
      db.prepare(`UPDATE pairing_sessions SET status = 'expired' WHERE id = ?`).run(pairingId);
      return reply.code(410).send({ error: 'انتهت صلاحية رمز QR — اطلب رمزًا جديدًا من الكمبيوتر' });
    }

    if (sess.status !== 'open') {
      return reply.code(409).send({ error: 'تم استخدام رمز QR هذا مسبقًا' });
    }

    if (hashToken(secret) !== sess.secret_hash) {
      return reply.code(403).send({ error: 'رمز التحقق السري غير صحيح' });
    }

    // Atomically mark claimed
    const upd = db
      .prepare(
        `UPDATE pairing_sessions
         SET status = 'claimed', phone_device_id = ?, phone_public_key = ?, phone_name = ?
         WHERE id = ? AND status = 'open'`
      )
      .run(dev.deviceId, phonePublicKey, phoneName, pairingId);

    if (upd.changes === 0) {
      return reply.code(409).send({ error: 'تم استخدام رمز QR هذا مسبقًا' });
    }

    // Update phone name/public key if changed
    db.prepare('UPDATE devices SET name = ?, public_key = ? WHERE id = ?').run(
      phoneName,
      phonePublicKey,
      dev.deviceId
    );

    const sas = await computeSasCode(pairingId, sess.desktop_public_key, phonePublicKey);

    return {
      pairingId,
      desktopId: sess.desktop_id,
      desktopName: sess.desktop_name,
      desktopPublicKey: sess.desktop_public_key,
      sas,
    };
  });

  // Desktop approves or rejects the claimed pairing session
  app.post('/api/pairing/sessions/:id/decision', { preHandler: requireAuth }, async (req, reply) => {
    const dev = req.device!;
    if (dev.kind !== 'desktop') {
      return reply.code(403).send({ error: 'هذا الإجراء مخصص لعميل الكمبيوتر فقط' });
    }
    const { id } = req.params as { id: string };
    const parsed = decisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'قرار غير صالح' });
    }

    const sess = db
      .prepare(
        `SELECT id, desktop_id, expires_at, status, phone_device_id, phone_public_key, phone_name
         FROM pairing_sessions WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          desktop_id: string;
          expires_at: string;
          status: string;
          phone_device_id: string | null;
          phone_public_key: string | null;
          phone_name: string | null;
        }
      | undefined;

    if (!sess || sess.desktop_id !== dev.deviceId) {
      return reply.code(404).send({ error: 'جلسة الاقتران غير موجودة' });
    }
    if (Date.parse(sess.expires_at) < now().getTime()) {
      db.prepare(`UPDATE pairing_sessions SET status = 'expired' WHERE id = ?`).run(id);
      return reply.code(410).send({ error: 'انتهت مهلة جلسة الاقتران' });
    }
    if (sess.status !== 'claimed' || !sess.phone_device_id || !sess.phone_public_key) {
      return reply.code(409).send({ error: 'جلسة الاقتران ليست في حالة انتظار الموافقة' });
    }

    if (!parsed.data.approve) {
      db.prepare(`UPDATE pairing_sessions SET status = 'rejected' WHERE id = ?`).run(id);
      return { status: 'rejected' };
    }

    const phone = db
      .prepare('SELECT id, account_id, name, public_key, last_seen_at FROM devices WHERE id = ?')
      .get(sess.phone_device_id) as
      | { id: string; account_id: string; name: string; public_key: string; last_seen_at: string | null }
      | undefined;

    if (!phone || !phone.account_id) {
      return reply.code(404).send({ error: 'حساب الجوال غير موجود' });
    }

    const perms = parsed.data.permissions ?? { view: true, control: true, files: true, unattended: false };
    const unattendedVal = perms.unattended ? 1 : 0;
    const pairingRowId = newId();
    const nowIso = now().toISOString();

    db.exec('BEGIN;');
    try {
      db.prepare(`UPDATE pairing_sessions SET status = 'approved' WHERE id = ?`).run(id);
      db.prepare(`UPDATE devices SET account_id = ? WHERE id = ?`).run(phone.account_id, dev.deviceId);
      // Upsert pairing (replace if previously revoked between same phone and desktop)
      db.prepare(
        `INSERT INTO pairings (id, account_id, phone_id, desktop_id, perm_view, perm_control, perm_files, perm_unattended, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(phone_id, desktop_id) DO UPDATE SET
           account_id = excluded.account_id,
           perm_view = excluded.perm_view,
           perm_control = excluded.perm_control,
           perm_files = excluded.perm_files,
           perm_unattended = excluded.perm_unattended,
           revoked_at = NULL`
      ).run(
        pairingRowId,
        phone.account_id,
        phone.id,
        dev.deviceId,
        perms.view ? 1 : 0,
        perms.control ? 1 : 0,
        perms.files ? 1 : 0,
        unattendedVal,
        nowIso
      );
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    const finalPairing = db
      .prepare('SELECT id FROM pairings WHERE phone_id = ? AND desktop_id = ?')
      .get(phone.id, dev.deviceId) as { id: string };

    const permissions = {
      view: perms.view,
      control: perms.control,
      files: perms.files,
      unattended: Boolean(perms.unattended),
    };

    hub.sendToDevice(phone.id, {
      type: 'pairing.approved',
      pairing: {
        pairingId: finalPairing.id,
        deviceId: dev.deviceId,
        kind: 'desktop',
        name: dev.name,
        publicKey: dev.publicKey,
        permissions,
        online: hub.isDeviceOnline(dev.deviceId),
        lastSeenAt: nowIso,
        lastSessionAt: null,
      },
    });

    return {
      status: 'approved',
      pairing: {
        pairingId: finalPairing.id,
        deviceId: phone.id,
        kind: 'phone',
        name: phone.name,
        publicKey: phone.public_key,
        permissions,
        online: hub.isDeviceOnline(phone.id),
        lastSeenAt: phone.last_seen_at,
        lastSessionAt: null,
      },
    };
  });
}
