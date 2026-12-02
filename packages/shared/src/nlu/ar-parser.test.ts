import { describe, it, expect } from 'vitest';
import { parseArabicCommand } from './ar-parser.js';

const NOW = '2026-12-02T14:00:00+03:00'; // Wednesday in Riyadh
const TZ = 'Asia/Riyadh';

describe('Arabic NLU parser', () => {
  it('parses the acceptance appointment + call reminder example accurately', () => {
    const res = parseArabicCommand(
      'عندي اجتماع بكرة الساعة 10 الصباح لمدة ساعة، واتصل عليّ قبله بربع ساعة',
      NOW,
      TZ
    );
    expect(res).toEqual({
      type: 'create_task',
      title: 'اجتماع',
      kind: 'appointment',
      date: '2026-12-03',
      startTime: '10:00',
      durationMin: 60,
      rrule: null,
      reminder: { type: 'call', offsetMin: 15 },
      assumedPm: false,
    });
  });

  it('parses recurring weekly meeting on Sunday at 9 AM', () => {
    const res = parseArabicCommand('اجتماع المراجعة كل أحد الساعة 9 الصباح', NOW, TZ);
    expect(res.type).toBe('create_task');
    if (res.type === 'create_task') {
      expect(res.title).toBe('اجتماع المراجعة');
      expect(res.startTime).toBe('09:00');
      expect(res.date).toBe('2026-12-06'); // next Sunday from Wed 2026-12-02
      expect(res.rrule).toContain('FREQ=WEEKLY');
      expect(res.rrule).toContain('BYDAY=SU');
    }
  });

  it('parses postpone with single-occurrence scope', () => {
    const res = parseArabicCommand('أجّلها ساعة بس هذي المرة', NOW, TZ);
    expect(res).toEqual({
      type: 'update_task',
      targetQuery: '',
      deltaMin: 60,
      newTime: undefined,
      newDate: undefined,
      scope: 'this',
    });
  });

  it('parses overdue planning with Thursday excluded', () => {
    const res = parseArabicCommand('وزّع مهامي المتأخرة على الأسبوع وخَلّ الخميس فاضي', NOW, TZ);
    expect(res).toEqual({
      type: 'plan_overdue',
      excludedWeekdays: [4],
    });
  });

  it('asks clarifying question for ambiguous "بعد العصر" and bare 7-11 hours', () => {
    const asr = parseArabicCommand('عندي موعد بعد العصر', NOW, TZ);
    expect(asr.type).toBe('ambiguous');
    if (asr.type === 'ambiguous') expect(asr.reason).toBe('after_asr_no_hour');

    const bare9 = parseArabicCommand('اجتماع بكرة الساعة 9', NOW, TZ);
    expect(bare9.type).toBe('ambiguous');
    if (bare9.type === 'ambiguous') expect(bare9.reason).toBe('bare_7_to_11');

    // Bare 1-6 assumes PM
    const bare4 = parseArabicCommand('اجتماع بكرة الساعة 4', NOW, TZ);
    expect(bare4.type).toBe('create_task');
    if (bare4.type === 'create_task') {
      expect(bare4.startTime).toBe('16:00');
      expect(bare4.assumedPm).toBe(true);
    }
  });

  it('asks clarifying question for "بكرة" between 00:00 and 04:00', () => {
    const res = parseArabicCommand('اجتماع بكرة الساعة 10 الصباح', '2026-12-03T01:30:00+03:00', TZ);
    expect(res.type).toBe('ambiguous');
    if (res.type === 'ambiguous') expect(res.reason).toBe('early_morning_tomorrow');
  });
});
