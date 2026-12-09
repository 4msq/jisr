import { DateTime } from 'luxon';
import {
  addDaysIso,
  expandTasksInRange,
  formatDurationSpeechAr,
  type CallSettingsDto,
} from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { newId } from '../crypto.js';
import type { PushService } from '../push.js';
import type { WsHub } from '../ws/hub.js';
import type { CallProvider } from './providers/types.js';
import type { MockCallProvider } from './providers/mock.js';
import {
  dispatchFreeInteractiveCall,
  getFreeCallSettings,
  hasExternalFreeCallConfigured,
} from './freeCallProvider.js';
import { rowToTaskRecord, type RawTaskRow } from '../routes/tasks.js';

export interface CallJobRow {
  id: string;
  account_id: string;
  task_id: string | null;
  occurrence_date: string | null;
  kind: 'reminder' | 'test' | 'direct' | 'snooze' | 'retry';
  scheduled_at: string;
  status: string;
  attempt: number;
  parent_job_id: string | null;
  idempotency_key: string;
  provider: string;
  provider_call_id: string | null;
  message_text: string;
  last_error: string | null;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
}

export function isWithinQuietHours(
  nowDt: DateTime,
  quietStart: string,
  quietEnd: string
): { inQuiet: boolean; quietEndUtcIso: string } {
  const [sh, sm] = quietStart.split(':').map(Number);
  const [eh, em] = quietEnd.split(':').map(Number);
  const curMin = nowDt.hour * 60 + nowDt.minute;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;

  let inQuiet = false;
  let endDt = nowDt.set({ hour: eh, minute: em, second: 0, millisecond: 0 });

  if (startMin < endMin) {
    inQuiet = curMin >= startMin && curMin < endMin;
  } else if (startMin > endMin) {
    // Overnight e.g. 23:00 -> 07:00
    inQuiet = curMin >= startMin || curMin < endMin;
    if (curMin >= startMin) {
      endDt = endDt.plus({ days: 1 });
    }
  }

  return {
    inQuiet,
    quietEndUtcIso: endDt.toUTC().toISO()!,
  };
}

export function buildReminderMessageText(opts: {
  title: string;
  startTime: string | null;
  privacyMode: boolean;
}): string {
  if (opts.privacyMode) {
    return 'لديك موعد قريب. اضغط 1 لتأكيد استلام التذكير، أو 2 لتأجيله عشر دقائق.';
  }
  const timeWords = opts.startTime ? `اليوم الساعة ${formatDurationSpeechAr(opts.startTime)}` : 'اليوم';
  return `هذا تذكير بـ${opts.title} ${timeWords}. اضغط 1 لتأكيد استلام التذكير، أو 2 لتأجيله عشر دقائق.`;
}

export class CallScheduler {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private db: Db,
    private config: ServerConfig,
    private provider: CallProvider,
    private push: PushService,
    private now: () => Date = () => new Date(),
    private hub?: WsHub
  ) {}

  start(intervalMs = 5000) {
    this.recoverStuckDialingJobs();
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getAccountSettings(accountId: string): CallSettingsDto {
    const row = this.db
      .prepare('SELECT * FROM call_settings WHERE account_id = ?')
      .get(accountId) as
      | {
          calls_enabled: number;
          allow_anytime: number;
          quiet_start: string;
          quiet_end: string;
          quiet_policy: 'defer' | 'notify' | 'skip';
          max_retries: number;
          retry_interval_min: number;
          privacy_mode: number;
          fallback_push: number;
          fallback_sms: number;
        }
      | undefined;

    if (!row) {
      return {
        callsEnabled: true,
        allowAnytime: false,
        quietStart: '23:00',
        quietEnd: '07:00',
        quietPolicy: 'defer',
        maxRetries: 2,
        retryIntervalMin: 3,
        privacyMode: false,
        fallbackPush: true,
        fallbackSms: false,
      };
    }

    return {
      callsEnabled: Boolean(row.calls_enabled),
      allowAnytime: Boolean(row.allow_anytime),
      quietStart: row.quiet_start,
      quietEnd: row.quiet_end,
      quietPolicy: row.quiet_policy,
      maxRetries: row.max_retries,
      retryIntervalMin: row.retry_interval_min,
      privacyMode: Boolean(row.privacy_mode),
      fallbackPush: Boolean(row.fallback_push),
      fallbackSms: Boolean(row.fallback_sms),
    };
  }

  /**
   * Reconciles scheduled call jobs for modified tasks (cancels stale pending reminder jobs
   * and creates updated ones, including 48h materialization for recurring tasks).
   */
  reconcileAccountTasks(accountId: string, taskIds?: string[]) {
    const settings = this.getAccountSettings(accountId);
    const nowDt = DateTime.fromJSDate(this.now()).toUTC();
    const nowIso = nowDt.toISO()!;

    this.db.exec('BEGIN;');
    try {
      if (taskIds && taskIds.length > 0) {
        const placeholders = taskIds.map(() => '?').join(',');
        this.db
          .prepare(
            `UPDATE call_jobs
             SET status = 'canceled', updated_at = ?
             WHERE account_id = ? AND status = 'scheduled' AND kind = 'reminder'
               AND task_id IN (${placeholders})`
          )
          .run(nowIso, accountId, ...taskIds);
      } else {
        this.db
          .prepare(
            `UPDATE call_jobs
             SET status = 'canceled', updated_at = ?
             WHERE account_id = ? AND status = 'scheduled' AND kind = 'reminder'`
          )
          .run(nowIso, accountId);
      }

      if (!settings.callsEnabled) {
        this.db.exec('COMMIT;');
        return;
      }

      const acctRow = this.db
        .prepare('SELECT timezone FROM accounts WHERE id = ?')
        .get(accountId) as { timezone: string } | undefined;
      const acctTz = acctRow?.timezone || this.config.defaultTimezone;

      const rawTasks = this.db
        .prepare('SELECT * FROM tasks WHERE account_id = ?')
        .all(accountId) as unknown as RawTaskRow[];
      const allTasks = rawTasks.map(rowToTaskRecord);

      const todayLocal = nowDt.setZone(acctTz).toISODate()!;
      const horizonEnd = addDaysIso(todayLocal, 2); // 48 hours ahead

      // Expand recurring tasks within 48h window, plus keep non-recurring tasks on future dates
      const expanded = expandTasksInRange(allTasks, todayLocal, horizonEnd);
      const nonRecurringFuture = allTasks
        .filter((t) => !t.deletedAt && !t.rrule && !t.seriesId && t.date > horizonEnd)
        .map((t) => ({
          task: t,
          occurrenceDate: t.date,
          startTime: t.startTime,
          isOverride: false,
          isRecurring: false,
        }));

      const candidates = [...expanded, ...nonRecurringFuture];
      for (const occ of candidates) {
        if (occ.task.deletedAt || occ.task.status !== 'todo') continue;
        if (occ.task.reminder?.type !== 'call') continue;
        if (taskIds && taskIds.length > 0) {
          const matchesId = taskIds.includes(occ.task.id) || (occ.task.seriesId ? taskIds.includes(occ.task.seriesId) : false);
          if (!matchesId) continue;
        }

        const timeStr = occ.startTime || '09:00';
        const offsetMin = occ.task.reminder.offsetMin ?? 0;
        const startLocalDt = DateTime.fromISO(`${occ.occurrenceDate}T${timeStr}`, { zone: occ.task.tz });
        if (!startLocalDt.isValid) continue;

        let callLocalDt = startLocalDt.minus({ minutes: offsetMin });
        if (callLocalDt.toUTC().toMillis() < nowDt.toMillis() - 120_000) {
          // If (startTime - offsetMin) is in the past (e.g. reminder set 2 min ahead with 15 min offset)
          // while the actual startTime is still upcoming, clamp the call to startTime instead of dropping it.
          if (startLocalDt.toUTC().toMillis() >= nowDt.toMillis() - 120_000) {
            callLocalDt = startLocalDt;
          } else {
            continue; // skip truly past occurrences
          }
        }

        const callUtc = callLocalDt.toUTC();

        const idempKey = `rem:${occ.task.id}:${occ.occurrenceDate}:1`;
        const msgText = buildReminderMessageText({
          title: occ.task.title,
          startTime: occ.startTime,
          privacyMode: settings.privacyMode,
        });

        this.db
          .prepare(
            `INSERT INTO call_jobs (
              id, account_id, task_id, occurrence_date, kind, scheduled_at,
              status, attempt, idempotency_key, provider, message_text, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'reminder', ?, 'scheduled', 1, ?, ?, ?, ?, ?)
            ON CONFLICT(idempotency_key) DO UPDATE SET
              scheduled_at = excluded.scheduled_at,
              message_text = excluded.message_text,
              status = CASE WHEN call_jobs.status = 'canceled' THEN 'scheduled' ELSE call_jobs.status END,
              updated_at = excluded.updated_at`
          )
          .run(
            newId(),
            accountId,
            occ.task.id,
            occ.occurrenceDate,
            callUtc.toISO()!,
            idempKey,
            this.provider.name,
            msgText,
            nowIso,
            nowIso
          );
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Called on server startup: a job stuck in 'dialing' with no provider_call_id
   * must NEVER be redialed under the same attempt; mark it failed and let retry policy decide.
   */
  recoverStuckDialingJobs() {
    const nowIso = this.now().toISOString();
    const stuck = this.db
      .prepare(`SELECT * FROM call_jobs WHERE status = 'dialing' AND provider_call_id IS NULL`)
      .all() as unknown as CallJobRow[];

    for (const job of stuck) {
      const upd = this.db
        .prepare(
          `UPDATE call_jobs
           SET status = 'failed', last_error = 'انقطع تشغيل الخادم أثناء بدء الاتصال', updated_at = ?
           WHERE id = ? AND status = 'dialing' AND provider_call_id IS NULL`
        )
        .run(nowIso, job.id);
      if (upd.changes > 0) {
        this.scheduleRetryOrFallback(job, 'انقطع تشغيل الخادم أثناء بدء الاتصال');
      }
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const nowDate = this.now();
      const nowIso = nowDate.toISOString();
      const dueJobs = this.db
        .prepare(
          `SELECT * FROM call_jobs
           WHERE status = 'scheduled' AND scheduled_at <= ?
           ORDER BY scheduled_at ASC`
        )
        .all(nowIso) as unknown as CallJobRow[];

      for (const job of dueJobs) {
        const settings = this.getAccountSettings(job.account_id);
        if (!settings.callsEnabled) {
          this.db
            .prepare(`UPDATE call_jobs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'scheduled'`)
            .run(nowIso, job.id);
          continue;
        }

        // Quiet hours check (exempt explicit user test/direct/snooze calls)
        if (!settings.allowAnytime && job.kind !== 'test' && job.kind !== 'direct' && job.kind !== 'snooze') {
          const acct = this.db
            .prepare('SELECT timezone FROM accounts WHERE id = ?')
            .get(job.account_id) as { timezone: string } | undefined;
          const tz = acct?.timezone || this.config.defaultTimezone;
          const localNow = DateTime.fromJSDate(nowDate, { zone: tz });
          const qh = isWithinQuietHours(localNow, settings.quietStart, settings.quietEnd);
          if (qh.inQuiet) {
            if (settings.quietPolicy === 'defer') {
              this.db
                .prepare(`UPDATE call_jobs SET scheduled_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'`)
                .run(qh.quietEndUtcIso, nowIso, job.id);
              continue;
            }
            if (settings.quietPolicy === 'notify') {
              this.db
                .prepare(`UPDATE call_jobs SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'scheduled'`)
                .run(nowIso, job.id);
              await this.push.sendToAccountPhones(job.account_id, {
                title: 'تذكير خلال ساعات الهدوء',
                body: job.message_text,
                url: '/tasks',
              });
              continue;
            }
            if (settings.quietPolicy === 'skip') {
              this.db
                .prepare(`UPDATE call_jobs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'scheduled'`)
                .run(nowIso, job.id);
              continue;
            }
          }
        }

        // Atomic claim
        const lockUntil = new Date(nowDate.getTime() + 60_000).toISOString();
        const claim = this.db
          .prepare(
            `UPDATE call_jobs
             SET status = 'dialing', locked_until = ?, updated_at = ?
             WHERE id = ? AND status = 'scheduled'`
          )
          .run(lockUntil, nowIso, job.id);

        if (claim.changes === 0) continue;

        // Free Interactive Call Channel (Telegram CallMeBot + Bark 30s Critical Ring + Live AI Call)
        const freeCfg = getFreeCallSettings(this.config);
        const cleanInteractiveTopic = job.message_text
          .replace(/\s*اضغط\s*1\s*لتأكيد[^.]*\.?/g, '')
          .trim() || job.message_text;
        if (hasExternalFreeCallConfigured(freeCfg) && freeCfg.enableForReminders) {
          try {
            const freeRes = await dispatchFreeInteractiveCall({
              accountId: job.account_id,
              topic: cleanInteractiveTopic,
              spokenMessage: cleanInteractiveTopic,
              reason: job.kind === 'test' ? 'test' : 'reminder',
              config: this.config,
              hub: this.hub,
              push: this.push,
            });
            this.db
              .prepare(
                `UPDATE call_jobs
                 SET status = 'completed', provider = 'free_interactive', provider_call_id = ?, updated_at = ?
                 WHERE id = ? AND status = 'dialing'`
              )
              .run(freeRes.callId, this.now().toISOString(), job.id);
            continue;
          } catch {
            // Fall through to standard provider if free channel unexpectedly throws
          }
        }

        const phone = this.db
          .prepare('SELECT e164, verified_at, consent_at FROM phone_numbers WHERE account_id = ?')
          .get(job.account_id) as
          | { e164: string; verified_at: string | null; consent_at: string | null }
          | undefined;

        if (!phone || !phone.verified_at || !phone.consent_at) {
          // If no verified Twilio phone is set, still deliver via Jisr's free interactive call
          // whenever the user has native Web Push enabled or an online phone connected.
          const hasNativePushSub = Boolean(
            this.db
              .prepare(
                `SELECT 1 FROM push_subscriptions ps
                 JOIN devices d ON d.id = ps.device_id
                 WHERE d.account_id = ?
                 LIMIT 1`
              )
              .get(job.account_id)
          );
          const phoneRows = this.db
            .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
            .all(job.account_id) as Array<{ id: string }>;
          const hasOnlinePhone = Boolean(this.hub && phoneRows.some((p) => this.hub!.isDeviceOnline(p.id)));
          if (freeCfg.enableForReminders && (hasNativePushSub || hasOnlinePhone)) {
            try {
              const freeRes = await dispatchFreeInteractiveCall({
                accountId: job.account_id,
                topic: cleanInteractiveTopic,
                spokenMessage: cleanInteractiveTopic,
                reason: job.kind === 'test' ? 'test' : 'reminder',
                config: this.config,
                hub: this.hub,
                push: this.push,
              });
              this.db
                .prepare(
                  `UPDATE call_jobs
                   SET status = 'completed', provider = 'free_interactive', provider_call_id = ?, updated_at = ?
                   WHERE id = ? AND status = 'dialing'`
                )
                .run(freeRes.callId, this.now().toISOString(), job.id);
              continue;
            } catch {
              // fall through to mark failed
            }
          }
          this.db
            .prepare(`UPDATE call_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`)
            .run('رقم الهاتف غير موثّق أو لم تُمنح الموافقة', nowIso, job.id);
          continue;
        }

        try {
          const { providerCallId } = await this.provider.placeCall({
            jobId: job.id,
            toE164: phone.e164,
            messageText: job.message_text,
            publicUrl: this.config.publicUrl,
          });
          this.db
            .prepare(
              `UPDATE call_jobs
               SET status = 'ringing', provider_call_id = ?, updated_at = ?
               WHERE id = ? AND status = 'dialing'`
            )
            .run(providerCallId, this.now().toISOString(), job.id);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'فشل بدء المكالمة';
          this.db
            .prepare(`UPDATE call_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`)
            .run(errMsg, this.now().toISOString(), job.id);
          await this.scheduleRetryOrFallback(job, errMsg);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  async handleNormalizedEvent(
    jobId: string,
    providerEventKey: string,
    event: { type: 'gather'; digit: string } | { type: 'status'; callStatus: string; error?: string }
  ): Promise<{ deduplicated: boolean; newStatus?: string; snoozeJobId?: string }> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    const job = this.db.prepare('SELECT * FROM call_jobs WHERE id = ?').get(jobId) as CallJobRow | undefined;
    if (!job) return { deduplicated: false };

    // Deduplicate webhook / mock events by provider_event_key
    try {
      this.db
        .prepare(
          `INSERT INTO call_events (id, job_id, provider_event_key, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(newId(), jobId, providerEventKey, event.type, JSON.stringify(event), nowIso);
    } catch {
      return { deduplicated: true };
    }

    if (this.provider.name === 'mock') {
      (this.provider as MockCallProvider).clearRingingCall(jobId);
    }

    if (event.type === 'gather') {
      if (event.digit === '1') {
        this.db
          .prepare(`UPDATE call_jobs SET status = 'confirmed', updated_at = ? WHERE id = ?`)
          .run(nowIso, jobId);
        return { deduplicated: false, newStatus: 'confirmed' };
      }
      if (event.digit === '2') {
        const snoozeId = newId();
        const snoozeAt = new Date(nowDate.getTime() + 10 * 60_000).toISOString();
        this.db.exec('BEGIN;');
        try {
          this.db
            .prepare(`UPDATE call_jobs SET status = 'snoozed', updated_at = ? WHERE id = ?`)
            .run(nowIso, jobId);
          this.db
            .prepare(
              `INSERT INTO call_jobs (
                id, account_id, task_id, occurrence_date, kind, scheduled_at,
                status, attempt, parent_job_id, idempotency_key, provider, message_text, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'snooze', ?, 'scheduled', 1, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(idempotency_key) DO NOTHING`
            )
            .run(
              snoozeId,
              job.account_id,
              job.task_id,
              job.occurrence_date,
              snoozeAt,
              jobId,
              `snooze:${jobId}`,
              this.provider.name,
              job.message_text,
              nowIso,
              nowIso
            );
          this.db.exec('COMMIT;');
        } catch (err) {
          this.db.exec('ROLLBACK;');
          throw err;
        }
        return { deduplicated: false, newStatus: 'snoozed', snoozeJobId: snoozeId };
      }
      return { deduplicated: false };
    }

    // Status callback
    if (event.callStatus === 'no-answer' || event.callStatus === 'busy') {
      if (job.status === 'confirmed' || job.status === 'snoozed') {
        return { deduplicated: false, newStatus: job.status };
      }
      this.db
        .prepare(`UPDATE call_jobs SET status = 'no_answer', updated_at = ? WHERE id = ?`)
        .run(nowIso, jobId);
      await this.scheduleRetryOrFallback(job, 'لم يُرد على المكالمة');
      return { deduplicated: false, newStatus: 'no_answer' };
    }

    if (event.callStatus === 'failed' || event.callStatus === 'canceled') {
      if (job.status === 'confirmed' || job.status === 'snoozed') {
        return { deduplicated: false, newStatus: job.status };
      }
      const errMsg = event.error || 'فشل الاتصال';
      this.db
        .prepare(`UPDATE call_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`)
        .run(errMsg, nowIso, jobId);
      await this.scheduleRetryOrFallback(job, errMsg);
      return { deduplicated: false, newStatus: 'failed' };
    }

    if (event.callStatus === 'completed' && job.status === 'ringing') {
      this.db
        .prepare(`UPDATE call_jobs SET status = 'completed', updated_at = ? WHERE id = ?`)
        .run(nowIso, jobId);
      return { deduplicated: false, newStatus: 'completed' };
    }

    return { deduplicated: false };
  }

  private async scheduleRetryOrFallback(job: CallJobRow, reason: string) {
    const settings = this.getAccountSettings(job.account_id);
    if (!settings.callsEnabled) return;

    // attempt 1 = initial; retries up to maxRetries => total attempts <= 1 + maxRetries
    if (job.attempt <= settings.maxRetries) {
      const nextAttempt = job.attempt + 1;
      const retryAt = new Date(this.now().getTime() + settings.retryIntervalMin * 60_000).toISOString();
      const nowIso = this.now().toISOString();
      this.db
        .prepare(
          `INSERT INTO call_jobs (
            id, account_id, task_id, occurrence_date, kind, scheduled_at,
            status, attempt, parent_job_id, idempotency_key, provider, message_text, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'retry', ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(idempotency_key) DO NOTHING`
        )
        .run(
          newId(),
          job.account_id,
          job.task_id,
          job.occurrence_date,
          retryAt,
          nextAttempt,
          job.id,
          `retry:${job.id}:${nextAttempt}`,
          this.provider.name,
          job.message_text,
          nowIso,
          nowIso
        );
      return;
    }

    // Retries exhausted -> fallback push / SMS
    if (settings.fallbackPush) {
      await this.push.sendToAccountPhones(job.account_id, {
        title: 'تعذرت المكالمة التذكيرية',
        body: `${reason}: ${job.message_text}`,
        url: '/calls',
      });
    }
    if (settings.fallbackSms && this.provider.sendSmsFallback) {
      const phone = this.db
        .prepare('SELECT e164 FROM phone_numbers WHERE account_id = ?')
        .get(job.account_id) as { e164: string } | undefined;
      if (phone) {
        await this.provider.sendSmsFallback(phone.e164, `تذكير جسر: ${job.message_text}`).catch(() => {});
      }
    }
  }
}
