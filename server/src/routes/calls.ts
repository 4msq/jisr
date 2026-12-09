import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import type { CallProvider } from '../calls/providers/types.js';
import type { MockCallProvider } from '../calls/providers/mock.js';
import type { TwilioCallProvider } from '../calls/providers/twilio.js';
import { CallScheduler, type CallJobRow } from '../calls/scheduler.js';
import { buildSimpleSayTwiml, buildVoiceGatherTwiml } from '../calls/twiml.js';
import {
  cancelPendingRingPulses,
  dispatchFreeInteractiveCall,
  getFreeCallSettings,
  hasExternalFreeCallConfigured,
  saveFreeCallSettings,
} from '../calls/freeCallProvider.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import type { CallJobDto } from '@jisr/shared';

const otpStartSchema = z.object({
  e164: z.string().regex(/^\+[1-9]\d{6,14}$/, 'صيغة الرقم الدولي E.164 غير صحيحة'),
  country: z.string().length(2),
});

const otpVerifySchema = z.object({
  e164: z.string().regex(/^\+[1-9]\d{6,14}$/),
  code: z.string().min(4).max(10),
});

const consentSchema = z.object({
  consent: z.literal(true),
  version: z.string().default('v1'),
});

const settingsPatchSchema = z.object({
  callsEnabled: z.boolean().optional(),
  allowAnytime: z.boolean().optional(),
  quietStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  quietEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  quietPolicy: z.enum(['defer', 'notify', 'skip']).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  retryIntervalMin: z.number().int().min(1).max(60).optional(),
  privacyMode: z.boolean().optional(),
  fallbackPush: z.boolean().optional(),
  fallbackSms: z.boolean().optional(),
});

const testCallSchema = z.object({
  delaySec: z.number().int().min(0).max(3600).default(0),
  messageText: z.string().max(300).optional(),
});

export function registerCallRoutes(
  app: FastifyInstance,
  db: Db,
  config: ServerConfig,
  provider: CallProvider,
  scheduler: CallScheduler,
  now: () => Date,
  hub?: WsHub,
  push?: PushService
) {
  const requireAuth = makeAuthPreHandler(db, true);
  const otpRateMap = new Map<string, number>();

  // Support Twilio application/x-www-form-urlencoded webhook payloads
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      try {
        const params = new URLSearchParams(body as string);
        const out: Record<string, string> = {};
        for (const [k, v] of params.entries()) out[k] = v;
        done(null, out);
      } catch (err) {
        done(err as Error);
      }
    }
  );

  app.get('/api/calls/config', { preHandler: requireAuth }, async (req) => {
    const accountId = req.device!.accountId!;
    const phone = db
      .prepare('SELECT e164, country, verified_at, consent_at, consent_version, test_call_at FROM phone_numbers WHERE account_id = ?')
      .get(accountId) as
      | {
          e164: string;
          country: string;
          verified_at: string | null;
          consent_at: string | null;
          consent_version: string | null;
          test_call_at: string | null;
        }
      | undefined;

    return {
      provider: provider.name,
      isMock: provider.name === 'mock',
      supportedCountries: config.supportedCountries,
      pricingNote: config.callPricingNote,
      phone: phone
        ? {
            e164: phone.e164,
            country: phone.country,
            verifiedAt: phone.verified_at,
            consentAt: phone.consent_at,
            testCallAt: phone.test_call_at,
          }
        : null,
      settings: scheduler.getAccountSettings(accountId),
      freeCall: getFreeCallSettings(config),
    };
  });

  app.get('/api/calls/free-config', { preHandler: requireAuth }, async () => {
    return { ok: true, settings: getFreeCallSettings(config) };
  });

  app.put('/api/calls/free-config', { preHandler: requireAuth }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as {
      telegramUsername?: string;
      barkKey?: string;
      enableForReminders?: boolean;
      enableForAlerts?: boolean;
      preferredAppUrl?: string;
      nativeRingPulses?: number;
    };
    const saved = saveFreeCallSettings(body, config);
    // Keep call_settings.calls_enabled unified with enableForReminders & reconcile pending reminders
    if (typeof body.enableForReminders === 'boolean') {
      const cur = scheduler.getAccountSettings(accountId);
      db.prepare(
        `INSERT INTO call_settings (
          account_id, calls_enabled, allow_anytime, quiet_start, quiet_end, quiet_policy,
          max_retries, retry_interval_min, privacy_mode, fallback_push, fallback_sms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET calls_enabled = excluded.calls_enabled`
      ).run(
        accountId,
        saved.enableForReminders ? 1 : 0,
        cur.allowAnytime ? 1 : 0,
        cur.quietStart,
        cur.quietEnd,
        cur.quietPolicy,
        cur.maxRetries,
        cur.retryIntervalMin,
        cur.privacyMode ? 1 : 0,
        cur.fallbackPush ? 1 : 0,
        cur.fallbackSms ? 1 : 0
      );
      if (saved.enableForReminders) {
        scheduler.reconcileAccountTasks(accountId);
      }
    }
    return { ok: true, settings: saved };
  });

  app.post('/api/calls/ring-ack', { preHandler: requireAuth }, async (req) => {
    const body = (req.body || {}) as { callId?: string };
    const cancelled = cancelPendingRingPulses(typeof body.callId === 'string' ? body.callId : undefined);
    return { ok: true, cancelled };
  });

  app.post('/api/calls/free-test', { preHandler: requireAuth }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { topic?: string };
    const topic =
      typeof body.topic === 'string' && body.topic.trim()
        ? body.topic.trim()
        : 'مكالمة تجريبية من جسر — اضغط للرد والتحدث معي بكامل ذكائي!';
    const result = await dispatchFreeInteractiveCall({
      accountId,
      topic,
      reason: 'test',
      config,
      hub,
      push,
    });
    return { ok: result.ok, result };
  });

  app.post('/api/calls/phone/otp/start', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = otpStartSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'صيغة رقم الهاتف أو رمز الدولة غير صالحة' });
    }
    const { e164, country } = parsed.data;
    if (!config.supportedCountries.includes(country.toUpperCase())) {
      return reply.code(400).send({ error: `الدولة ${country} غير مدرجة ضمن الدول المدعومة حاليًا` });
    }

    const lastReq = otpRateMap.get(accountId) ?? 0;
    const nowMs = now().getTime();
    if (nowMs - lastReq < 15_000) {
      return reply.code(429).send({ error: 'يرجى الانتظار قليلًا قبل طلب رمز تحقق جديد' });
    }
    otpRateMap.set(accountId, nowMs);

    const res = await provider.startOtp(e164);
    if (!res.ok) {
      return reply.code(502).send({ error: res.error || 'تعذر إرسال رمز التحقق' });
    }

    db.prepare(
      `INSERT INTO phone_numbers (account_id, e164, country, verified_at, consent_at)
       VALUES (?, ?, ?, NULL, NULL)
       ON CONFLICT(account_id) DO UPDATE SET e164 = excluded.e164, country = excluded.country, verified_at = NULL`
    ).run(accountId, e164, country.toUpperCase());

    return { ok: true, isMock: provider.name === 'mock' };
  });

  app.post('/api/calls/phone/otp/verify', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = otpVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'رمز التحقق غير صالح' });
    }
    const { e164, code } = parsed.data;
    const res = await provider.verifyOtp(e164, code);
    if (!res.ok) {
      return reply.code(400).send({ error: res.error || 'رمز التحقق غير صحيح' });
    }
    const nowIso = now().toISOString();
    db.prepare('UPDATE phone_numbers SET verified_at = ? WHERE account_id = ? AND e164 = ?').run(
      nowIso,
      accountId,
      e164
    );
    return { ok: true, verifiedAt: nowIso };
  });

  app.post('/api/calls/phone/consent', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = consentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'يجب الموافقة الصريحة على استقبال مكالمات التذكير' });
    }
    const nowIso = now().toISOString();
    const upd = db
      .prepare('UPDATE phone_numbers SET consent_at = ?, consent_version = ? WHERE account_id = ? AND verified_at IS NOT NULL')
      .run(nowIso, parsed.data.version, accountId);

    if (upd.changes === 0) {
      return reply.code(400).send({ error: 'يرجى توثيق رقم الهاتف أولًا قبل حفظ الموافقة' });
    }
    return { ok: true, consentAt: nowIso };
  });

  app.patch('/api/calls/settings', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = settingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'إعدادات المكالمات غير صالحة' });
    }
    const cur = scheduler.getAccountSettings(accountId);
    const next = { ...cur, ...parsed.data };

    db.prepare(
      `INSERT INTO call_settings (
        account_id, calls_enabled, allow_anytime, quiet_start, quiet_end,
        quiet_policy, max_retries, retry_interval_min, privacy_mode, fallback_push, fallback_sms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        calls_enabled = excluded.calls_enabled,
        allow_anytime = excluded.allow_anytime,
        quiet_start = excluded.quiet_start,
        quiet_end = excluded.quiet_end,
        quiet_policy = excluded.quiet_policy,
        max_retries = excluded.max_retries,
        retry_interval_min = excluded.retry_interval_min,
        privacy_mode = excluded.privacy_mode,
        fallback_push = excluded.fallback_push,
        fallback_sms = excluded.fallback_sms`
    ).run(
      accountId,
      next.callsEnabled ? 1 : 0,
      next.allowAnytime ? 1 : 0,
      next.quietStart,
      next.quietEnd,
      next.quietPolicy,
      next.maxRetries,
      next.retryIntervalMin,
      next.privacyMode ? 1 : 0,
      next.fallbackPush ? 1 : 0,
      next.fallbackSms ? 1 : 0
    );

    if (!next.callsEnabled) {
      // Master kill switch cancels all scheduled calls immediately
      db.prepare(
        `UPDATE call_jobs SET status = 'canceled', updated_at = ?
         WHERE account_id = ? AND status = 'scheduled'`
      ).run(now().toISOString(), accountId);
    } else {
      scheduler.reconcileAccountTasks(accountId);
    }

    return { settings: next };
  });

  app.post('/api/calls/test', { preHandler: requireAuth }, async (req, reply) => {
    const accountId = req.device!.accountId!;
    const parsed = testCallSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات مكالمة الاختبار غير صالحة' });
    }
    const phone = db
      .prepare('SELECT verified_at, consent_at FROM phone_numbers WHERE account_id = ?')
      .get(accountId) as { verified_at: string | null; consent_at: string | null } | undefined;

    const freeCfg = getFreeCallSettings(config);
    const hasNativePush = Boolean(
      db
        .prepare(
          `SELECT 1 FROM push_subscriptions ps
           JOIN devices d ON d.id = ps.device_id
           WHERE d.account_id = ? LIMIT 1`
        )
        .get(accountId)
    );
    const phoneRows = db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
      .all(accountId) as Array<{ id: string }>;
    const hasOnlinePhone = Boolean(hub && phoneRows.some((p) => hub.isDeviceOnline(p.id)));
    const hasInteractiveChannel =
      freeCfg.enableForReminders && (hasExternalFreeCallConfigured(freeCfg) || hasNativePush || hasOnlinePhone);

    if ((!phone || !phone.verified_at || !phone.consent_at) && !hasInteractiveChannel) {
      return reply.code(400).send({ error: 'يرجى تفعيل مكالمات جسر التفاعلية أو توثيق رقم الهاتف أولًا' });
    }
    const settings = scheduler.getAccountSettings(accountId);
    if (!settings.callsEnabled) {
      return reply.code(400).send({ error: 'المكالمات معطلة من الإعدادات — فعّلها أولًا' });
    }

    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const scheduledAt = new Date(nowDate.getTime() + parsed.data.delaySec * 1000).toISOString();
    const jobId = newId();
    const msgText =
      parsed.data.messageText ||
      'هذه مكالمة اختبار من تطبيق جسر. اضغط 1 لتأكيد استلام التذكير، أو 2 لتأجيله عشر دقائق.';

    db.prepare(
      `INSERT INTO call_jobs (
        id, account_id, task_id, occurrence_date, kind, scheduled_at,
        status, attempt, idempotency_key, provider, message_text, created_at, updated_at
      ) VALUES (?, ?, NULL, NULL, 'test', ?, 'scheduled', 1, ?, ?, ?, ?, ?)`
    ).run(jobId, accountId, scheduledAt, `test:${jobId}`, provider.name, msgText, nowIso, nowIso);

    db.prepare('UPDATE phone_numbers SET test_call_at = ? WHERE account_id = ?').run(nowIso, accountId);

    if (parsed.data.delaySec === 0) {
      await scheduler.tick();
    }

    return { ok: true, jobId, scheduledAt };
  });

  app.get('/api/calls/log', { preHandler: requireAuth }, async (req) => {
    const accountId = req.device!.accountId!;
    const rows = db
      .prepare(
        `SELECT cj.*, t.title as task_title
         FROM call_jobs cj
         LEFT JOIN tasks t ON t.id = cj.task_id
         WHERE cj.account_id = ?
         ORDER BY cj.created_at DESC
         LIMIT 100`
      )
      .all(accountId) as unknown as Array<CallJobRow & { task_title: string | null }>;

    const jobs: CallJobDto[] = rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      taskTitle: r.task_title,
      occurrenceDate: r.occurrence_date,
      kind: r.kind,
      scheduledAt: r.scheduled_at,
      status: r.status as CallJobDto['status'],
      attempt: r.attempt,
      provider: r.provider,
      messageText: r.message_text,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    return { jobs };
  });

  // Twilio signature validation helper
  function validateTwilioWebhook(req: FastifyRequest): boolean {
    if (provider.name !== 'twilio') return true;
    const sig = req.headers['x-twilio-signature'];
    if (typeof sig !== 'string') return false;
    const fullUrl = `${config.publicUrl.replace(/\/+$/, '')}${req.url}`;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, string>;
    return (provider as TwilioCallProvider).validateSignature(sig, fullUrl, body);
  }

  app.post('/webhooks/twilio/voice/:jobId', async (req, reply) => {
    if (!validateTwilioWebhook(req)) return reply.code(403).send('Forbidden');
    const { jobId } = req.params as { jobId: string };
    const job = db.prepare('SELECT message_text FROM call_jobs WHERE id = ?').get(jobId) as
      | { message_text: string }
      | undefined;
    const msg = job?.message_text || 'هذا تذكير بموعدك. اضغط 1 للتأكيد أو 2 للتأجيل عشر دقائق.';
    const xml = buildVoiceGatherTwiml({
      jobId,
      messageText: msg,
      ttsLanguage: config.ttsLanguage,
      ttsVoice: config.ttsVoice,
      publicUrl: config.publicUrl,
    });
    return reply.type('application/xml; charset=utf-8').send(xml);
  });

  app.post('/webhooks/twilio/gather/:jobId', async (req, reply) => {
    if (!validateTwilioWebhook(req)) return reply.code(403).send('Forbidden');
    const { jobId } = req.params as { jobId: string };
    const body = (req.body || {}) as { Digits?: string; CallSid?: string };
    const digit = body.Digits || '';
    const callSid = body.CallSid || jobId;

    await scheduler.handleNormalizedEvent(jobId, `twilio-gather:${callSid}:${digit}`, {
      type: 'gather',
      digit,
    });

    const ackText =
      digit === '1'
        ? 'تم تأكيد استلام التذكير. يومًا سعيدًا.'
        : digit === '2'
          ? 'تم تأجيل التذكير عشر دقائق. سنتصل بك مجددًا.'
          : 'شكرًا لك.';
    return reply
      .type('application/xml; charset=utf-8')
      .send(buildSimpleSayTwiml(ackText, config.ttsLanguage, config.ttsVoice));
  });

  app.post('/webhooks/twilio/status/:jobId', async (req, reply) => {
    if (!validateTwilioWebhook(req)) return reply.code(403).send('Forbidden');
    const { jobId } = req.params as { jobId: string };
    const body = (req.body || {}) as { CallStatus?: string; CallSid?: string };
    const status = body.CallStatus || 'unknown';
    const callSid = body.CallSid || jobId;

    await scheduler.handleNormalizedEvent(jobId, `twilio-status:${callSid}:${status}`, {
      type: 'status',
      callStatus: status,
    });
    return { ok: true };
  });

  // Mock developer console (/dev/calls)
  if (provider.name === 'mock') {
    const mock = provider as MockCallProvider;

    // The dev console has no auth: keep it to LAN/Tailscale, never the public Cloudflare tunnel.
    app.addHook('onRequest', async (req, reply) => {
      if (req.url.startsWith('/dev/calls') && req.headers['cf-connecting-ip']) {
        return reply.code(404).send({ error: 'المسار غير موجود' });
      }
    });

    app.get('/dev/calls/api', async () => {
      const recentJobs = db
        .prepare('SELECT id, kind, status, scheduled_at, message_text, attempt, created_at FROM call_jobs ORDER BY created_at DESC LIMIT 20')
        .all();
      return {
        ringing: mock.getRingingCalls(),
        otps: mock.getRecentOtps(),
        recentJobs,
      };
    });

    app.post('/dev/calls/api/action', async (req, reply) => {
      const body = req.body as { jobId: string; action: 'digit1' | 'digit2' | 'no-answer' | 'failed' };
      if (!body?.jobId || !body?.action) {
        return reply.code(400).send({ error: 'بيانات غير مكتملة' });
      }
      const eventKey = `mock:${body.jobId}:${body.action}:${now().getTime()}`;
      if (body.action === 'digit1') {
        return scheduler.handleNormalizedEvent(body.jobId, eventKey, { type: 'gather', digit: '1' });
      }
      if (body.action === 'digit2') {
        return scheduler.handleNormalizedEvent(body.jobId, eventKey, { type: 'gather', digit: '2' });
      }
      return scheduler.handleNormalizedEvent(body.jobId, eventKey, {
        type: 'status',
        callStatus: body.action,
      });
    });

    app.get('/dev/calls', async (_req, reply) => {
      const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <title>وضع اختبار المكالمات — جسر</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; max-width: 780px; margin: 20px auto; padding: 16px; }
    .warn { background: #fef3c7; border: 1px solid #f59e0b; padding: 12px; border-radius: 10px; margin-bottom: 16px; font-weight: 600; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
    button { padding: 8px 14px; border-radius: 8px; border: 1px solid #cbd5e1; background: #0f4c81; color: #fff; font-weight: 600; cursor: pointer; margin-inline-end: 6px; }
    button.sec { background: #e2e8f0; color: #0f172a; }
    button.danger { background: #b91c1c; color: #fff; }
    .ltr { direction: ltr; display: inline-block; }
  </style>
</head>
<body>
  <div class="warn">وضع اختبار — لا تُجرى مكالمات حقيقية (لتفعيل مكالمات حقيقية، أضف مفاتيح Twilio واضبط CALL_PROVIDER=twilio في ملف .env)</div>
  <div class="card">
    <h3>المتطلبات لتشغيل مكالمات حقيقية</h3>
    <ul>
      <li>حساب Twilio مفعّل + تفعيل الصلاحيات الجغرافية (Geographic Permissions) لدولة المستخدم</li>
      <li>رقم Twilio داعم للصوت، وخدمة Twilio Verify، وعنوان خادم HTTPS عام في <code>PUBLIC_URL</code></li>
    </ul>
  </div>
  <div class="card">
    <h3>رموز التحقق (OTP) التجريبية</h3>
    <div id="otps">لا توجد رموز بعد.</div>
  </div>
  <div class="card">
    <h3>مكالمات ترن حاليًا</h3>
    <div id="ringing">لا توجد مكالمات نشطة حاليًا.</div>
  </div>
  <div class="card">
    <h3>أحدث مهام المكالمات في الخادم</h3>
    <div id="jobs"></div>
  </div>
  <script>
    function escAttr(s) {
      return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function escHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    async function refresh() {
      const res = await fetch('/dev/calls/api');
      const data = await res.json();
      document.getElementById('otps').innerHTML = data.otps.length
        ? data.otps.map(o => '<div><span class="ltr">' + escHtml(o.e164) + '</span> → رمز: <strong class="ltr" data-testid="dev-otp">' + escHtml(o.code) + '</strong></div>').join('')
        : 'لا توجد رموز بعد.';
      document.getElementById('ringing').innerHTML = data.ringing.length
        ? data.ringing.map(c =>
            '<div style="padding:10px;border:1px solid #93c5fd;border-radius:10px;margin-bottom:8px" data-testid="ringing-call-' + escAttr(c.jobId) + '">' +
              '<div>إلى: <strong class="ltr">' + escHtml(c.toE164) + '</strong></div>' +
              '<p>' + escHtml(c.messageText) + '</p>' +
              '<button class="sec" data-msg="' + escAttr(c.messageText) + '" onclick="speak(this.dataset.msg)">نطق الرسالة</button>' +
              '<button onclick="act(\\'' + escAttr(c.jobId) + '\\', \\'digit1\\')">رد وضغط 1</button>' +
              '<button onclick="act(\\'' + escAttr(c.jobId) + '\\', \\'digit2\\')">رد وضغط 2</button>' +
              '<button class="sec" onclick="act(\\'' + escAttr(c.jobId) + '\\', \\'no-answer\\')">لا رد</button>' +
              '<button class="danger" onclick="act(\\'' + escAttr(c.jobId) + '\\', \\'failed\\')">فشل</button>' +
            '</div>'
          ).join('')
        : 'لا توجد مكالمات نشطة حاليًا.';
      document.getElementById('jobs').innerHTML = data.recentJobs.map(j =>
        '<div><span class="ltr">' + escHtml(j.id.slice(0,8)) + '</span> · ' + escHtml(j.kind) + ' · <strong>' + escHtml(j.status) + '</strong> · <span class="ltr">' + escHtml(j.scheduled_at) + '</span></div>'
      ).join('');
    }
    function speak(txt) {
      if ('speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(txt);
        u.lang = 'ar-SA';
        window.speechSynthesis.speak(u);
      }
    }
    async function act(jobId, action) {
      await fetch('/dev/calls/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, action })
      });
      await refresh();
    }
    refresh();
    setInterval(refresh, 1500);
  </script>
</body>
</html>`;
      return reply.type('text/html; charset=utf-8').send(html);
    });
  }
}
