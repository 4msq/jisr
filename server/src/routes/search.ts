import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';

export function registerSearchRoutes(app: FastifyInstance, db: Db) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/search', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const rawQ = String(((req.query as { q?: string }) || {}).q || '').trim();
    if (rawQ.length < 1) {
      return { ok: true, query: '', tasks: [], files: [], memories: [], messages: [] };
    }

    const like = `%${rawQ}%`;

    const tasks = db
      .prepare(
        `SELECT id, title, notes, date, start_time, status
         FROM tasks
         WHERE account_id = ? AND deleted_at IS NULL
           AND (title LIKE ? OR notes LIKE ?)
         ORDER BY updated_at DESC LIMIT 8`
      )
      .all(accountId, like, like) as Array<{
      id: string;
      title: string;
      notes: string;
      date: string;
      start_time: string | null;
      status: string;
    }>;

    const files = db
      .prepare(
        `SELECT id, name, device_kind, size, mime, local_ref, completed_at
         FROM downloads_catalog
         WHERE account_id = ? AND deleted_at IS NULL AND (name LIKE ? OR local_ref LIKE ?)
         ORDER BY completed_at DESC LIMIT 8`
      )
      .all(accountId, like, like) as Array<{
      id: string;
      name: string;
      device_kind: string;
      size: number;
      mime: string;
      local_ref: string | null;
      completed_at: string;
    }>;

    let memories: Array<{ id: string; key: string; value: string; category: string }> = [];
    try {
      memories = db
        .prepare(
          `SELECT id, key_name as key, value_text as value, category
           FROM account_memories
           WHERE account_id = ? AND (key_name LIKE ? OR value_text LIKE ?)
           ORDER BY updated_at DESC LIMIT 8`
        )
        .all(accountId, like, like) as Array<{ id: string; key: string; value: string; category: string }>;
    } catch {
      // table may not exist in minimal schemas
    }

    const messages = db
      .prepare(
        `SELECT id, role, text, created_at
         FROM assistant_messages
         WHERE account_id = ? AND text LIKE ?
         ORDER BY created_at DESC LIMIT 8`
      )
      .all(accountId, like) as Array<{ id: string; role: string; text: string; created_at: string }>;

    return {
      ok: true,
      query: rawQ,
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        notes: t.notes,
        date: t.date,
        startTime: t.start_time,
        status: t.status,
      })),
      files: files.map((f) => ({
        id: f.id,
        name: f.name,
        sourceKind: f.device_kind,
        sizeBytes: f.size,
        mime: f.mime,
        createdAt: f.completed_at,
      })),
      memories,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        snippet: m.text.slice(0, 160),
        createdAt: m.created_at,
      })),
    };
  });

  app.get('/api/activity/feed', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;

    const alerts = db
      .prepare(
        `SELECT id, desktop_name, kind, severity, title, body, read_at, created_at
         FROM pc_alerts
         WHERE account_id = ?
         ORDER BY created_at DESC LIMIT 12`
      )
      .all(accountId) as Array<{
      id: string;
      desktop_name: string;
      kind: string;
      severity: string;
      title: string;
      body: string;
      read_at: string | null;
      created_at: string;
    }>;

    const unreadAlerts = alerts.filter((a) => !a.read_at).length;

    const recentFiles = db
      .prepare(
        `SELECT id, name, device_kind, size, completed_at
         FROM downloads_catalog
         WHERE account_id = ? AND deleted_at IS NULL
         ORDER BY completed_at DESC LIMIT 6`
      )
      .all(accountId) as Array<{
      id: string;
      name: string;
      device_kind: string;
      size: number;
      completed_at: string;
    }>;

    const recentCalls = db
      .prepare(
        `SELECT id, kind, status, message_text, scheduled_at, updated_at
         FROM call_jobs
         WHERE account_id = ?
         ORDER BY updated_at DESC LIMIT 5`
      )
      .all(accountId) as Array<{
      id: string;
      kind: string;
      status: string;
      message_text: string;
      scheduled_at: string;
      updated_at: string;
    }>;

    return {
      ok: true,
      unreadAlerts,
      alerts: alerts.map((a) => ({
        id: a.id,
        desktopName: a.desktop_name,
        kind: a.kind,
        severity: a.severity,
        title: a.title,
        body: a.body,
        readAt: a.read_at,
        createdAt: a.created_at,
      })),
      recentFiles: recentFiles.map((f) => ({
        id: f.id,
        name: f.name,
        sourceKind: f.device_kind,
        sizeBytes: f.size,
        createdAt: f.completed_at,
      })),
      recentCalls: recentCalls.map((c) => ({
        id: c.id,
        kind: c.kind,
        status: c.status,
        messageText: c.message_text,
        scheduledAt: c.scheduled_at,
        updatedAt: c.updated_at,
      })),
    };
  });
}
