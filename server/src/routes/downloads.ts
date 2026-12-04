import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { DownloadCatalogItem } from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import type { WsHub } from '../ws/hub.js';

const upsertItemSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(500),
  mime: z.string().max(200).default('application/octet-stream'),
  size: z.number().int().nonnegative(),
  sha256: z.string().max(128).nullable().optional(),
  source: z.enum(['transfer', 'win_downloads', 'imported']),
  localRef: z.string().max(2000).nullable().optional(),
  completedAt: z.string().optional(),
});

const upsertBodySchema = z.object({
  items: z.array(upsertItemSchema).min(1).max(200),
});

const uploadToPcSchema = z.object({
  uploadId: z.string().min(4).max(80).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1).max(500),
  mime: z.string().max(200).optional(),
  offset: z.number().int().nonnegative(),
  b64: z.string().max(10 * 1024 * 1024),
  eof: z.boolean(),
  destFolder: z.string().max(500).optional(),
  openAfterSave: z.boolean().optional(),
  desktopId: z.string().max(120).optional(),
  preview: z.boolean().optional(),
});

const pullToPcSchema = z.object({ preview: z.boolean().optional() });

export interface RawDownloadRow {
  id: string;
  account_id: string;
  device_id: string;
  device_name: string;
  device_kind: 'phone' | 'desktop';
  name: string;
  mime: string;
  size: number;
  sha256: string | null;
  source: 'transfer' | 'win_downloads' | 'imported';
  local_ref: string | null;
  completed_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export function queryAccountDownloads(db: Db, accountId: string): DownloadCatalogItem[] {
  const rows = db
    .prepare(
      `SELECT * FROM downloads_catalog
       WHERE account_id = ? AND deleted_at IS NULL
       ORDER BY completed_at DESC, updated_at DESC
       LIMIT 300`
    )
    .all(accountId) as unknown as RawDownloadRow[];

  // Compute cross-device availability by sha256 (or exact name+size when sha256 absent)
  const kindsByKey = new Map<string, Set<string>>();
  const namesByKey = new Map<string, Set<string>>();
  const keyFor = (r: RawDownloadRow) =>
    r.sha256 ? `sha:${r.sha256.toLowerCase()}` : `ns:${r.name.toLowerCase()}:${r.size}`;

  for (const r of rows) {
    const k = keyFor(r);
    if (!kindsByKey.has(k)) kindsByKey.set(k, new Set());
    kindsByKey.get(k)!.add(r.device_kind);
    if (!namesByKey.has(k)) namesByKey.set(k, new Set());
    namesByKey.get(k)!.add(r.device_name);
  }

  return rows.map((r) => {
    const k = keyFor(r);
    const kinds = kindsByKey.get(k);
    const availableOnBoth = Boolean(kinds && kinds.has('phone') && kinds.has('desktop'));
    const peerDeviceNames = Array.from(namesByKey.get(k) ?? []).filter((n) => n !== r.device_name);
    return {
      id: r.id,
      accountId: r.account_id,
      deviceId: r.device_id,
      deviceName: r.device_name,
      deviceKind: r.device_kind,
      name: r.name,
      mime: r.mime,
      size: r.size,
      sha256: r.sha256,
      source: r.source,
      localRef: r.local_ref,
      completedAt: r.completed_at,
      updatedAt: r.updated_at,
      availableOnBoth,
      peerDeviceNames,
    };
  });
}

export function upsertDeviceDownload(
  db: Db,
  params: {
    accountId: string;
    deviceId: string;
    deviceName: string;
    deviceKind: 'phone' | 'desktop';
    name: string;
    mime: string;
    size: number;
    sha256: string | null;
    source: 'transfer' | 'win_downloads' | 'imported';
    localRef: string | null;
    completedAt: string;
    nowIso: string;
  }
): string {
  // Check existing row on same device by localRef OR by sha256+name OR exact name+size
  let existing: { id: string } | undefined;
  if (params.localRef) {
    existing = db
      .prepare(
        `SELECT id FROM downloads_catalog
         WHERE device_id = ? AND local_ref = ? AND deleted_at IS NULL
         LIMIT 1`
      )
      .get(params.deviceId, params.localRef) as { id: string } | undefined;
  }
  if (!existing && params.sha256) {
    existing = db
      .prepare(
        `SELECT id FROM downloads_catalog
         WHERE device_id = ? AND lower(sha256) = lower(?) AND name = ? AND deleted_at IS NULL
         LIMIT 1`
      )
      .get(params.deviceId, params.sha256, params.name) as { id: string } | undefined;
  }
  if (!existing) {
    existing = db
      .prepare(
        `SELECT id FROM downloads_catalog
         WHERE device_id = ? AND name = ? AND size = ? AND deleted_at IS NULL
         LIMIT 1`
      )
      .get(params.deviceId, params.name, params.size) as { id: string } | undefined;
  }

  if (existing) {
    db.prepare(
      `UPDATE downloads_catalog
       SET device_name = ?, mime = ?, size = ?, sha256 = COALESCE(?, sha256),
           local_ref = COALESCE(?, local_ref), completed_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      params.deviceName,
      params.mime,
      params.size,
      params.sha256,
      params.localRef,
      params.completedAt,
      params.nowIso,
      existing.id
    );
    return existing.id;
  }

  const id = newId();
  db.prepare(
    `INSERT INTO downloads_catalog
     (id, account_id, device_id, device_name, device_kind, name, mime, size, sha256, source, local_ref, completed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.accountId,
    params.deviceId,
    params.deviceName,
    params.deviceKind,
    params.name,
    params.mime,
    params.size,
    params.sha256,
    params.source,
    params.localRef,
    params.completedAt,
    params.nowIso
  );
  return id;
}

export function registerDownloadRoutes(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  now: () => Date
) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/downloads', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const syncedAt = now().toISOString();
    const items = queryAccountDownloads(db, accountId);
    return { items, syncedAt };
  });

  app.post('/api/downloads/upsert', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = upsertBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات التنزيلات غير صالحة' });
    }
    const dev = req.device!;
    const accountId = dev.accountId!;
    const nowIso = now().toISOString();
    const ids: string[] = [];

    db.exec('BEGIN;');
    try {
      for (const item of parsed.data.items) {
        const id = upsertDeviceDownload(db, {
          accountId,
          deviceId: dev.deviceId,
          deviceName: dev.name,
          deviceKind: dev.kind,
          name: item.name,
          mime: item.mime || 'application/octet-stream',
          size: item.size,
          sha256: item.sha256 ?? null,
          source: item.source,
          localRef: item.localRef ?? null,
          completedAt: item.completedAt || nowIso,
          nowIso,
        });
        ids.push(id);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    hub.sendToAccountOtherDevices(accountId, dev.deviceId, { type: 'downloads.changed', syncedAt: nowIso });
    return { ok: true, ids, syncedAt: nowIso };
  });

  // Stream a desktop download item to the paired phone for inline preview or download (without needing remote desktop)
  app.get('/api/downloads/:id/stream', { preHandler: requireAccount }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const dev = req.device!;
    const row = db
      .prepare('SELECT * FROM downloads_catalog WHERE id = ? AND account_id = ? AND deleted_at IS NULL')
      .get(id, dev.accountId!) as RawDownloadRow | undefined;

    if (!row) {
      return reply.code(404).send({ error: 'الملف غير موجود في سجل التنزيلات' });
    }
    if (row.device_kind !== 'desktop' || !row.local_ref) {
      return reply.code(400).send({ error: 'هذا الملف محفوظ محليًا على الجوال' });
    }
    if (!hub.isDeviceOnline(row.device_id)) {
      return reply.code(503).send({ error: 'يتطلب اتصال الكمبيوتر لمعاينة أو تنزيل هذا الملف' });
    }

    // Verify files permission
    if (dev.kind === 'phone') {
      const pairing = db
        .prepare(
          `SELECT perm_files FROM pairings
           WHERE phone_id = ? AND desktop_id = ? AND revoked_at IS NULL`
        )
        .get(dev.deviceId, row.device_id) as { perm_files: number } | undefined;
      if (!pairing || !pairing.perm_files) {
        return reply.code(403).send({ error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال' });
      }
    }

    const statRes = await hub.executePcCommandOnDesktop(
      row.device_id,
      dev.deviceId,
      { kind: 'stat_file', filePath: row.local_ref, withSha256: !row.sha256, unrestricted: true }
    );
    if (!statRes.ok || !statRes.data) {
      return reply.code(404).send({ error: statRes.error || 'تعذر الوصول للملف على الكمبيوتر' });
    }

    const totalSize = Number(statRes.data.size ?? row.size);
    const sha256 = String(statRes.data.sha256 || row.sha256 || '');
    const mime = String(statRes.data.mime || row.mime || 'application/octet-stream');

    if (sha256 && !row.sha256) {
      db.prepare('UPDATE downloads_catalog SET sha256 = ?, size = ? WHERE id = ?').run(sha256, totalSize, row.id);
    }

    const CHUNK = 512 * 1024;
    async function* generateChunks() {
      let offset = 0;
      while (offset < totalSize) {
        const len = Math.min(CHUNK, totalSize - offset);
        const sliceRes = await hub.executePcCommandOnDesktop(row!.device_id, dev.deviceId, {
          kind: 'read_file_slice',
          filePath: row!.local_ref!,
          offset,
          length: len,
          unrestricted: true,
        });
        if (!sliceRes.ok || typeof sliceRes.data?.b64 !== 'string') {
          throw new Error(sliceRes.error || 'انقطع نقل الملف من الكمبيوتر');
        }
        const buf = Buffer.from(sliceRes.data.b64, 'base64');
        if (buf.length === 0) break;
        yield buf;
        offset += buf.length;
      }
    }

    reply
      .header('Content-Type', mime)
      .header('Content-Length', String(totalSize))
      .header('Access-Control-Expose-Headers', 'X-File-Sha256, X-File-Name, X-File-Mime')
      .header('X-File-Name', encodeURIComponent(row.name))
      .header('X-File-Mime', mime);
    if (sha256) {
      reply.header('X-File-Sha256', sha256);
    }
    return reply.send(Readable.from(generateChunks()));
  });

  // Open a catalog file directly on the Windows PC
  app.post('/api/downloads/:id/open-on-pc', { preHandler: requireAccount }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const dev = req.device!;
    const row = db
      .prepare('SELECT * FROM downloads_catalog WHERE id = ? AND account_id = ? AND deleted_at IS NULL')
      .get(id, dev.accountId!) as RawDownloadRow | undefined;

    if (!row || row.device_kind !== 'desktop' || !row.local_ref) {
      return reply.code(404).send({ error: 'الملف غير متاح للفتح على الكمبيوتر' });
    }
    if (!hub.isDeviceOnline(row.device_id)) {
      return reply.code(503).send({ error: 'الكمبيوتر غير متصل حاليًا' });
    }
    if (dev.kind === 'phone') {
      const pairing = db
        .prepare(
          `SELECT perm_control FROM pairings
           WHERE phone_id = ? AND desktop_id = ? AND revoked_at IS NULL`
        )
        .get(dev.deviceId, row.device_id) as { perm_control: number } | undefined;
      if (!pairing || !pairing.perm_control) {
        return reply.code(403).send({ error: 'صلاحية التحكم غير مفعلة لفتح الملف على الكمبيوتر' });
      }
    }

    const res = await hub.executePcCommandOnDesktop(row.device_id, dev.deviceId, {
      kind: 'open_file',
      filePath: row.local_ref,
      unrestricted: true,
    });
    if (!res.ok) {
      return reply.code(400).send({ error: res.error || 'تعذر فتح الملف على الكمبيوتر' });
    }
    return { ok: true, openedPath: res.data?.openedPath };
  });

  // The PC asks the phone that holds a catalog file to send it over (download, or a preview copy).
  app.post('/api/downloads/:id/pull-to-pc', { preHandler: requireAccount }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const dev = req.device!;
    if (dev.kind !== 'desktop') {
      return reply.code(403).send({ error: 'هذا الطلب متاح من الكمبيوتر فقط' });
    }
    const parsed = pullToPcSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الطلب غير صالحة' });
    }
    const row = db
      .prepare('SELECT * FROM downloads_catalog WHERE id = ? AND account_id = ? AND deleted_at IS NULL')
      .get(id, dev.accountId!) as RawDownloadRow | undefined;
    if (!row || row.device_kind !== 'phone') {
      return reply.code(404).send({ error: 'الملف غير موجود على الجوال' });
    }
    const pairing = db
      .prepare(
        `SELECT perm_files FROM pairings
         WHERE phone_id = ? AND desktop_id = ? AND revoked_at IS NULL`
      )
      .get(row.device_id, dev.deviceId) as { perm_files: number } | undefined;
    if (!pairing) {
      return reply.code(403).send({ error: 'هذا الجوال غير مقترن بهذا الكمبيوتر' });
    }
    if (!pairing.perm_files) {
      return reply.code(403).send({ error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال' });
    }
    if (!hub.isDeviceOnline(row.device_id)) {
      return reply.code(503).send({ error: 'افتح تطبيق جسر على الجوال ثم حاول مرة أخرى' });
    }
    const reqId = newId();
    const preview = Boolean(parsed.data.preview);
    hub.sendToDevice(row.device_id, {
      type: 'file.upload_request',
      reqId,
      catalogItemId: row.id,
      desktopId: dev.deviceId,
      preview,
      prompt: preview ? `جارٍ إرسال معاينة «${row.name}» إلى الكمبيوتر…` : `جارٍ إرسال «${row.name}» إلى الكمبيوتر…`,
    });
    return { ok: true, reqId };
  });

  // Upload a file in chunks directly from the paired phone to the online Windows PC (no WebRTC required)
  app.post(
    '/api/downloads/upload-to-pc',
    { preHandler: requireAccount, bodyLimit: 12 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = uploadToPcSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'بيانات رفع الملف غير صالحة' });
      }
      const body = parsed.data;
      const dev = req.device!;
      const accountId = dev.accountId!;

      const pairedDesktops = db
        .prepare(
          `SELECT d.id, d.name, p.perm_files, p.perm_control
           FROM pairings p
           JOIN devices d ON d.id = p.desktop_id
           WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL
           ${dev.kind === 'phone' ? 'AND p.phone_id = ?' : ''}
           ORDER BY p.created_at DESC`
        )
        .all(...(dev.kind === 'phone' ? [accountId, dev.deviceId] : [accountId])) as Array<{
        id: string;
        name: string;
        perm_files: number;
        perm_control: number;
      }>;

      const candidates = body.desktopId
        ? pairedDesktops.filter((d) => d.id === body.desktopId)
        : pairedDesktops;
      const onlineDesk = candidates.find((d) => hub.isDeviceOnline(d.id));
      if (!onlineDesk) {
        return reply.code(503).send({ error: 'الكمبيوتر غير متصل حاليًا لاستقبال الملف' });
      }
      if (dev.kind === 'phone' && !onlineDesk.perm_files) {
        return reply.code(403).send({ error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال' });
      }
      // Opening the file or saving outside the receive folder is PC control, not just file transfer.
      const canControl = dev.kind !== 'phone' || Boolean(onlineDesk.perm_control);
      // Named folders (Desktop, التنزيلات...) stay allowed; a real path is control-only.
      const isFolderPath = (f: string) => /[\\/:%~]|\.\./.test(f);
      const destFolder =
        body.destFolder && (canControl || !isFolderPath(body.destFolder)) ? body.destFolder : undefined;

      const cmdRes = await hub.executePcCommandOnDesktop(
        onlineDesk.id,
        dev.deviceId,
        {
          kind: 'write_file_chunk',
          uploadId: body.uploadId,
          fileName: body.name,
          offset: body.offset,
          b64: body.b64,
          eof: body.eof,
          destFolder: body.preview ? undefined : destFolder,
          openAfterSave: body.preview ? false : canControl ? body.openAfterSave : false,
          preview: body.preview,
        },
        30_000
      );
      if (!cmdRes.ok || !cmdRes.data) {
        return reply.code(502).send({ error: cmdRes.error || 'تعذّر حفظ الملف على الكمبيوتر' });
      }

      if (!body.eof) {
        return {
          ok: true,
          completed: false,
          bytesWritten: Number(cmdRes.data.bytesWritten ?? body.offset),
        };
      }

      const savedPath = String(cmdRes.data.savedPath || '');
      const savedName = String(cmdRes.data.savedName || body.name);
      const size = Number(cmdRes.data.size ?? 0);
      const sha256 = typeof cmdRes.data.sha256 === 'string' ? cmdRes.data.sha256 : null;
      const mime = String(cmdRes.data.mime || body.mime || 'application/octet-stream');
      const nowIso = new Date().toISOString();

      if (body.preview) {
        // Preview copies live in a temp folder on the PC and are not part of the downloads catalog.
        return { ok: true, completed: true, savedName, size, sha256, mime, desktopName: onlineDesk.name };
      }

      let downloadId = newId();
      const existing = savedPath
        ? (db
            .prepare(
              `SELECT id FROM downloads_catalog
               WHERE account_id = ? AND device_id = ? AND local_ref = ? AND deleted_at IS NULL`
            )
            .get(accountId, onlineDesk.id, savedPath) as { id: string } | undefined)
        : undefined;
      if (existing) {
        downloadId = existing.id;
      }

      db.prepare(
        `INSERT INTO downloads_catalog (
          id, account_id, device_id, device_name, device_kind,
          name, mime, size, sha256, source, local_ref, completed_at, updated_at, deleted_at
        ) VALUES (
          @id, @accountId, @deviceId, @deviceName, 'desktop',
          @name, @mime, @size, @sha256, 'transfer', @localRef, @completedAt, @updatedAt, NULL
        )
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          mime = excluded.mime,
          size = excluded.size,
          sha256 = COALESCE(excluded.sha256, downloads_catalog.sha256),
          local_ref = excluded.local_ref,
          updated_at = excluded.updated_at,
          deleted_at = NULL`
      ).run({
        id: downloadId,
        accountId,
        deviceId: onlineDesk.id,
        deviceName: onlineDesk.name,
        name: savedName,
        mime,
        size,
        sha256,
        localRef: savedPath || null,
        completedAt: nowIso,
        updatedAt: nowIso,
      });

      hub.sendToAccountAllDevices(accountId, { type: 'downloads.changed', syncedAt: nowIso });
      return {
        ok: true,
        completed: true,
        downloadId,
        savedName,
        savedPath,
        size,
        sha256,
        mime,
        desktopName: onlineDesk.name,
      };
    }
  );
}
