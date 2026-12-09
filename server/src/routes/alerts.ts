import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PcAlertDto, PcAlertKind, PcAlertSeverity, PcAlertSuggestedAction } from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import type { ServerConfig } from '../config.js';
import { upsertGuardSettings } from './guard.js';
import { evaluateSmartTriggersForAlert } from './triggers.js';

interface RawAlertRow {
  id: string;
  account_id: string;
  desktop_id: string;
  desktop_name: string;
  kind: PcAlertKind;
  severity: PcAlertSeverity;
  title: string;
  body: string;
  image_url?: string | null;
  action_json?: string | null;
  read_at: string | null;
  created_at: string;
}

function rowToAlertDto(r: RawAlertRow): PcAlertDto {
  let suggestedAction: PcAlertSuggestedAction | null = null;
  if (r.action_json) {
    try {
      suggestedAction = JSON.parse(r.action_json) as PcAlertSuggestedAction;
    } catch {
      suggestedAction = null;
    }
  }
  return {
    id: r.id,
    accountId: r.account_id,
    desktopId: r.desktop_id,
    desktopName: r.desktop_name,
    kind: r.kind,
    severity: r.severity,
    title: r.title,
    body: r.body,
    imageUrl: r.image_url ?? null,
    suggestedAction,
    readAt: r.read_at,
    createdAt: r.created_at,
  };
}

const emitAlertSchema = z.object({
  kind: z.enum([
    'cpu_high',
    'ram_high',
    'battery_low',
    'download_done',
    'meeting_soon',
    'guard_intrusion',
    'guard_locked',
    'build_done',
    'custom',
  ]),
  severity: z.enum(['info', 'warning', 'critical']).default('info'),
  title: z.string().min(2).max(160),
  body: z.string().min(2).max(400),
  imageUrl: z.string().max(2_500_000).nullable().optional(),
  suggestedAction: z
    .object({
      label: z.string().min(1).max(80),
      kind: z.enum(['process_kill', 'run_scene', 'disarm_guard', 'open_file']),
      payload: z.record(z.unknown()),
    })
    .nullable()
    .optional(),
});

export function registerAlertRoutes(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  push: PushService,
  config?: ServerConfig
) {
  const requireAccount = makeAuthPreHandler(db, true);
  const requireDevice = makeAuthPreHandler(db, false);

  app.get('/api/alerts', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const rows = db
      .prepare(
        `SELECT * FROM pc_alerts
         WHERE account_id = ?
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .all(accountId) as unknown as RawAlertRow[];
    const items = rows.map(rowToAlertDto);
    const unreadCount = items.filter((a) => !a.readAt).length;
    return { items, unreadCount };
  });

  app.post('/api/alerts/emit', { preHandler: requireDevice }, async (req, reply) => {
    const parsed = emitAlertSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات التنبيه غير صالحة' });
    }
    const dev = req.device!;
    let accountId = dev.accountId || '';
    if (!accountId && dev.kind === 'desktop') {
      const pair = db
        .prepare(
          'SELECT account_id FROM pairings WHERE desktop_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1'
        )
        .get(dev.deviceId) as { account_id: string } | undefined;
      if (pair?.account_id) accountId = pair.account_id;
    }
    if (!accountId) {
      return { ok: false, skipped: true, reason: 'لا يوجد حساب مقترن بعد' };
    }

    const nowIso = new Date().toISOString();
    const id = newId();
    const imageUrl = parsed.data.imageUrl ?? null;
    const suggestedAction = parsed.data.suggestedAction ?? null;

    db.prepare(
      `INSERT INTO pc_alerts (id, account_id, desktop_id, desktop_name, kind, severity, title, body, image_url, action_json, read_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      id,
      accountId,
      dev.deviceId,
      dev.name,
      parsed.data.kind,
      parsed.data.severity,
      parsed.data.title,
      parsed.data.body,
      imageUrl,
      suggestedAction ? JSON.stringify(suggestedAction) : null,
      nowIso
    );

    // Keep latest 60 alerts per account
    db.prepare(
      `DELETE FROM pc_alerts
       WHERE account_id = ? AND id NOT IN (
         SELECT id FROM pc_alerts WHERE account_id = ? ORDER BY created_at DESC LIMIT 60
       )`
    ).run(accountId, accountId);

    const alert: PcAlertDto = {
      id,
      accountId,
      desktopId: dev.deviceId,
      desktopName: dev.name,
      kind: parsed.data.kind,
      severity: parsed.data.severity,
      title: parsed.data.title,
      body: parsed.data.body,
      imageUrl,
      suggestedAction,
      readAt: null,
      createdAt: nowIso,
    };

    hub.sendToAccountPhones(accountId, { type: 'pc.alert', alert });
    void evaluateSmartTriggersForAlert({ db, hub, push, config, accountId, alert }).catch(() => {});
    void push
      .sendToAccountPhones(accountId, {
        title: `جسر · ${alert.title}`,
        body: alert.body,
        url: '/',
      })
      .catch(() => {});

    return { ok: true, alert };
  });

  app.post('/api/alerts/mark-read', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { alertId?: string };
    const nowIso = new Date().toISOString();
    if (body.alertId) {
      db.prepare('UPDATE pc_alerts SET read_at = ? WHERE account_id = ? AND id = ?').run(
        nowIso,
        accountId,
        body.alertId
      );
    } else {
      db.prepare('UPDATE pc_alerts SET read_at = ? WHERE account_id = ? AND read_at IS NULL').run(
        nowIso,
        accountId
      );
    }
    return { ok: true };
  });

  app.post('/api/alerts/:id/act', { preHandler: requireAccount }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const accountId = req.device!.accountId!;
    const row = db
      .prepare('SELECT * FROM pc_alerts WHERE id = ? AND account_id = ?')
      .get(id, accountId) as RawAlertRow | undefined;
    if (!row) return reply.code(404).send({ error: 'التنبيه غير موجود' });

    const alert = rowToAlertDto(row);
    const act = alert.suggestedAction;
    if (!act) return reply.code(400).send({ error: 'لا يوجد إجراء مرتبط بهذا التنبيه' });

    let message = 'تم تنفيذ الإجراء';
    if (act.kind === 'process_kill') {
      const name = typeof act.payload.name === 'string' ? act.payload.name : undefined;
      const pid = typeof act.payload.pid === 'number' ? act.payload.pid : undefined;
      const res = await hub.executePcCommandForAccount(accountId, { kind: 'process_kill', name, pid }, 8_000);
      if (!res.ok) return reply.code(502).send({ error: res.error || 'تعذّر إغلاق البرنامج' });
      message = `تم إغلاق ${name || pid} بنجاح`;
    } else if (act.kind === 'disarm_guard') {
      const settings = upsertGuardSettings(db, accountId, { armed: false });
      hub.sendToAccountAllDevices(accountId, { type: 'guard.updated', settings });
      await hub
        .executePcCommandForAccount(accountId, { kind: 'set_guard_state', armed: false, captureOnActivity: settings.captureOnActivity }, 6_000)
        .catch(() => {});
      message = 'تم إيقاف وضع الحماية';
    }

    db.prepare('UPDATE pc_alerts SET read_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    return { ok: true, message };
  });

  app.delete('/api/alerts/:id', { preHandler: requireAccount }, async (req) => {
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM pc_alerts WHERE account_id = ? AND id = ?').run(req.device!.accountId!, id);
    return { ok: true };
  });
}
