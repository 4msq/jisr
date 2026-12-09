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
  kind?: 'text' | 'url' | 'code' | 'image';
  pinned?: number;
  created_at: string;
}

function classifyClipboardKind(text: string): 'text' | 'url' | 'code' {
  const t = text.trim();
  if (/^https?:\/\/\S+$/i.test(t)) return 'url';
  if (
    t.includes('\n') &&
    (/(?:const |let |function |import |class |def |SELECT |=>|\{\s*$)/m.test(t) || /[;{}]/.test(t))
  ) {
    return 'code';
  }
  return 'text';
}

function rowToClipboardDto(row: RawClipboardRow): ClipboardEntryDto {
  return {
    id: row.id,
    accountId: row.account_id,
    sourceDeviceId: row.source_device_id,
    sourceDeviceName: row.source_device_name,
    sourceKind: row.source_kind,
    text: row.text,
    kind: row.kind || classifyClipboardKind(row.text),
    pinned: Boolean(row.pinned),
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
  const kind = classifyClipboardKind(params.text);
  db.prepare(
    `INSERT INTO clipboard_entries (id, account_id, source_device_id, source_device_name, source_kind, text, kind, pinned, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(id, params.accountId, params.sourceDeviceId, params.sourceDeviceName, params.sourceKind, params.text, kind, nowIso);

  // Retain latest 50 unpinned entries per account + preserve all pinned favorites
  db.prepare(
    `DELETE FROM clipboard_entries
     WHERE account_id = ? AND pinned = 0 AND id NOT IN (
       SELECT id FROM clipboard_entries WHERE account_id = ? AND pinned = 0 ORDER BY created_at DESC LIMIT 50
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
      kind,
      pinned: false,
      createdAt: nowIso,
    },
  };
}

export function registerClipboardRoutes(app: FastifyInstance, db: Db, hub: WsHub) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/clipboard', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const query = (req.query || {}) as { q?: string; limit?: string };
    const q = String(query.q || '').trim();
    const limit = Math.max(10, Math.min(50, Number(query.limit) || 50));

    const rows = q
      ? (db
          .prepare(
            `SELECT * FROM clipboard_entries
             WHERE account_id = ? AND text LIKE ?
             ORDER BY pinned DESC, created_at DESC
             LIMIT ?`
          )
          .all(accountId, `%${q}%`, limit) as unknown as RawClipboardRow[])
      : (db
          .prepare(
            `SELECT * FROM clipboard_entries
             WHERE account_id = ?
             ORDER BY pinned DESC, created_at DESC
             LIMIT ?`
          )
          .all(accountId, limit) as unknown as RawClipboardRow[]);

    const history = rows.map(rowToClipboardDto);
    return {
      latest: history.find((h) => !h.pinned) ?? history[0] ?? null,
      history,
    };
  });

  app.post('/api/clipboard/:id/pin', { preHandler: requireAccount }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    const row = db
      .prepare('SELECT * FROM clipboard_entries WHERE id = ? AND account_id = ?')
      .get(id, accountId) as RawClipboardRow | undefined;
    if (!row) return reply.code(404).send({ error: 'العنصر غير موجود' });
    const body = (req.body || {}) as { pinned?: boolean };
    const nextPinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : row.pinned ? 0 : 1;
    db.prepare('UPDATE clipboard_entries SET pinned = ? WHERE id = ? AND account_id = ?').run(nextPinned, id, accountId);
    return { ok: true, id, pinned: Boolean(nextPinned) };
  });

  app.delete('/api/clipboard/:id', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM clipboard_entries WHERE id = ? AND account_id = ?').run(id, accountId);
    return { ok: true };
  });

  /**
   * 1-Click Continuity Handoff between PC and iPhone!
   */
  app.post('/api/continuity/handoff', { preHandler: requireAccount }, async (req, reply) => {
    const dev = req.device!;
    const accountId = dev.accountId!;
    const body = (req.body || {}) as { direction?: 'pc_to_phone' | 'phone_to_pc'; url?: string; text?: string };
    const direction = body.direction || 'pc_to_phone';

    if (direction === 'phone_to_pc') {
      const raw = String(body.url || body.text || '').trim();
      if (!raw) return reply.code(400).send({ error: 'أرسل رابطًا أو نصًا لإكماله على الكمبيوتر' });
      const isUrl = /^https?:\/\/\S+$/i.test(raw);
      saveClipboardEntry(db, {
        accountId,
        sourceDeviceId: dev.deviceId,
        sourceDeviceName: dev.name,
        sourceKind: 'phone',
        text: raw,
      });
      const pcRes = await hub.executePcCommandForAccount(
        accountId,
        isUrl ? { kind: 'open_url', url: raw } : { kind: 'clipboard_set', text: raw },
        10_000
      );
      return {
        ok: pcRes.ok,
        direction,
        openedUrl: isUrl && pcRes.ok,
        text: raw,
        error: pcRes.ok ? undefined : pcRes.error || 'الكمبيوتر غير متصل حاليًا',
      };
    }

    // pc_to_phone: grab active PC context (active window + clipboard/URL) and send straight to phone
    const pcRes = await hub.executePcCommandForAccount(
      accountId,
      { kind: 'get_pc_context', includeClipboard: true },
      6000
    );
    if (!pcRes.ok || !pcRes.data) {
      return reply.code(502).send({ error: pcRes.error || 'تعذّر جلب السياق الحالي من الكمبيوتر' });
    }
    const data = pcRes.data as { activeWindow?: { title?: string; process?: string }; clipboard?: string };
    const clip = String(data.clipboard || '').trim();
    const title = String(data.activeWindow?.title || 'الكمبيوتر').trim();
    const urlMatch = clip.match(/https?:\/\/\S+/i) || title.match(/https?:\/\/\S+/i);
    const extractedUrl = urlMatch ? urlMatch[0] : undefined;
    const payloadText = extractedUrl || clip || title;

    if (payloadText) {
      saveClipboardEntry(db, {
        accountId,
        sourceDeviceId: pcRes.desktopId || 'desktop',
        sourceDeviceName: pcRes.desktopName || 'الكمبيوتر',
        sourceKind: 'desktop',
        text: payloadText,
      });
    }

    const handoff = {
      type: 'continuity.handoff' as const,
      title,
      url: extractedUrl,
      text: payloadText,
      source: 'desktop' as const,
      createdAt: new Date().toISOString(),
    };
    hub.sendToAccountPhones(accountId, handoff);
    return { ok: true, direction, title, url: extractedUrl || null, text: payloadText };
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
