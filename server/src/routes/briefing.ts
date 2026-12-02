import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import {
  expandTasksInRange,
  formatTime12Ar,
  type DailyBriefingDto,
  type DeviceKind,
} from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import type { WsHub } from '../ws/hub.js';
import { rowToTaskRecord, type RawTaskRow } from './tasks.js';
import { getCurrentTimeInfo, getWeatherInfo } from '../assistant/webTools.js';

export async function buildDailyBriefing(
  db: Db,
  hub: WsHub,
  accountId: string,
  opts: { tz?: string; city?: string } = {}
): Promise<DailyBriefingDto> {
  const tz = opts.tz || 'Asia/Riyadh';
  const timeInfo = getCurrentTimeInfo(tz);
  const nowDt = DateTime.now().setZone(tz);
  const todayIso = nowDt.toISODate()!;
  const hour = nowDt.hour;
  const greetingAr =
    hour >= 5 && hour < 12
      ? 'صباح الخير'
      : hour >= 12 && hour < 17
        ? 'مساء الخير'
        : 'مساء النور';

  // 1. Weather (with graceful 3.5s fallback so briefing always loads fast)
  let weather: DailyBriefingDto['weather'] = null;
  try {
    const w = await Promise.race([
      getWeatherInfo(opts.city || undefined),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
    if (w) {
      weather = {
        city: w.city,
        temperatureC: w.temperatureC,
        feelsLikeC: w.feelsLikeC,
        conditionAr: w.conditionAr,
        minTempC: w.forecast?.[0]?.minC,
        maxTempC: w.forecast?.[0]?.maxC,
      };
    }
  } catch {
    weather = null;
  }

  // 2. Today's agenda
  const rawTasks = db
    .prepare('SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL')
    .all(accountId) as unknown as RawTaskRow[];
  const tasks = rawTasks.map(rowToTaskRecord);
  const occs = expandTasksInRange(tasks, todayIso, todayIso);
  const done = occs.filter((o) => o.task.status === 'done').length;
  const remaining = occs.length - done;

  // 3. Latest received/downloaded files
  const recentRows = db
    .prepare(
      `SELECT id, name, size, device_kind, completed_at
       FROM downloads_catalog
       WHERE account_id = ? AND deleted_at IS NULL
       ORDER BY completed_at DESC
       LIMIT 4`
    )
    .all(accountId) as Array<{
    id: string;
    name: string;
    size: number;
    device_kind: DeviceKind;
    completed_at: string;
  }>;

  // 4. PC online status & unread alerts
  const pairedDesktops = db
    .prepare(
      `SELECT d.id, d.name FROM pairings p
       JOIN devices d ON d.id = p.desktop_id
       WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL
       ORDER BY p.created_at DESC`
    )
    .all(accountId) as Array<{ id: string; name: string }>;
  const onlineDesk = pairedDesktops.find((d) => hub.isDeviceOnline(d.id));
  const primaryDesk = onlineDesk ?? pairedDesktops[0] ?? null;

  let unreadAlerts = 0;
  try {
    const alertRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM pc_alerts WHERE account_id = ? AND read_at IS NULL')
      .get(accountId) as { cnt: number } | undefined;
    unreadAlerts = Number(alertRow?.cnt ?? 0);
  } catch {
    unreadAlerts = 0;
  }

  // 5. Synthesize natural Arabic spoken summary
  const summaryParts: string[] = [
    `${greetingAr}، اليوم ${timeInfo.dayNameAr} ${timeInfo.dateGregorianAr}، والساعة الآن ${timeInfo.time12Ar}.`,
  ];
  if (weather) {
    summaryParts.push(
      `الطقس في ${weather.city} ${weather.conditionAr} ودرجة الحرارة ${weather.temperatureC} مئوية.`
    );
  }
  if (occs.length === 0) {
    summaryParts.push('جدولك اليوم خالٍ من المواعيد المسجلة.');
  } else {
    const nextTodo = occs.find((o) => o.task.status === 'todo');
    const nextHint = nextTodo
      ? ` وأقربها «${nextTodo.task.title}»${nextTodo.startTime ? ` الساعة ${formatTime12Ar(nextTodo.startTime)}` : ''}`
      : '';
    summaryParts.push(
      `عندك اليوم ${occs.length} ${occs.length === 1 ? 'مهمة' : 'مهام'}، المتبقي منها ${remaining}${nextHint}.`
    );
  }
  if (recentRows.length > 0) {
    summaryParts.push(`آخر ملف وصل هو «${recentRows[0].name}».`);
  }
  if (primaryDesk) {
    summaryParts.push(
      onlineDesk
        ? `كمبيوترك ${primaryDesk.name} متصل وجاهز.`
        : `كمبيوترك ${primaryDesk.name} غير متصل حاليًا.`
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    timezone: tz,
    dateAr: `${timeInfo.dayNameAr}، ${timeInfo.dateGregorianAr}`,
    hijriDateAr: timeInfo.dateHijriAr,
    time12Ar: timeInfo.time12Ar,
    greetingAr,
    weather,
    agenda: {
      total: occs.length,
      done,
      remaining,
      items: occs.slice(0, 6).map((o) => ({
        id: o.task.id,
        title: o.task.title,
        startTime: o.startTime,
        startTimeAr: o.startTime ? formatTime12Ar(o.startTime) : null,
        status: o.task.status,
      })),
    },
    recentFiles: recentRows.map((r) => ({
      id: r.id,
      name: r.name,
      size: r.size,
      deviceKind: r.device_kind,
      completedAt: r.completed_at,
    })),
    pcStatus: {
      online: Boolean(onlineDesk),
      desktopName: primaryDesk?.name ?? null,
      unreadAlerts,
    },
    spokenSummaryAr: summaryParts.join(' '),
  };
}

export function registerBriefingRoutes(app: FastifyInstance, db: Db, hub: WsHub) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/briefing', { preHandler: requireAccount }, async (req) => {
    const q = (req.query || {}) as { tz?: string; city?: string };
    const accountId = req.device!.accountId!;
    const accRow = db.prepare('SELECT timezone FROM accounts WHERE id = ?').get(accountId) as
      | { timezone?: string }
      | undefined;
    const tz = q.tz?.trim() || accRow?.timezone || 'Asia/Riyadh';
    return buildDailyBriefing(db, hub, accountId, { tz, city: q.city?.trim() });
  });
}
