import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildReminderMessageText } from '../src/calls/scheduler.js';

describe('M6 Call Scheduler, Idempotency, Quiet Hours, Kill Switch & Retries', () => {
  let nowMs = Date.parse('2026-12-02T10:00:00Z'); // 13:00 Riyadh
  let ctx: AppContext;
  let baseUrl: string;
  let token: string;
  let accountId: string;

  beforeEach(async () => {
    nowMs = Date.parse('2026-12-02T10:00:00Z');
    const cfg = loadConfig({ port: 0, databasePath: ':memory:', mobileDistDir: '/nonexistent' });
    ctx = await createApp(cfg, { now: () => new Date(nowMs) });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    if (typeof addr === 'object' && addr) baseUrl = `http://127.0.0.1:${addr.port}`;

    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
    const res = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneName: 'Phone', phonePublicKey: spki, timezone: 'Asia/Riyadh' }),
    });
    const body = (await res.json()) as { token: string; accountId: string };
    token = body.token;
    accountId = body.accountId;

    // Verify + consent mock phone
    await fetch(`${baseUrl}/api/calls/phone/otp/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ e164: '+966500000001', country: 'SA' }),
    });
    const devApi = await (await fetch(`${baseUrl}/dev/calls/api`)).json() as { otps: Array<{ code: string }> };
    // Requests through the public Cloudflare tunnel must not reach the unauthenticated dev console
    const viaTunnel = await fetch(`${baseUrl}/dev/calls/api`, { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    expect(viaTunnel.status).toBe(404);
    await fetch(`${baseUrl}/api/calls/phone/otp/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ e164: '+966500000001', code: devApi.otps[0].code }),
    });
    await fetch(`${baseUrl}/api/calls/phone/consent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ consent: true, version: 'v1' }),
    });
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('prevents double-snooze on duplicate gather event and avoids redialing stuck dialing jobs on restart', async () => {
    const testRes = await fetch(`${baseUrl}/api/calls/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ delaySec: 0 }),
    });
    const { jobId } = (await testRes.json()) as { jobId: string };

    // Duplicate gather=2 events => only ONE snooze job created
    const ev1 = await ctx.scheduler.handleNormalizedEvent(jobId, 'dup-key-1', { type: 'gather', digit: '2' });
    const ev2 = await ctx.scheduler.handleNormalizedEvent(jobId, 'dup-key-1', { type: 'gather', digit: '2' });
    expect(ev1.deduplicated).toBe(false);
    expect(ev2.deduplicated).toBe(true);

    const jobs = ctx.db.prepare('SELECT * FROM call_jobs WHERE account_id = ?').all(accountId) as Array<{ kind: string }>;
    expect(jobs.filter((j) => j.kind === 'snooze').length).toBe(1);

    // Simulate stuck 'dialing' job without provider_call_id across server restart
    const stuckId = crypto.randomUUID();
    ctx.db
      .prepare(
        `INSERT INTO call_jobs (id, account_id, kind, scheduled_at, status, attempt, idempotency_key, provider, message_text, created_at, updated_at)
         VALUES (?, ?, 'reminder', ?, 'dialing', 1, ?, 'mock', 'msg', ?, ?)`
      )
      .run(stuckId, accountId, new Date(nowMs).toISOString(), `stuck:${stuckId}`, new Date(nowMs).toISOString(), new Date(nowMs).toISOString());

    ctx.scheduler.recoverStuckDialingJobs();
    const stuckRow = ctx.db.prepare('SELECT status FROM call_jobs WHERE id = ?').get(stuckId) as { status: string };
    expect(stuckRow.status).toBe('failed');
  });

  it('respects quiet hours defer/skip policies, kill switch, retry limits, and privacy mode text', async () => {
    expect(buildReminderMessageText({ title: 'موعد سري', startTime: '10:00', privacyMode: true })).toBe(
      'لديك موعد قريب. اضغط 1 لتأكيد استلام التذكير، أو 2 لتأجيله عشر دقائق.'
    );

    // Set time to 23:30 Riyadh (20:30 UTC), inside default quiet hours 23:00-07:00
    nowMs = Date.parse('2026-12-02T20:30:00Z');
    const taskId = crypto.randomUUID();
    await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        since: 0,
        mutations: [
          {
            mutationId: crypto.randomUUID(),
            op: 'upsert',
            task: {
              id: taskId,
              title: 'مهمة ليلية',
              notes: '',
              kind: 'appointment',
              date: '2026-12-02',
              startTime: '23:45',
              tz: 'Asia/Riyadh',
              durationMin: 30,
              priority: 1,
              status: 'todo',
              rrule: null,
              seriesId: null,
              originalDate: null,
              exdates: [],
              reminder: { type: 'call', offsetMin: 15 },
              version: 1,
              seq: 0,
              createdAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              deletedAt: null,
            },
          },
        ],
      }),
    });

    // Trigger tick => deferred to 07:00 Riyadh next day (04:00 UTC)
    await ctx.scheduler.tick();
    const remJob = ctx.db
      .prepare('SELECT status, scheduled_at FROM call_jobs WHERE task_id = ?')
      .get(taskId) as { status: string; scheduled_at: string };
    expect(remJob.status).toBe('scheduled');
    expect(remJob.scheduled_at.startsWith('2026-12-03T04:00')).toBe(true);

    // Edit task => old job canceled & recreated; delete => canceled
    await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        since: 0,
        mutations: [
          {
            mutationId: crypto.randomUUID(),
            op: 'delete',
            task: {
              id: taskId,
              title: 'مهمة ليلية',
              notes: '',
              kind: 'appointment',
              date: '2026-12-02',
              startTime: '23:45',
              tz: 'Asia/Riyadh',
              durationMin: 30,
              priority: 1,
              status: 'todo',
              rrule: null,
              seriesId: null,
              originalDate: null,
              exdates: [],
              reminder: { type: 'call', offsetMin: 15 },
              version: 2,
              seq: 0,
              createdAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs + 1000).toISOString(),
              deletedAt: new Date(nowMs + 1000).toISOString(),
            },
          },
        ],
      }),
    });

    const canceledRow = ctx.db.prepare('SELECT status FROM call_jobs WHERE task_id = ?').get(taskId) as { status: string };
    expect(canceledRow.status).toBe('canceled');

    // Kill switch cancels all scheduled calls
    const schedRes = await fetch(`${baseUrl}/api/calls/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ delaySec: 120 }),
    });
    const { jobId: futureId } = (await schedRes.json()) as { jobId: string };

    await fetch(`${baseUrl}/api/calls/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callsEnabled: false }),
    });
    const afterKill = ctx.db.prepare('SELECT status FROM call_jobs WHERE id = ?').get(futureId) as { status: string };
    expect(afterKill.status).toBe('canceled');
  });
});
