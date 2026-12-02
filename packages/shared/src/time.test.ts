import { describe, it, expect } from 'vitest';
import {
  formatArabicDate,
  formatArabicDateTime,
  formatAppointmentTimeWithTz,
  formatTime12Ar,
  formatTimeRangeAr,
} from './time.js';

describe('Arabic formatting & timezones', () => {
  it('formats Gregorian Arabic date with Latin digits', () => {
    const formatted = formatArabicDate('2026-12-03', 'Asia/Riyadh');
    expect(formatted).toContain('2026');
    expect(formatted).toContain('ديسمبر');
    expect(formatted).toContain('3');
    expect(formatted).toContain('الخميس');
  });

  it('formats time and range cleanly', () => {
    expect(formatTime12Ar('10:00')).toBe('10:00 ص');
    expect(formatTime12Ar('16:30')).toBe('4:30 م');
    expect(formatTimeRangeAr('10:00', 60)).toBe('10:00 – 11:00 ص');
    expect(formatArabicDateTime('2026-12-03', '10:00', 'Asia/Riyadh')).toContain('10:00 ص');
  });

  it('formats dual-timezone appointment times when viewer tz differs', () => {
    const same = formatAppointmentTimeWithTz('2026-12-03', '10:00', 'Asia/Riyadh', 'Asia/Riyadh');
    expect(same).toBe('10:00 ص');

    const diff = formatAppointmentTimeWithTz('2026-12-03', '10:00', 'Asia/Riyadh', 'Africa/Cairo');
    expect(diff).toContain('10:00 ص بتوقيت الرياض');
    expect(diff).toContain('9:00 ص بتوقيتك الحالي');
  });
});
