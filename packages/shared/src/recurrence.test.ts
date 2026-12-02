import { describe, it, expect } from 'vitest';
import type { TaskRecord } from './protocol.js';
import { buildRRuleString, expandTasksInRange, setRRuleUntil } from './recurrence.js';

function makeTask(partial: Partial<TaskRecord>): TaskRecord {
  return {
    id: partial.id || 't1',
    accountId: 'a1',
    title: 'اجتماع المراجعة',
    notes: '',
    kind: 'appointment',
    date: '2026-12-06',
    startTime: '09:00',
    tz: 'Asia/Riyadh',
    durationMin: 60,
    priority: 1,
    status: 'todo',
    rrule: null,
    seriesId: null,
    originalDate: null,
    exdates: [],
    reminder: { type: 'none', offsetMin: 15 },
    version: 1,
    seq: 1,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    deletedAt: null,
    ...partial,
  };
}

describe('Recurrence expansion & edits', () => {
  it('expands weekly series and applies single-occurrence override without altering next week', () => {
    const rrule = buildRRuleString({ freq: 'weekly', weekdays: [0] }); // every Sunday
    const master = makeTask({ id: 'series-1', date: '2026-12-06', startTime: '09:00', rrule });
    const override = makeTask({
      id: 'ov-1',
      seriesId: 'series-1',
      originalDate: '2026-12-06',
      date: '2026-12-06',
      startTime: '10:00',
    });

    const occs = expandTasksInRange([master, override], '2026-12-06', '2026-12-20');
    expect(occs.map((o) => `${o.occurrenceDate}@${o.startTime}`)).toEqual([
      '2026-12-06@10:00',
      '2026-12-13@09:00',
      '2026-12-20@09:00',
    ]);
    expect(occs[0].isOverride).toBe(true);
    expect(occs[1].isOverride).toBe(false);
  });

  it('splits series cleanly with UNTIL for this-and-following edits', () => {
    const rrule = buildRRuleString({ freq: 'weekly', weekdays: [0] });
    const oldSeries = makeTask({
      id: 'series-old',
      date: '2026-12-06',
      startTime: '09:00',
      rrule: setRRuleUntil(rrule, '2026-12-12'),
    });
    const newSeries = makeTask({
      id: 'series-new',
      date: '2026-12-13',
      startTime: '11:00',
      rrule,
    });

    const occs = expandTasksInRange([oldSeries, newSeries], '2026-12-06', '2026-12-20');
    expect(occs.map((o) => `${o.occurrenceDate}@${o.startTime}`)).toEqual([
      '2026-12-06@09:00',
      '2026-12-13@11:00',
      '2026-12-20@11:00',
    ]);
  });

  it('respects exdates', () => {
    const rrule = buildRRuleString({ freq: 'daily' });
    const master = makeTask({
      id: 'daily-1',
      date: '2026-12-01',
      rrule,
      exdates: ['2026-12-02'],
    });
    const occs = expandTasksInRange([master], '2026-12-01', '2026-12-03');
    expect(occs.map((o) => o.occurrenceDate)).toEqual(['2026-12-01', '2026-12-03']);
  });
});
