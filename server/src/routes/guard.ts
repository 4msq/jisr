import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { GuardEventDto, GuardSettingsDto, PcAlertDto } from '@jisr/shared';
import type { Db } from '../db.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';

interface RawGuardSettingsRow {
  account_id: string;
  armed: number;
  auto_lock_on_disconnect: number;
  disconnect_grace_sec: number;
  capture_on_activity: number;
  updated_at: string;
}

interface RawGuardEventRow {
  id: string;
  account_id: string;
  desktop_id: string;
  desktop_name: string;
  kind: string;
  message: string;
  image_data_url: string | null;
  created_at: string;
}

export function getGuardSettings(db: Db, accountId: string): GuardSettingsDto {
  const row = db
    .prepare('SELECT * FROM guard_settings WHERE account_id = ?')
    .get(accountId) as RawGuardSettingsRow | undefined;
  if (!row) {
    return {
      accountId,
      armed: false,
      autoLockOnDisconnect: false,
      disconnectGraceSec: 15,
      captureOnActivity: true,
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    accountId: row.account_id,
    armed: row.armed === 1,
    autoLockOnDisconnect: row.auto_lock_on_disconnect === 1,
    disconnectGraceSec: Math.max(5, Math.min(120, Number(row.disconnect_grace_sec || 15))),
    captureOnActivity: row.capture_on_activity === 1,
    updatedAt: row.updated_at,
  };
}

export function upsertGuardSettings(
  db: Db,
  accountId: string,
  patch: Partial<{
    armed: boolean;
    autoLockOnDisconnect: boolean;
    disconnectGraceSec: number;
    captureOnActivity: boolean;
  }>
): GuardSettingsDto {
  const cur = getGuardSettings(db, accountId);
  const next: GuardSettingsDto = {
    accountId,
    armed: patch.armed !== undefined ? Boolean(patch.armed) : cur.armed,
    autoLockOnDisconnect:
      patch.autoLockOnDisconnect !== undefined ? Boolean(patch.autoLockOnDisconnect) : cur.autoLockOnDisconnect,
    disconnectGraceSec:
      patch.disconnectGraceSec !== undefined
        ? Math.max(5, Math.min(120, Math.round(patch.disconnectGraceSec)))
        : cur.disconnectGraceSec,
    captureOnActivity:
      patch.captureOnActivity !== undefined ? Boolean(patch.captureOnActivity) : cur.captureOnActivity,
    updatedAt: new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO guard_settings (account_id, armed, auto_lock_on_disconnect, disconnect_grace_sec, capture_on_activity, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       armed = excluded.armed,
       auto_lock_on_disconnect = excluded.auto_lock_on_disconnect,
       disconnect_grace_sec = excluded.disconnect_grace_sec,
       capture_on_activity = excluded.capture_on_activity,
       updated_at = excluded.updated_at`
  ).run(
    next.accountId,
    next.armed ? 1 : 0,
    next.autoLockOnDisconnect ? 1 : 0,
    next.disconnectGraceSec,
    next.captureOnActivity ? 1 : 0,
    next.updatedAt
  );

  return next;
}

export function recordGuardEventAndAlert(
  db: Db,
  hub: WsHub,
  push: PushService,
  params: {
    accountId: string;
    desktopId: string;
    desktopName: string;
    kind: 'guard_intrusion' | 'guard_locked' | 'manual_capture';
    title: string;
    message: string;
    severity?: 'info' | 'warning' | 'critical';
    imageDataUrl?: string | null;
  }
): { event: GuardEventDto; alert: PcAlertDto } {
  const nowIso = new Date().toISOString();
  const evId = newId();
  const img = params.imageDataUrl && params.imageDataUrl.length <= 2_500_000 ? params.imageDataUrl : null;

  db.prepare(
    `INSERT INTO guard_events (id, account_id, desktop_id, desktop_name, kind, message, image_data_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(evId, params.accountId, params.desktopId, params.desktopName, params.kind, params.message, img, nowIso);

  db.prepare(
    `DELETE FROM guard_events
     WHERE account_id = ? AND id NOT IN (
       SELECT id FROM guard_events WHERE account_id = ? ORDER BY created_at DESC LIMIT 25
     )`
  ).run(params.accountId, params.accountId);

  const alertId = newId();
  const severity = params.severity || (params.kind === 'guard_intrusion' ? 'critical' : 'info');
  const suggestedAction =
    params.kind === 'guard_intrusion'
      ? { label: 'إيقاف الحماية', kind: 'disarm_guard' as const, payload: {} }
      : null;

  db.prepare(
    `INSERT INTO pc_alerts (id, account_id, desktop_id, desktop_name, kind, severity, title, body, image_url, action_json, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    alertId,
    params.accountId,
    params.desktopId,
    params.desktopName,
    params.kind === 'manual_capture' ? 'guard_intrusion' : params.kind,
    severity,
    params.title,
    params.message,
    img,
    suggestedAction ? JSON.stringify(suggestedAction) : null,
    nowIso
  );

  const event: GuardEventDto = {
    id: evId,
    accountId: params.accountId,
    desktopId: params.desktopId,
    desktopName: params.desktopName,
    kind: params.kind,
    message: params.message,
    imageDataUrl: img,
    createdAt: nowIso,
  };

  const alert: PcAlertDto = {
    id: alertId,
    accountId: params.accountId,
    desktopId: params.desktopId,
    desktopName: params.desktopName,
    kind: params.kind === 'manual_capture' ? 'guard_intrusion' : params.kind,
    severity,
    title: params.title,
    body: params.message,
    imageUrl: img,
    suggestedAction,
    readAt: null,
    createdAt: nowIso,
  };

  hub.sendToAccountPhones(params.accountId, { type: 'pc.alert', alert });
  void push
    .sendToAccountPhones(params.accountId, {
      title: `جسر · ${alert.title}`,
      body: alert.body,
      url: '/settings',
    })
    .catch(() => {});

  return { event, alert };
}

const updateGuardSchema = z.object({
  armed: z.boolean().optional(),
  autoLockOnDisconnect: z.boolean().optional(),
  disconnectGraceSec: z.number().int().min(5).max(120).optional(),
  captureOnActivity: z.boolean().optional(),
});

const guardEventSchema = z.object({
  kind: z.enum(['guard_intrusion', 'guard_locked']).default('guard_intrusion'),
  message: z.string().min(2).max(400),
  imageDataUrl: z.string().max(2_500_000).nullable().optional(),
});

export function registerGuardRoutes(app: FastifyInstance, db: Db, hub: WsHub, push: PushService) {
  const requireAccount = makeAuthPreHandler(db, true);
  const requireDevice = makeAuthPreHandler(db, false);

  // Auto-Lock PC when paired phone disconnects (with configurable grace period)
  const pendingLockTimers = new Map<string, NodeJS.Timeout>();

  hub.onDeviceConnect((dev) => {
    if (dev.kind === 'phone' && dev.accountId) {
      const existing = pendingLockTimers.get(dev.accountId);
      if (existing) {
        clearTimeout(existing);
        pendingLockTimers.delete(dev.accountId);
      }
    }
  });

  hub.onDeviceDisconnect((dev) => {
    if (dev.kind !== 'phone' || !dev.accountId) return;
    const accountId = dev.accountId;
    const settings = getGuardSettings(db, accountId);
    if (!settings.autoLockOnDisconnect) return;

    // If another phone on the same account is still online, do not lock
    const phones = db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
      .all(accountId) as Array<{ id: string }>;
    if (phones.some((p) => hub.isDeviceOnline(p.id))) return;

    const prev = pendingLockTimers.get(accountId);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(async () => {
      pendingLockTimers.delete(accountId);
      const latestSettings = getGuardSettings(db, accountId);
      if (!latestSettings.autoLockOnDisconnect) return;
      const curPhones = db
        .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
        .all(accountId) as Array<{ id: string }>;
      if (curPhones.some((p) => hub.isDeviceOnline(p.id))) return;

      const lockRes = await hub.executePcCommandForAccount(accountId, { kind: 'power', action: 'lock' }, 8_000);
      if (lockRes.ok) {
        const deskRow = db
          .prepare(
            `SELECT d.id, d.name FROM pairings p JOIN devices d ON d.id = p.desktop_id
             WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL LIMIT 1`
          )
          .get(accountId) as { id: string; name: string } | undefined;
        recordGuardEventAndAlert(db, hub, push, {
          accountId,
          desktopId: deskRow?.id || 'pc',
          desktopName: lockRes.desktopName || deskRow?.name || 'الكمبيوتر',
          kind: 'guard_locked',
          title: 'تم قفل الكمبيوتر تلقائيًا',
          message: 'انقطع اتصال جوالك عن الشبكة، فقام جسر بقفل شاشة الويندوز تلقائيًا لحمايتك.',
          severity: 'info',
        });
      }
    }, settings.disconnectGraceSec * 1000);

    pendingLockTimers.set(accountId, timer);
  });

  app.get('/api/guard/settings', { preHandler: requireDevice }, async (req) => {
    const dev = req.device!;
    let accountId = dev.accountId || '';
    if (!accountId && dev.kind === 'desktop') {
      const pair = db
        .prepare('SELECT account_id FROM pairings WHERE desktop_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
        .get(dev.deviceId) as { account_id: string } | undefined;
      if (pair?.account_id) accountId = pair.account_id;
    }
    if (!accountId) {
      return {
        settings: {
          accountId: '',
          armed: false,
          autoLockOnDisconnect: false,
          disconnectGraceSec: 15,
          captureOnActivity: true,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    return { settings: getGuardSettings(db, accountId) };
  });

  app.put('/api/guard/settings', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = updateGuardSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'إعدادات الحماية غير صالحة' });
    }
    const accountId = req.device!.accountId!;
    const settings = upsertGuardSettings(db, accountId, parsed.data);
    hub.sendToAccountAllDevices(accountId, { type: 'guard.updated', settings });
    void hub
      .executePcCommandForAccount(
        accountId,
        {
          kind: 'set_guard_state',
          armed: settings.armed,
          captureOnActivity: settings.captureOnActivity,
        },
        6_000
      )
      .catch(() => {});
    return { ok: true, settings };
  });

  app.get('/api/guard/events', { preHandler: requireAccount }, async (req) => {
    const rows = db
      .prepare('SELECT * FROM guard_events WHERE account_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(req.device!.accountId!) as unknown as RawGuardEventRow[];
    return {
      items: rows.map((r) => ({
        id: r.id,
        accountId: r.account_id,
        desktopId: r.desktop_id,
        desktopName: r.desktop_name,
        kind: r.kind,
        message: r.message,
        imageDataUrl: r.image_data_url,
        createdAt: r.created_at,
      })),
    };
  });

  app.post('/api/guard/event', { preHandler: requireDevice, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const parsed = guardEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات حدث الحماية غير صالحة' });
    }
    const dev = req.device!;
    let accountId = dev.accountId || '';
    if (!accountId && dev.kind === 'desktop') {
      const pair = db
        .prepare('SELECT account_id FROM pairings WHERE desktop_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
        .get(dev.deviceId) as { account_id: string } | undefined;
      if (pair?.account_id) accountId = pair.account_id;
    }
    if (!accountId) return { ok: false, skipped: true };

    const { event, alert } = recordGuardEventAndAlert(db, hub, push, {
      accountId,
      desktopId: dev.deviceId,
      desktopName: dev.name,
      kind: parsed.data.kind,
      title: parsed.data.kind === 'guard_intrusion' ? 'تنبيه حماية: نشاط على الكمبيوتر!' : 'قفل تلقائي للكمبيوتر',
      message: parsed.data.message,
      imageDataUrl: parsed.data.imageDataUrl ?? null,
    });
    return { ok: true, event, alert };
  });

  // On-demand camera snapshot from the iPhone
  app.post('/api/guard/capture', { preHandler: requireAccount }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const res = await hub.executePcCommandForAccount(accountId, { kind: 'capture_webcam' }, 15_000);
    if (!res.ok || !res.data) {
      return reply.code(503).send({ error: res.error || 'تعذّر التقاط صورة من كاميرا الكمبيوتر' });
    }
    const imageDataUrl = typeof res.data.imageDataUrl === 'string' ? res.data.imageDataUrl : null;
    const source = String(res.data.source || 'webcam');
    const deskRow = db
      .prepare(
        `SELECT d.id, d.name FROM pairings p JOIN devices d ON d.id = p.desktop_id
         WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL LIMIT 1`
      )
      .get(accountId) as { id: string; name: string } | undefined;

    if (imageDataUrl) {
      recordGuardEventAndAlert(db, hub, push, {
        accountId,
        desktopId: deskRow?.id || 'pc',
        desktopName: res.desktopName || deskRow?.name || 'الكمبيوتر',
        kind: 'manual_capture',
        title: source === 'webcam' ? 'لقطة كاميرا الكمبيوتر' : 'لقطة شاشة الحماية',
        message:
          source === 'webcam'
            ? 'تم التقاط صورة حية من كاميرا الكمبيوتر بنجاح.'
            : 'لا توجد كاميرا متصلة — تم التقاط صورة فورية لشاشة الكمبيوتر.',
        severity: 'info',
        imageDataUrl,
      });
    }
    return { ok: true, imageDataUrl, source, capturedAt: new Date().toISOString() };
  });
}
