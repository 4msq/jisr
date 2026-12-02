import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ClipboardEntryDto } from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';

interface RawClipboardRow {
  id: string;
  account_id: string;
  source_device_id: string;
  source_device_name: string;
  source_kind: 'phone' | 'desktop';
  text: string;
  created_at: string;
}

function rowToClipboardDto(row: RawClipboardRow): ClipboardEntryDto {
  return {
    id: row.id,
    accountId: row.account_id,
    sourceDeviceId: row.source_device_id,
    sourceDeviceName: row.source_device_name,
    sourceKind: row.source_kind,
    text: row.text,
    createdAt: row.created_at,
  };
}

const syncClipboardSchema = z.object({
  text: z.string().min(1).max(200_000),
  pushToPc: z.boolean().optional(),
});

export function saveClipboardEntry(
  db: Db,
  params: {
    accountId: string;
    sourceDeviceId: string;
    sourceDeviceName: string;
    sourceKind: 'phone' | 'desktop';
    text: string;
  }
): { entry: ClipboardEntryDto; changed: boolean } {
  const latest = db
    .prepare(
      `SELECT * FROM clipboard_entries
       WHERE account_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(params.accountId) as RawClipboardRow | undefined;

  if (latest && latest.text === params.text) {
    return { entry: rowToClipboardDto(latest), changed: false };
  }

  const nowIso = new Date().toISOString();
  const id = newId();
  db.prepare(
    `INSERT INTO clipboard_entries (id, account_id, source_device_id, source_device_name, source_kind, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, params.accountId, params.sourceDeviceId, params.sourceDeviceName, params.sourceKind, params.text, nowIso);

  // Retain latest 30 entries per account
  db.prepare(
    `DELETE FROM clipboard_entries
     WHERE account_id = ? AND id NOT IN (
       SELECT id FROM clipboard_entries WHERE account_id = ? ORDER BY created_at DESC LIMIT 30
     )`
  ).run(params.accountId, params.accountId);

  return {
    changed: true,
    entry: {
      id,
      accountId: params.accountId,
      sourceDeviceId: params.sourceDeviceId,
      sourceDeviceName: params.sourceDeviceName,
      sourceKind: params.sourceKind,
      text: params.text,
      createdAt: nowIso,
    },
  };
}

export function registerClipboardRoutes(app: FastifyInstance, db: Db, hub: WsHub) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/clipboard', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const rows = db
      .prepare(
        `SELECT * FROM clipboard_entries
         WHERE account_id = ?
         ORDER BY created_at DESC
         LIMIT 20`
      )
      .all(accountId) as unknown as RawClipboardRow[];

    const history = rows.map(rowToClipboardDto);
    return {
      latest: history[0] ?? null,
      history,
    };
  });

  app.post('/api/clipboard/sync', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = syncClipboardSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'النص المطلوب مزامنته غير صالح أو فارغ' });
    }
    const dev = req.device!;
    const accountId = dev.accountId!;
    const text = parsed.data.text;

    const { entry, changed } = saveClipboardEntry(db, {
      accountId,
      sourceDeviceId: dev.deviceId,
      sourceDeviceName: dev.name,
      sourceKind: dev.kind,
      text,
    });

    if (changed) {
      hub.sendToAccountOtherDevices(accountId, dev.deviceId, {
        type: 'clipboard.updated',
        entry,
      });
    }

    let pushedToPc = false;
    if (dev.kind === 'phone' && parsed.data.pushToPc !== false) {
      const res = await hub.executePcCommandForAccount(
        accountId,
        { kind: 'clipboard_set', text },
        6_000
      );
      pushedToPc = res.ok;
    }

    return { ok: true, entry, changed, pushedToPc };
  });

  // Pull live clipboard directly from the online paired Windows PC
  app.post('/api/clipboard/pull-pc', { preHandler: requireAccount }, async (req, reply) => {
    const dev = req.device!;
    const accountId = dev.accountId!;

    const res = await hub.executePcCommandForAccount(accountId, { kind: 'clipboard_get' }, 8_000);
    if (!res.ok) {
      return reply.code(503).send({ error: res.error || 'تعذّر قراءة حافظة الكمبيوتر (تأكد أنه متصل)' });
    }

    const text = String(res.data?.text ?? '');
    if (!text) {
      return { ok: true, text: '', entry: null };
    }

    const deskId =
      (db
        .prepare(
          `SELECT d.id, d.name FROM pairings p JOIN devices d ON d.id = p.desktop_id
           WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL LIMIT 1`
        )
        .get(accountId) as { id: string; name: string } | undefined) ?? {
        id: dev.deviceId,
        name: res.desktopName || 'الكمبيوتر',
      };

    const { entry, changed } = saveClipboardEntry(db, {
      accountId,
      sourceDeviceId: deskId.id,
      sourceDeviceName: res.desktopName || deskId.name,
      sourceKind: 'desktop',
      text,
    });

    if (changed) {
      hub.sendToAccountPhones(accountId, { type: 'clipboard.updated', entry });
    }

    return { ok: true, text, entry };
  });
}
