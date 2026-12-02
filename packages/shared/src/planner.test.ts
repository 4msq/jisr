import { describe, it, expect } from 'vitest';
import type { TaskRecord } from './protocol.js';
import { proposeOverdueSchedule } from './planner.js';

function makeTask(partial: Partial<TaskRecord>): TaskRecord {
  return {
    id: partial.id || 't',
    accountId: 'a',
    title: partial.title || 'مهمة',
    notes: '',
    kind: partial.kind || 'flexible',
    date: partial.date || '2026-11-30',
    startTime: partial.startTime ?? null,
    tz: 'Asia/Riyadh',
    durationMin: partial.durationMin ?? 30,
    priority: partial.priority ?? 1,
    status: 'todo',
    rrule: null,
    seriesId: null,
    originalDate: null,
    exdates: [],
    reminder: { type: 'none', offsetMin: 15 },
    version: 1,
    seq: 1,
    createdAt: '2026-11-29T10:00:00Z',
    updatedAt: '2026-11-29T10:00:00Z',
    deletedAt: null,
    ...partial,
  };
}

describe('Overdue tasks planner', () => {
  it('excludes Thursday (weekday=4) and avoids fixed appointments', () => {
    // 2026-12-02 is Wednesday; 2026-12-03 is Thursday!
    const tasks: TaskRecord[] = [
      makeTask({ id: 'ov1', title: 'تقرير عاجل', date: '2026-11-30', durationMin: 60, priority: 3 }),
      makeTask({ id: 'ov2', title: 'مراجعة فواتير', date: '2026-12-01', durationMin: 45, priority: 2 }),
      makeTask({
        id: 'appt1',
        title: 'اجتماع الصباح',
        kind: 'appointment',
        date: '2026-12-02',
        startTime: '09:00',
        durationMin: 120,
      }),
    ];

    const proposal = proposeOverdueSchedule({
      tasks,
      todayDate: '2026-12-02',
      excludedWeekdays: [4], // Thursday
      workStartHour: '09:00',
      workEndHour: '22:00',
    });

    // Thursday (2026-12-03) must not appear
    expect(proposal.days.some((d) => d.date === '2026-12-03')).toBe(false);
    const allAssigned = proposal.days.flatMap((d) => d.items);
    expect(allAssigned.length).toBe(2);
    expect(proposal.unscheduled.length).toBe(0);

    // Anything placed on 2026-12-02 must start at or after 11:00 (after 09:00-11:00 appt)
    const wedItems = proposal.days.find((d) => d.date === '2026-12-02')?.items ?? [];
    for (const item of wedItems) {
      expect(item.startTime >= '11:00').toBe(true);
    }
  });
});
