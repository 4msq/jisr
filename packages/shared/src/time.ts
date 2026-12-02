import { DateTime } from 'luxon';

export const AR_LOCALE = 'ar-SA-u-ca-gregory-nu-latn';

export const WEEKDAYS_AR = [
  'الأحد',
  'الإثنين',
  'الثلاثاء',
  'الأربعاء',
  'الخميس',
  'الجمعة',
  'السبت',
];

export const MONTHS_AR = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];

export const TZ_AR_LABELS: Record<string, string> = {
  'Asia/Riyadh': 'الرياض',
  'Asia/Dubai': 'دبي',
  'Asia/Kuwait': 'الكويت',
  'Asia/Qatar': 'الدوحة',
  'Asia/Bahrain': 'المنامة',
  'Asia/Muscat': 'مسقط',
  'Africa/Cairo': 'القاهرة',
  'Asia/Amman': 'عمّان',
  'Europe/London': 'لندن',
  'UTC': 'توقيت غرينتش',
};

export function getTzShortLabel(tz: string): string {
  if (TZ_AR_LABELS[tz]) return TZ_AR_LABELS[tz];
  const parts = tz.split('/');
  return parts[parts.length - 1].replace(/_/g, ' ');
}

/**
 * Formats YYYY-MM-DD to e.g. "الخميس 3 ديسمبر 2026" using Gregorian calendar & Latin digits.
 */
export function formatArabicDate(dateStr: string, tz = 'Asia/Riyadh'): string {
  const dt = DateTime.fromISO(dateStr, { zone: tz });
  if (!dt.isValid) return dateStr;
  return new Intl.DateTimeFormat(AR_LOCALE, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: tz,
  }).format(dt.toJSDate());
}

/**
 * Formats HH:mm (24h) into "10:00 ص" or "4:30 م" with Latin digits.
 */
export function formatTime12Ar(timeHHmm: string): string {
  const [hStr, mStr] = timeHHmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (Number.isNaN(h) || Number.isNaN(m)) return timeHHmm;
  const period = h < 12 ? 'ص' : 'م';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const mm = String(m).padStart(2, '0');
  return `${h12}:${mm} ${period}`;
}

export function formatTimeRangeAr(startHHmm: string, durationMin: number): string {
  const [h, m] = startHHmm.split(':').map(Number);
  const startTotal = h * 60 + m;
  const endTotal = (startTotal + durationMin) % (24 * 60);
  const endH = Math.floor(endTotal / 60);
  const endM = endTotal % 60;
  const endStr = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
  const startPeriod = h < 12 ? 'ص' : 'م';
  const endPeriod = endH < 12 ? 'ص' : 'م';
  const h12s = h % 12 === 0 ? 12 : h % 12;
  const h12e = endH % 12 === 0 ? 12 : endH % 12;
  const ms = String(m).padStart(2, '0');
  const me = String(endM).padStart(2, '0');
  if (startPeriod === endPeriod) {
    return `${h12s}:${ms} – ${h12e}:${me} ${endPeriod}`;
  }
  return `${formatTime12Ar(startHHmm)} – ${formatTime12Ar(endStr)}`;
}

/**
 * Formats full date & time: "الخميس 3 ديسمبر 2026، 10:00 ص"
 */
export function formatArabicDateTime(dateStr: string, timeHHmm: string, tz = 'Asia/Riyadh'): string {
  return `${formatArabicDate(dateStr, tz)}، ${formatTime12Ar(timeHHmm)}`;
}

/**
 * Converts a wall date+time in `taskTz` into `viewerTz` and produces a clear Arabic string:
 * Same tz: "10:00 ص"
 * Different tz: "10:00 ص بتوقيت الرياض (9:00 ص بتوقيتك الحالي)"
 */
export function formatAppointmentTimeWithTz(
  dateStr: string,
  timeHHmm: string,
  taskTz: string,
  viewerTz: string
): string {
  const base = formatTime12Ar(timeHHmm);
  if (!taskTz || !viewerTz || taskTz === viewerTz) {
    return base;
  }
  const dt = DateTime.fromISO(`${dateStr}T${timeHHmm}`, { zone: taskTz });
  if (!dt.isValid) return base;
  const converted = dt.setZone(viewerTz);
  const viewerTime = formatTime12Ar(converted.toFormat('HH:mm'));
  const offsetDiff = dt.offset !== converted.offset;
  if (!offsetDiff) return base;
  return `${base} بتوقيت ${getTzShortLabel(taskTz)} (${viewerTime} بتوقيتك الحالي)`;
}

export function formatRelativePastAr(isoDate: string | null, nowMs = Date.now()): string {
  if (!isoDate) return 'غير معروف';
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return 'غير معروف';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'الآن';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    if (mins === 1) return 'قبل دقيقة';
    if (mins === 2) return 'قبل دقيقتين';
    if (mins <= 10) return `قبل ${mins} دقائق`;
    return `قبل ${mins} دقيقة`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    if (hours === 1) return 'قبل ساعة';
    if (hours === 2) return 'قبل ساعتين';
    if (hours <= 10) return `قبل ${hours} ساعات`;
    return `قبل ${hours} ساعة`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) return 'قبل يوم';
  if (days === 2) return 'قبل يومين';
  return `قبل ${days} أيام`;
}

export function formatBytesAr(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatDurationSpeechAr(timeHHmm: string): string {
  const [hStr, mStr] = timeHHmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  const hoursWords = [
    'الثانية عشرة',
    'الواحدة',
    'الثانية',
    'الثالثة',
    'الرابعة',
    'الخامسة',
    'السادسة',
    'السابعة',
    'الثامنة',
    'التاسعة',
    'العاشرة',
    'الحادية عشرة',
  ];
  const hWord = hoursWords[h % 12];
  const period = h < 12 ? 'صباحًا' : h < 17 ? 'مساءً' : 'مساءً';
  if (m === 0) return `${hWord} ${period}`;
  if (m === 15) return `${hWord} والربع ${period}`;
  if (m === 30) return `${hWord} والنصف ${period}`;
  if (m === 45) {
    const nextWord = hoursWords[(h + 1) % 12];
    return `${nextWord} إلا ربعًا ${period}`;
  }
  return `${hWord} و${m} دقيقة ${period}`;
}

export function wallTimeToUtcIso(dateStr: string, timeHHmm: string, tz: string): string {
  const dt = DateTime.fromISO(`${dateStr}T${timeHHmm}`, { zone: tz });
  return dt.toUTC().toISO() ?? new Date().toISOString();
}
