import { DateTime } from 'luxon';
import type { TaskRecord } from './protocol.js';
import { addDaysIso, expandTasksInRange } from './recurrence.js';

export interface PlanAssignment {
  taskId: string;
  title: string;
  date: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  durationMin: number;
  priority: number;
}

export interface ScheduleProposal {
  days: Array<{
    date: string;
    remainingFreeMin: number;
    items: PlanAssignment[];
  }>;
  unscheduled: Array<{ taskId: string; title: string; durationMin: number; reason: string }>;
}

function hhmmToMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function minToHHmm(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Schedules overdue undone flexible tasks across the next 7 days,
 * skipping excluded weekdays (0=Sun..6=Sat), respecting work window
 * and existing fixed appointments / assigned tasks.
 */
export function proposeOverdueSchedule(opts: {
  tasks: TaskRecord[];
  todayDate: string; // YYYY-MM-DD in user's tz
  excludedWeekdays?: number[]; // e.g., [4] for Thursday (0=Sun..6=Sat)
  workStartHour?: string; // '09:00'
  workEndHour?: string; // '22:00'
}): ScheduleProposal {
  const workStart = hhmmToMin(opts.workStartHour || '09:00');
  const workEnd = hhmmToMin(opts.workEndHour || '22:00');
  const excludedSet = new Set(opts.excludedWeekdays ?? []);

  // Overdue undone flexible tasks (date < todayDate)
  const overdueFlexible = opts.tasks
    .filter(
      (t) =>
        !t.deletedAt &&
        t.status === 'todo' &&
        t.kind === 'flexible' &&
        t.date < opts.todayDate
    )
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.createdAt.localeCompare(b.createdAt);
    });

  const endDate = addDaysIso(opts.todayDate, 6);
  const existingOccs = expandTasksInRange(opts.tasks, opts.todayDate, endDate);

  interface DayBucket {
    date: string;
    usedMin: number;
    capacityMin: number;
    busySlots: Array<{ start: number; end: number }>;
    items: PlanAssignment[];
  }

  const buckets: DayBucket[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDaysIso(opts.todayDate, i);
    const dt = DateTime.fromISO(d, { zone: 'UTC' });
    const jsWeekday = dt.weekday % 7; // luxon 1=Mon..7=Sun => %7 gives 0=Sun..6=Sat
    if (excludedSet.has(jsWeekday)) continue;

    const dayOccs = existingOccs.filter((o) => o.occurrenceDate === d && o.task.status === 'todo');
    const busySlots: Array<{ start: number; end: number }> = [];
    let usedMin = 0;

    for (const occ of dayOccs) {
      const dur = occ.task.durationMin || 30;
      if (occ.startTime) {
        const s = Math.max(workStart, hhmmToMin(occ.startTime));
        const e = Math.min(workEnd, hhmmToMin(occ.startTime) + dur);
        if (e > s) {
          busySlots.push({ start: s, end: e });
          usedMin += e - s;
        }
      } else {
        usedMin += dur;
      }
    }
    busySlots.sort((a, b) => a.start - b.start);

    const capacityMin = Math.max(0, workEnd - workStart);
    buckets.push({ date: d, usedMin, capacityMin, busySlots, items: [] });
  }

  function findFreeSlot(bucket: DayBucket, duration: number): number | null {
    let cursor = workStart;
    for (const slot of bucket.busySlots) {
      if (cursor + duration <= slot.start) {
        return cursor;
      }
      if (slot.end > cursor) {
        cursor = slot.end;
      }
    }
    if (cursor + duration <= workEnd) {
      return cursor;
    }
    return null;
  }

  const unscheduled: ScheduleProposal['unscheduled'] = [];

  for (const task of overdueFlexible) {
    const duration = task.durationMin || 30;
    // Choose least-loaded day that has both remaining capacity and a contiguous slot
    const candidates = [...buckets].sort((a, b) => a.usedMin - b.usedMin || a.date.localeCompare(b.date));

    let placed = false;
    for (const b of candidates) {
      if (b.capacityMin - b.usedMin < duration) continue;
      const slotStart = findFreeSlot(b, duration);
      if (slotStart === null) continue;

      b.busySlots.push({ start: slotStart, end: slotStart + duration });
      b.busySlots.sort((x, y) => x.start - y.start);
      b.usedMin += duration;
      b.items.push({
        taskId: task.id,
        title: task.title,
        date: b.date,
        startTime: minToHHmm(slotStart),
        durationMin: duration,
        priority: task.priority,
      });
      placed = true;
      break;
    }

    if (!placed) {
      unscheduled.push({
        taskId: task.id,
        title: task.title,
        durationMin: duration,
        reason: 'لا توجد مساحة كافية في الأيام المتاحة',
      });
    }
  }

  return {
    days: buckets
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((b) => ({
        date: b.date,
        remainingFreeMin: Math.max(0, b.capacityMin - b.usedMin),
        items: b.items,
      })),
    unscheduled,
  };
}
