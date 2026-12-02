import {
  addDaysIso,
  setRRuleUntil,
  type SyncMutation,
  type TaskOccurrence,
  type TaskRecord,
} from '@jisr/shared';
import { apiFetch, ensurePhoneIdentity, phoneWs } from './api';
import { mobileDb } from './db';

class TaskSyncEngine {
  private listeners = new Set<() => void>();
  private syncing = false;
  private initialized = false;

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  init() {
    if (this.initialized) return;
    this.initialized = true;
    window.addEventListener('online', () => {
      void this.syncNow();
    });
    phoneWs.onMessage((msg) => {
      if (msg.type === 'tasks.changed' || msg.type === 'auth.ok') {
        void this.syncNow();
      }
    });
  }

  async getAllActiveTasks(): Promise<TaskRecord[]> {
    const all = await mobileDb.tasks.toArray();
    return all.filter((t) => !t.deletedAt);
  }

  async getPendingOutboxCount(): Promise<number> {
    return mobileDb.outbox.count();
  }

  async enqueueUpsert(task: TaskRecord): Promise<TaskRecord> {
    const id = await ensurePhoneIdentity().catch(() => null);
    const nowIso = new Date().toISOString();
    const next: TaskRecord = {
      ...task,
      accountId: task.accountId || id?.accountId || '',
      updatedAt: nowIso,
    };
    await mobileDb.tasks.put(next);
    const mut: SyncMutation = {
      mutationId: crypto.randomUUID(),
      op: 'upsert',
      task: next,
    };
    await mobileDb.outbox.put({ ...mut, createdAt: nowIso });
    this.notify();
    void this.syncNow();
    return next;
  }

  async enqueueDelete(task: TaskRecord): Promise<void> {
    const nowIso = new Date().toISOString();
    const deleted: TaskRecord = {
      ...task,
      deletedAt: nowIso,
      updatedAt: nowIso,
    };
    await mobileDb.tasks.put(deleted);
    await mobileDb.outbox.put({
      mutationId: crypto.randomUUID(),
      op: 'delete',
      task: deleted,
      createdAt: nowIso,
    });
    this.notify();
    void this.syncNow();
  }

  async editOccurrenceWithScope(
    occ: TaskOccurrence,
    updates: Partial<TaskRecord>,
    scope: 'this' | 'following' | 'all'
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    const base = occ.task;

    if (!occ.isRecurring || scope === 'all') {
      await this.enqueueUpsert({ ...base, ...updates, updatedAt: nowIso });
      return;
    }

    if (scope === 'this') {
      if (occ.isOverride) {
        await this.enqueueUpsert({ ...base, ...updates, updatedAt: nowIso });
      } else {
        const overrideTask: TaskRecord = {
          ...base,
          ...updates,
          id: crypto.randomUUID(),
          rrule: null,
          seriesId: base.id,
          originalDate: occ.occurrenceDate,
          exdates: [],
          version: 1,
          seq: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await this.enqueueUpsert(overrideTask);
      }
      return;
    }

    // scope === 'following'
    const master = base.seriesId
      ? (await mobileDb.tasks.get(base.seriesId)) || base
      : base;

    const prevDay = addDaysIso(occ.occurrenceDate, -1);
    if (master.date < occ.occurrenceDate && master.rrule) {
      await this.enqueueUpsert({
        ...master,
        rrule: setRRuleUntil(master.rrule, prevDay),
        updatedAt: nowIso,
      });
      const newSeries: TaskRecord = {
        ...master,
        ...updates,
        id: crypto.randomUUID(),
        date: updates.date ?? occ.occurrenceDate,
        seriesId: null,
        originalDate: null,
        exdates: [],
        rrule: updates.rrule ?? master.rrule,
        version: 1,
        seq: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await this.enqueueUpsert(newSeries);
    } else {
      await this.enqueueUpsert({
        ...master,
        ...updates,
        updatedAt: nowIso,
      });
    }
  }

  async syncNow(): Promise<{ ok: boolean; error?: string }> {
    if (this.syncing) return { ok: true };
    this.syncing = true;
    try {
      const meta = await mobileDb.syncMeta.get('task_seq');
      const since = typeof meta?.value === 'number' ? meta.value : 0;
      const outbox = await mobileDb.outbox.orderBy('createdAt').toArray();

      const res = await apiFetch<{
        seq: number;
        applied: Array<{ mutationId: string }>;
        changes: TaskRecord[];
      }>('/api/sync', {
        method: 'POST',
        body: JSON.stringify({
          since,
          mutations: outbox.map((m) => ({ mutationId: m.mutationId, op: m.op, task: m.task })),
        }),
      });

      if (res.changes.length > 0) {
        await mobileDb.tasks.bulkPut(res.changes);
      }
      if (outbox.length > 0) {
        await mobileDb.outbox.bulkDelete(outbox.map((m) => m.mutationId));
      }
      await mobileDb.syncMeta.put({ id: 'task_seq', value: res.seq });
      this.notify();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذرت المزامنة' };
    } finally {
      this.syncing = false;
    }
  }
}

export const taskSyncEngine = new TaskSyncEngine();
