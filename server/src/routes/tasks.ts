import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import type { WsHub } from '../ws/hub.js';
import type { TaskRecord, TaskReminder } from '@jisr/shared';

const reminderSchema = z.object({
  type: z.enum(['none', 'notification', 'call']),
  offsetMin: z.number().int().min(0).max(1440),
});

const taskSchema = z.object({
  id: z.string().min(1),
  accountId: z.string().optional(),
  title: z.string().min(1).max(300),
  notes: z.string().max(4000).default(''),
  kind: z.enum(['appointment', 'flexible']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  tz: z.string().min(1).max(80),
  durationMin: z.number().int().min(1).max(1440),
  priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  status: z.enum(['todo', 'done']),
  rrule: z.string().nullable(),
  seriesId: z.string().nullable(),
  originalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  exdates: z.array(z.string()).default([]),
  reminder: reminderSchema.default({ type: 'none', offsetMin: 15 }),
  version: z.number().int().min(1).default(1),
  seq: z.number().int().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

const syncSchema = z.object({
  since: z.number().int().min(0).default(0),
  mutations: z
    .array(
      z.object({
        mutationId: z.string().min(1),
        op: z.enum(['upsert', 'delete']),
        task: taskSchema,
      })
    )
    .default([]),
});

export interface RawTaskRow {
  id: string;
  account_id: string;
  title: string;
  notes: string;
  kind: 'appointment' | 'flexible';
  date: string;
  start_time: string | null;
  tz: string;
  duration_min: number;
  priority: 0 | 1 | 2 | 3;
  status: 'todo' | 'done';
  rrule: string | null;
  series_id: string | null;
  original_date: string | null;
  exdates_json: string;
  reminder_json: string;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export function rowToTaskRecord(r: RawTaskRow): TaskRecord {
  let exdates: string[] = [];
  let reminder: TaskReminder = { type: 'none', offsetMin: 15 };
  try {
    exdates = JSON.parse(r.exdates_json || '[]');
  } catch {}
  try {
    reminder = JSON.parse(r.reminder_json || '{"type":"none","offsetMin":15}');
  } catch {}
  return {
    id: r.id,
    accountId: r.account_id,
    title: r.title,
    notes: r.notes,
    kind: r.kind,
    date: r.date,
    startTime: r.start_time,
    tz: r.tz,
    durationMin: r.duration_min,
    priority: r.priority,
    status: r.status,
    rrule: r.rrule,
    seriesId: r.series_id,
    originalDate: r.original_date,
    exdates,
    reminder,
    version: r.version,
    seq: r.seq,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

export function nextTaskSeq(db: Db): number {
  db.prepare(`UPDATE counters SET value = value + 1 WHERE name = 'task_seq'`).run();
  const row = db.prepare(`SELECT value FROM counters WHERE name = 'task_seq'`).get() as { value: number };
  return row.value;
}

export function getCurrentTaskSeq(db: Db): number {
  const row = db.prepare(`SELECT value FROM counters WHERE name = 'task_seq'`).get() as { value: number } | undefined;
  return row?.value ?? 0;
}

export function saveTaskDirect(db: Db, task: TaskRecord): TaskRecord {
  const seq = nextTaskSeq(db);
  const updated: TaskRecord = { ...task, seq };
  db.prepare(
    `INSERT INTO tasks (
      id, account_id, title, notes, kind, date, start_time, tz, duration_min,
      priority, status, rrule, series_id, original_date, exdates_json, reminder_json,
      version, seq, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      notes = excluded.notes,
      kind = excluded.kind,
      date = excluded.date,
      start_time = excluded.start_time,
      tz = excluded.tz,
      duration_min = excluded.duration_min,
      priority = excluded.priority,
      status = excluded.status,
      rrule = excluded.rrule,
      series_id = excluded.series_id,
      original_date = excluded.original_date,
      exdates_json = excluded.exdates_json,
      reminder_json = excluded.reminder_json,
      version = excluded.version,
      seq = excluded.seq,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at`
  ).run(
    updated.id,
    updated.accountId,
    updated.title,
    updated.notes,
    updated.kind,
    updated.date,
    updated.startTime,
    updated.tz,
    updated.durationMin,
    updated.priority,
    updated.status,
    updated.rrule,
    updated.seriesId,
    updated.originalDate,
    JSON.stringify(updated.exdates || []),
    JSON.stringify(updated.reminder || { type: 'none', offsetMin: 15 }),
    updated.version,
    updated.seq,
    updated.createdAt,
    updated.updatedAt,
    updated.deletedAt
  );
  return updated;
}

export function registerTaskRoutes(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  now: () => Date,
  onTasksChanged?: (accountId: string, taskIds: string[]) => void
) {
  const requireAuth = makeAuthPreHandler(db, true);

  app.get('/api/tasks', { preHandler: requireAuth }, async (req) => {
    const accountId = req.device!.accountId!;
    const rows = db
      .prepare('SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL ORDER BY date ASC, start_time ASC')
      .all(accountId) as unknown as RawTaskRow[];
    return {
      seq: getCurrentTaskSeq(db),
      tasks: rows.map(rowToTaskRecord),
    };
  });

  app.post('/api/sync', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = syncSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات المزامنة غير صالحة', details: parsed.error.flatten() });
    }
    const { since, mutations } = parsed.data;
    const nowIso = now().toISOString();

    const applied: Array<{ mutationId: string; status: string; taskId: string }> = [];
    const changedIds: string[] = [];

    db.exec('BEGIN;');
    try {
      for (const mut of mutations) {
        const existingMut = db
          .prepare('SELECT result_json FROM sync_mutations WHERE mutation_id = ? AND account_id = ?')
          .get(mut.mutationId, accountId) as { result_json: string } | undefined;

        if (existingMut) {
          applied.push(JSON.parse(existingMut.result_json));
          continue;
        }

        const existingTask = db
          .prepare('SELECT updated_at, version FROM tasks WHERE id = ? AND account_id = ?')
          .get(mut.task.id, accountId) as { updated_at: string; version: number } | undefined;

        let resObj: { mutationId: string; status: string; taskId: string };
        // Record-level Last-Write-Wins
        if (existingTask && existingTask.updated_at > mut.task.updatedAt) {
          resObj = { mutationId: mut.mutationId, status: 'skipped_stale', taskId: mut.task.id };
        } else {
          const incoming: TaskRecord = {
            ...mut.task,
            accountId,
            deletedAt: mut.op === 'delete' ? mut.task.deletedAt || nowIso : mut.task.deletedAt,
            version: existingTask ? Math.max(existingTask.version + 1, mut.task.version) : mut.task.version,
          };
          saveTaskDirect(db, incoming);
          changedIds.push(incoming.id);
          resObj = { mutationId: mut.mutationId, status: 'applied', taskId: incoming.id };
        }

        db.prepare('INSERT INTO sync_mutations (mutation_id, account_id, result_json, applied_at) VALUES (?, ?, ?, ?)').run(
          mut.mutationId,
          accountId,
          JSON.stringify(resObj),
          nowIso
        );
        applied.push(resObj);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    const latestSeq = getCurrentTaskSeq(db);
    const changesRows = db
      .prepare('SELECT * FROM tasks WHERE account_id = ? AND seq > ? ORDER BY seq ASC')
      .all(accountId, since) as unknown as RawTaskRow[];

    if (changedIds.length > 0) {
      onTasksChanged?.(accountId, changedIds);
      hub.sendToAccountPhones(accountId, { type: 'tasks.changed', seq: latestSeq });
    }

    return {
      seq: latestSeq,
      applied,
      changes: changesRows.map(rowToTaskRecord),
    };
  });
}
