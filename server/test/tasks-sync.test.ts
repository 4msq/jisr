import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { TaskRecord } from '@jisr/shared';

function makeTask(id: string, title: string, updatedAt: string): TaskRecord {
  return {
    id,
    accountId: '',
    title,
    notes: '',
    kind: 'appointment',
    date: '2026-12-03',
    startTime: '10:00',
    tz: 'Asia/Riyadh',
    durationMin: 60,
    priority: 1,
    status: 'todo',
    rrule: null,
    seriesId: null,
    originalDate: null,
    exdates: [],
    reminder: { type: 'notification', offsetMin: 15 },
    version: 1,
    seq: 0,
    createdAt: '2026-12-02T10:00:00Z',
    updatedAt,
    deletedAt: null,
  };
}

describe('M4 Tasks Sync idempotency & LWW', () => {
  let ctx: AppContext;
  let baseUrl: string;
  let token: string;

  beforeEach(async () => {
    const cfg = loadConfig({ port: 0, databasePath: ':memory:', mobileDistDir: '/nonexistent' });
    ctx = await createApp(cfg);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    if (typeof addr === 'object' && addr) baseUrl = `http://127.0.0.1:${addr.port}`;

    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
    const res = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneName: 'Phone', phonePublicKey: spki }),
    });
    token = ((await res.json()) as { token: string }).token;
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('applies mutations idempotently without duplicates and honors last-write-wins', async () => {
    const taskId = crypto.randomUUID();
    const mutId = crypto.randomUUID();
    const task = makeTask(taskId, 'مراجعة المشروع', '2026-12-02T10:00:00Z');

    // First sync
    const res1 = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ since: 0, mutations: [{ mutationId: mutId, op: 'upsert', task }] }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { seq: number; changes: TaskRecord[] };
    expect(body1.changes.length).toBe(1);
    expect(body1.seq).toBe(1);

    // Duplicate mutation replay => same seq, still 1 row in DB
    const res2 = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ since: 0, mutations: [{ mutationId: mutId, op: 'upsert', task }] }),
    });
    const body2 = (await res2.json()) as { seq: number; changes: TaskRecord[] };
    expect(body2.seq).toBe(1);
    expect(body2.changes.length).toBe(1);

    // Stale offline write with older timestamp is rejected by LWW
    const staleTask = makeTask(taskId, 'عنوان قديم', '2026-12-02T09:00:00Z');
    const res3 = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        since: 0,
        mutations: [{ mutationId: crypto.randomUUID(), op: 'upsert', task: staleTask }],
      }),
    });
    const body3 = (await res3.json()) as { applied: Array<{ status: string }>; changes: TaskRecord[] };
    expect(body3.applied[0].status).toBe('skipped_stale');
    expect(body3.changes[0].title).toBe('مراجعة المشروع');
  });
});
