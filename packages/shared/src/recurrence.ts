import * as rruleNs from 'rrule';
import type { Weekday } from 'rrule';
const RRule =
  (rruleNs as unknown as { RRule?: typeof rruleNs.RRule; default?: { RRule: typeof rruleNs.RRule } }).RRule ??
  (rruleNs as unknown as { default: { RRule: typeof rruleNs.RRule } }).default.RRule;
import { DateTime } from 'luxon';
import type { TaskOccurrence, TaskRecord } from './protocol.js';

const JS_DAY_TO_RRULE: Weekday[] = [
  RRule.SU,
  RRule.MO,
  RRule.TU,
  RRule.WE,
  RRule.TH,
  RRule.FR,
  RRule.SA,
];

function isoDateToUtcMidnight(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
}

function utcDateToIso(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildRRuleString(opts: {
  freq: 'daily' | 'weekly' | 'monthly';
  interval?: number;
  weekdays?: number[]; // 0 = Sun .. 6 = Sat
  untilDate?: string | null; // YYYY-MM-DD
  count?: number | null;
}): string {
  const freqMap = {
    daily: RRule.DAILY,
    weekly: RRule.WEEKLY,
    monthly: RRule.MONTHLY,
  } as const;

  const rule = new RRule({
    freq: freqMap[opts.freq],
    interval: opts.interval ?? 1,
    byweekday: opts.weekdays && opts.weekdays.length > 0 ? opts.weekdays.map((d) => JS_DAY_TO_RRULE[d]) : undefined,
    until: opts.untilDate ? isoDateToUtcMidnight(opts.untilDate) : undefined,
    count: opts.count ?? undefined,
  });

  // Strip "RRULE:" prefix so we store clean rule options
  return rule.toString().replace(/^RRULE:/, '');
}

export function setRRuleUntil(rruleStr: string, untilInclusiveDate: string): string {
  const clean = rruleStr.replace(/^RRULE:/, '');
  const opts = RRule.parseString(clean);
  opts.until = new Date(isoDateToUtcMidnight(untilInclusiveDate).getTime() + 23 * 3600_000 + 59 * 60_000);
  delete opts.count;
  return new RRule(opts).toString().replace(/^RRULE:/, '');
}

export function expandTasksInRange(
  tasks: TaskRecord[],
  rangeStartDate: string,
  rangeEndDate: string
): TaskOccurrence[] {
  const active = tasks.filter((t) => !t.deletedAt);
  const overridesBySeries = new Map<string, Map<string, TaskRecord>>();
  const masters: TaskRecord[] = [];
  const singles: TaskRecord[] = [];
  const allOverrides: TaskRecord[] = [];

  for (const t of active) {
    if (t.seriesId && t.originalDate) {
      let map = overridesBySeries.get(t.seriesId);
      if (!map) {
        map = new Map();
        overridesBySeries.set(t.seriesId, map);
      }
      map.set(t.originalDate, t);
      allOverrides.push(t);
    } else if (t.rrule) {
      masters.push(t);
    } else {
      singles.push(t);
    }
  }

  // Also include deleted overrides in suppression map so deleted single occurrence doesn't reappear
  for (const t of tasks) {
    if (t.deletedAt && t.seriesId && t.originalDate) {
      let map = overridesBySeries.get(t.seriesId);
      if (!map) {
        map = new Map();
        overridesBySeries.set(t.seriesId, map);
      }
      if (!map.has(t.originalDate)) {
        map.set(t.originalDate, t);
      }
    }
  }

  const out: TaskOccurrence[] = [];
  const emittedOverrideIds = new Set<string>();

  for (const s of singles) {
    if (s.date >= rangeStartDate && s.date <= rangeEndDate) {
      out.push({
        task: s,
        occurrenceDate: s.date,
        startTime: s.startTime,
        isOverride: false,
        isRecurring: false,
      });
    }
  }

  const winStart = isoDateToUtcMidnight(rangeStartDate);
  const winEnd = new Date(isoDateToUtcMidnight(rangeEndDate).getTime() + 23 * 3600_000 + 59 * 60_000);

  for (const m of masters) {
    try {
      const parsed = RRule.parseString(m.rrule!.replace(/^RRULE:/, ''));
      parsed.dtstart = isoDateToUtcMidnight(m.date);
      const rule = new RRule(parsed);
      const dates = rule.between(winStart, winEnd, true);
      const exSet = new Set(m.exdates || []);
      const ovMap = overridesBySeries.get(m.id);

      for (const d of dates) {
        const iso = utcDateToIso(d);
        if (exSet.has(iso)) continue;

        const ov = ovMap?.get(iso);
        if (ov) {
          if (!ov.deletedAt && ov.date >= rangeStartDate && ov.date <= rangeEndDate) {
            emittedOverrideIds.add(ov.id);
            out.push({
              task: ov,
              occurrenceDate: ov.date,
              startTime: ov.startTime,
              isOverride: true,
              isRecurring: true,
            });
          }
          continue;
        }

        out.push({
          task: m,
          occurrenceDate: iso,
          startTime: m.startTime,
          isOverride: false,
          isRecurring: true,
        });
      }
    } catch {
      // Fallback: show master on its own date if rrule invalid
      if (m.date >= rangeStartDate && m.date <= rangeEndDate) {
        out.push({
          task: m,
          occurrenceDate: m.date,
          startTime: m.startTime,
          isOverride: false,
          isRecurring: true,
        });
      }
    }
  }

  // Catch any override moved INTO this window from an originalDate outside the window
  for (const ov of allOverrides) {
    if (!emittedOverrideIds.has(ov.id) && ov.date >= rangeStartDate && ov.date <= rangeEndDate) {
      out.push({
        task: ov,
        occurrenceDate: ov.date,
        startTime: ov.startTime,
        isOverride: true,
        isRecurring: true,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.occurrenceDate !== b.occurrenceDate) return a.occurrenceDate.localeCompare(b.occurrenceDate);
    if (a.startTime && b.startTime) return a.startTime.localeCompare(b.startTime);
    if (a.startTime) return -1;
    if (b.startTime) return 1;
    return b.task.priority - a.task.priority;
  });
}

export function addDaysIso(dateStr: string, days: number): string {
  return DateTime.fromISO(dateStr, { zone: 'UTC' }).plus({ days }).toISODate()!;
}

export function addMinutesToHHmm(timeHHmm: string, deltaMin: number): { time: string; dayDelta: number } {
  const [h, m] = timeHHmm.split(':').map(Number);
  const total = h * 60 + m + deltaMin;
  const dayDelta = Math.floor(total / (24 * 60));
  const norm = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
  const nh = String(Math.floor(norm / 60)).padStart(2, '0');
  const nm = String(norm % 60).padStart(2, '0');
  return { time: `${nh}:${nm}`, dayDelta };
}
