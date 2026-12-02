import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('M5 Assistant Engine (Acceptance Examples & Undo)', () => {
  const nowIso = '2026-12-02T11:00:00Z'; // 14:00 Asia/Riyadh
  let ctx: AppContext;
  let baseUrl: string;
  let token: string;
  let accountId: string;

  beforeEach(async () => {
    const cfg = loadConfig({ port: 0, databasePath: ':memory:', mobileDistDir: '/nonexistent' });
    ctx = await createApp(cfg, { now: () => new Date(nowIso) });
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
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('creates appointment + call job when phone verified, and prompts setup when unverified', async () => {
    const msgText = 'عندي اجتماع بكرة الساعة 10 الصباح لمدة ساعة، واتصل عليّ قبله بربع ساعة';

    // 1. Without verified phone: saves appointment + offers "فعّل الاتصال"
    const res1 = await fetch(`${baseUrl}/api/assistant/message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: msgText, tz: 'Asia/Riyadh', now: '2026-12-02T14:00:00+03:00' }),
    });
    const b1 = (await res1.json()) as { reply: { cards: Array<{ lines: string[]; buttons: Array<{ label: string }> }> } };
    expect(b1.reply.cards[0].lines[0]).toContain('الخميس');
    expect(b1.reply.cards[0].lines[0]).toContain('3 ديسمبر 2026');
    expect(b1.reply.cards[0].lines[1]).toBe('10:00 – 11:00 ص');
    expect(b1.reply.cards[0].buttons.some((b) => b.label === 'فعّل الاتصال')).toBe(true);

    // Verify appointment is in DB
    const tasks = ctx.db.prepare('SELECT * FROM tasks WHERE account_id = ?').all(accountId) as Array<{ date: string; start_time: string }>;
    expect(tasks.length).toBe(1);
    expect(tasks[0].date).toBe('2026-12-03');
    expect(tasks[0].start_time).toBe('10:00');

    // 2. Now verify phone & send same message => schedules call job at 09:45 Riyadh (06:45 UTC)
    ctx.db
      .prepare('INSERT INTO phone_numbers (account_id, e164, country, verified_at, consent_at) VALUES (?, ?, ?, ?, ?)')
      .run(accountId, '+966500000001', 'SA', nowIso, nowIso);

    const res2 = await fetch(`${baseUrl}/api/assistant/message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: msgText, tz: 'Asia/Riyadh', now: '2026-12-02T14:00:00+03:00' }),
    });
    const b2 = (await res2.json()) as { reply: { cards: Array<{ lines: string[]; undoId: string }> } };
    expect(b2.reply.cards[0].lines.some((l) => l.includes('مكالمة تذكير 9:45 ص'))).toBe(true);

    const jobs = ctx.db.prepare('SELECT scheduled_at FROM call_jobs WHERE account_id = ?').all(accountId) as Array<{ scheduled_at: string }>;
    expect(jobs.some((j) => j.scheduled_at.startsWith('2026-12-03T06:45'))).toBe(true);

    // Undo deletes the created task & cancels call job
    const undoRes = await fetch(`${baseUrl}/api/assistant/undo/${b2.reply.cards[0].undoId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(undoRes.status).toBe(200);
  });

  it('plans overdue tasks excluding Thursday and applies on approval', async () => {
    // Seed an overdue flexible task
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
              id: crypto.randomUUID(),
              title: 'إنهاء التقرير',
              notes: '',
              kind: 'flexible',
              date: '2026-11-30',
              startTime: null,
              tz: 'Asia/Riyadh',
              durationMin: 45,
              priority: 2,
              status: 'todo',
              rrule: null,
              seriesId: null,
              originalDate: null,
              exdates: [],
              reminder: { type: 'none', offsetMin: 15 },
              version: 1,
              seq: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          },
        ],
      }),
    });

    const propRes = await fetch(`${baseUrl}/api/assistant/message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'وزّع مهامي المتأخرة على الأسبوع وخَلّ الخميس فاضي',
        tz: 'Asia/Riyadh',
        now: '2026-12-02T14:00:00+03:00',
      }),
    });
    const propBody = (await propRes.json()) as { reply: { cards: Array<{ kind: string; lines: string[] }> } };
    expect(propBody.reply.cards[0].kind).toBe('proposal');
    expect(propBody.reply.cards[0].lines.some((l) => l.includes('الخميس'))).toBe(false);

    // Approve proposal
    const applyRes = await fetch(`${baseUrl}/api/assistant/message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'تطبيق', tz: 'Asia/Riyadh', now: '2026-12-02T14:00:00+03:00' }),
    });
    const applyBody = (await applyRes.json()) as { reply: { text: string } };
    expect(applyBody.reply.text).toContain('تم تطبيق الخطة');
  });
});
