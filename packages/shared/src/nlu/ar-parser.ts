import { DateTime } from 'luxon';
import type { PcAppId, ReminderType } from '../protocol.js';
import { addDaysIso, buildRRuleString } from '../recurrence.js';

export type ParsedIntent =
  | {
      type: 'create_task';
      title: string;
      kind: 'appointment' | 'flexible';
      date: string;
      startTime: string | null;
      durationMin: number;
      rrule: string | null;
      reminder: { type: ReminderType; offsetMin: number };
      assumedPm?: boolean;
    }
  | { type: 'get_agenda'; date: string }
  | { type: 'complete_task'; targetQuery: string }
  | {
      type: 'update_task';
      targetQuery: string;
      deltaMin?: number;
      newTime?: string;
      newDate?: string;
      scope?: 'this' | 'following' | 'all';
    }
  | { type: 'delete_task'; targetQuery: string }
  | { type: 'plan_overdue'; excludedWeekdays: number[] }
  | { type: 'open_screen'; screenNumber: number | null }
  | { type: 'start_file_transfer' }
  | { type: 'test_call' }
  | { type: 'set_calls_enabled'; enabled: boolean }
  | { type: 'pc_launch_app'; app: PcAppId; appLabelAr: string }
  | { type: 'pc_open_file'; ext?: string; targetDevice: 'desktop' | 'phone' | 'ambiguous' }
  | {
      type: 'pc_organize_files';
      filterKind: 'images_today' | 'pdfs_today' | 'all_today';
      destFolderName: string;
    }
  | { type: 'list_downloads'; limit: number; targetDevice: 'desktop' | 'phone' | 'all'; ext?: string }
  | { type: 'download_nth_item'; index: number }
  | { type: 'pc_screenshot'; monitorNumber?: number }
  | { type: 'pc_sys_info' }
  | {
      type: 'ambiguous';
      reason: 'after_asr_no_hour' | 'fajr_no_hour' | 'bare_7_to_11' | 'early_morning_tomorrow';
      question: string;
      options: Array<{ label: string; value: string }>;
      originalText: string;
    }
  | { type: 'unknown' };

const ARABIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

export function normalizeArabic(input: string): string {
  let s = input.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  s = s.replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_DIGITS[ch] ?? ch);
  s = s.replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
  return s.replace(/\s+/g, ' ').trim();
}

const WEEKDAY_MAP: Array<[RegExp, number]> = [
  [/الاحد|احد/, 0],
  [/الاثنين|اثنين/, 1],
  [/الثلاثاء|ثلاثاء/, 2],
  [/الاربعاء|اربعاء/, 3],
  [/الخميس|خميس/, 4],
  [/الجمعه|جمعه/, 5],
  [/السبت|سبت/, 6],
];

const MONTH_MAP: Record<string, number> = {
  يناير: 1, فبراير: 2, مارس: 3, ابريل: 4, مايو: 5, يونيو: 6,
  يوليو: 7, اغسطس: 8, سبتمبر: 9, اكتوبر: 10, نوفمبر: 11, ديسمبر: 12,
};

const WORD_NUMS: Record<string, number> = {
  وحده: 1, واحده: 1, واحد: 1,
  ثنتين: 2, اثنتين: 2, اثنين: 2,
  ثلاث: 3, ثلاثه: 3,
  اربع: 4, اربعه: 4,
  خمس: 5, خمسه: 5,
  ست: 6, سته: 6,
  سبع: 7, سبعه: 7,
  ثمان: 8, ثمانيه: 8,
  تسع: 9, تسعه: 9,
  عشر: 10, عشره: 10,
  احدعش: 11, احدى: 11,
  اثناعش: 12, اثنا: 12,
};

const ORDINAL_MAP: Array<[RegExp, number]> = [
  [/(?:الاول|الاولي|رقم\s*1|\b1\b)/, 1],
  [/(?:الثاني|الثانيه|رقم\s*2|\b2\b)/, 2],
  [/(?:الثالث|الثالثه|رقم\s*3|\b3\b)/, 3],
  [/(?:الرابع|الرابعه|رقم\s*4|\b4\b)/, 4],
  [/(?:الخامس|الخامسه|رقم\s*5|\b5\b)/, 5],
];

const AR_BOUNDARY_L = '(?<![\\u0600-\\u06FF])';
const AR_BOUNDARY_R = '(?![\\u0600-\\u06FF])';

function parseDurationMinutes(norm: string): number | null {
  if (/ساعه ونص/.test(norm)) return 90;
  if (/ساعتين/.test(norm)) return 120;
  if (/نص ساعه|نصف ساعه/.test(norm)) return 30;
  if (/ربع ساعه/.test(norm)) return 15;
  if (/ثلث ساعه/.test(norm)) return 20;
  const minMatch = norm.match(/(\d+)\s*(?:دقيقه|دقائق|دقايق)/);
  if (minMatch) return Number(minMatch[1]);
  const hrMatch = norm.match(/(\d+)\s*(?:ساعه|ساعات)/);
  if (hrMatch) return Number(hrMatch[1]) * 60;
  if (new RegExp(`${AR_BOUNDARY_L}(?:لمده\\s+ساعه|ب?ساعه)${AR_BOUNDARY_R}`).test(norm)) {
    return 60;
  }
  return null;
}

function parseReminder(norm: string): { type: ReminderType; offsetMin: number } {
  const isCall = /اتصل علي|اتصل بي|كلمني|مكالمه/.test(norm);
  const isNotif = /ذكرني|نبهني|اشعار/.test(norm);
  if (!isCall && !isNotif) return { type: 'none', offsetMin: 15 };

  let offsetMin = 15;
  const beforeSlice = norm.match(/قبل(?:ه|ها)?\s*ب?(.+)/)?.[1] ?? '';
  if (beforeSlice) {
    const dur = parseDurationMinutes(beforeSlice);
    if (dur !== null) offsetMin = dur;
    else if (/ربع/.test(beforeSlice)) offsetMin = 15;
    else if (/نص/.test(beforeSlice)) offsetMin = 30;
    else if (/ثلث/.test(beforeSlice)) offsetMin = 20;
  }
  return { type: isCall ? 'call' : 'notification', offsetMin };
}

function parseRecurrence(norm: string): { rrule: string | null; weekdays: number[] } {
  if (/كل يوم|يوميا/.test(norm)) {
    return { rrule: buildRRuleString({ freq: 'daily' }), weekdays: [] };
  }
  if (/كل شهر|شهريا/.test(norm)) {
    return { rrule: buildRRuleString({ freq: 'monthly' }), weekdays: [] };
  }
  const كلMatch = norm.match(/كل\s+([^\d,،]+)/);
  if (كلMatch) {
    const seg = كلMatch[1];
    if (/اسبوع/.test(seg)) {
      return { rrule: buildRRuleString({ freq: 'weekly' }), weekdays: [] };
    }
    const foundDays: number[] = [];
    for (const [rx, dayNum] of WEEKDAY_MAP) {
      if (rx.test(seg)) foundDays.push(dayNum);
    }
    if (foundDays.length > 0) {
      return {
        rrule: buildRRuleString({ freq: 'weekly', weekdays: foundDays }),
        weekdays: foundDays,
      };
    }
  }
  return { rrule: null, weekdays: [] };
}

function nextWeekdayIso(baseDate: string, targetJsDay: number, forceNextWeek = false): string {
  const dt = DateTime.fromISO(baseDate, { zone: 'UTC' });
  const curDay = dt.weekday % 7;
  let diff = (targetJsDay - curDay + 7) % 7;
  if (diff === 0 && forceNextWeek) diff = 7;
  return dt.plus({ days: diff }).toISODate()!;
}

function parseDateFromNorm(
  norm: string,
  nowDt: DateTime
): { date: string; matchedPhrase: boolean; earlyMorningTomorrowAmbiguity: boolean } {
  const todayIso = nowDt.toISODate()!;

  if (/بعد بكره|بعد غد/.test(norm)) {
    return { date: addDaysIso(todayIso, 2), matchedPhrase: true, earlyMorningTomorrowAmbiguity: false };
  }
  if (new RegExp(`${AR_BOUNDARY_L}(?:بكره|غدا|باكر)${AR_BOUNDARY_R}`).test(norm)) {
    const isEarlyMorning = nowDt.hour >= 0 && nowDt.hour < 4;
    return {
      date: addDaysIso(todayIso, 1),
      matchedPhrase: true,
      earlyMorningTomorrowAmbiguity: isEarlyMorning,
    };
  }
  if (new RegExp(`${AR_BOUNDARY_L}(?:اليوم|الليله)${AR_BOUNDARY_R}`).test(norm)) {
    return { date: todayIso, matchedPhrase: true, earlyMorningTomorrowAmbiguity: false };
  }

  const afterDays = norm.match(/بعد\s+(\d+)\s*(?:يوم|ايام)/);
  if (afterDays) {
    return { date: addDaysIso(todayIso, Number(afterDays[1])), matchedPhrase: true, earlyMorningTomorrowAmbiguity: false };
  }
  if (/بعد يومين/.test(norm)) {
    return { date: addDaysIso(todayIso, 2), matchedPhrase: true, earlyMorningTomorrowAmbiguity: false };
  }

  // Explicit "5 ديسمبر"
  for (const [mName, mNum] of Object.entries(MONTH_MAP)) {
    const rx = new RegExp(`(\\d{1,2})\\s+${mName}`);
    const m = norm.match(rx);
    if (m) {
      const day = Number(m[1]);
      let cand = nowDt.set({ month: mNum, day });
      if (cand < nowDt.startOf('day')) cand = cand.plus({ years: 1 });
      return { date: cand.toISODate()!, matchedPhrase: true, earlyMorningTomorrowAmbiguity: false };
    }
  }

  // Weekday (not preceded by "كل")
  const withoutEvery = norm.replace(/كل\s+[^\s]+(?:\s+و[^\s]+)*/g, '');
  for (const [rx, dayNum] of WEEKDAY_MAP) {
    if (rx.test(withoutEvery)) {
      const forceNext = /الجاي|القادم/.test(withoutEvery);
      return {
        date: nextWeekdayIso(todayIso, dayNum, forceNext),
        matchedPhrase: true,
        earlyMorningTomorrowAmbiguity: false,
      };
    }
  }

  return { date: todayIso, matchedPhrase: false, earlyMorningTomorrowAmbiguity: false };
}

function parseTimeFromNorm(norm: string): {
  time: string | null;
  ambiguity?: 'after_asr_no_hour' | 'fajr_no_hour' | 'bare_7_to_11';
  bareHour?: number;
  assumedPm?: boolean;
} {
  const hhmm = norm.match(/\b(\d{1,2}):(\d{2})\b/);
  let hour: number | null = null;
  let minute = 0;

  if (hhmm) {
    hour = Number(hhmm[1]);
    minute = Number(hhmm[2]);
  } else {
    const numClock = norm.match(/(?:الساعه|الساعة|ساعه)\s*(\d{1,2})(?:\s*(ونص|ونصف|وربع|وثلث|الا ربع|الا ثلث))?/);
    if (numClock) {
      hour = Number(numClock[1]);
      const frac = numClock[2];
      if (frac === 'ونص' || frac === 'ونصف') minute = 30;
      else if (frac === 'وربع') minute = 15;
      else if (frac === 'وثلث') minute = 20;
      else if (frac === 'الا ربع') {
        hour = hour === 1 ? 12 : hour - 1;
        minute = 45;
      } else if (frac === 'الا ثلث') {
        hour = hour === 1 ? 12 : hour - 1;
        minute = 40;
      }
    } else {
      const wordClock = norm.match(/(?:الساعه|الساعة|ساعه)\s+([^\s]+)/);
      if (wordClock && WORD_NUMS[wordClock[1]] !== undefined) {
        hour = WORD_NUMS[wordClock[1]];
        if (/ونص|ونصف/.test(norm)) minute = 30;
        else if (/وربع/.test(norm)) minute = 15;
        else if (/الا ربع/.test(norm)) {
          hour = hour === 1 ? 12 : hour - 1;
          minute = 45;
        }
      }
    }
  }

  if (hour === null) {
    if (/بعد العصر/.test(norm)) return { time: null, ambiguity: 'after_asr_no_hour' };
    if (/الفجر|فجرا/.test(norm)) return { time: null, ambiguity: 'fajr_no_hour' };
    return { time: null };
  }

  const hasAm = new RegExp(`${AR_BOUNDARY_L}ص${AR_BOUNDARY_R}|الصبح|صباحا|الصباح|فجرا|الفجر`).test(norm);
  const hasPm = new RegExp(`${AR_BOUNDARY_L}م${AR_BOUNDARY_R}|مساء|المساء|العصر|المغرب|بالليل|ليل`).test(norm);
  const hasNoon = /الظهر/.test(norm);

  let assumedPm = false;
  if (hour <= 12) {
    if (hasAm) {
      if (hour === 12) hour = 0;
    } else if (hasPm) {
      if (hour < 12) hour += 12;
    } else if (hasNoon) {
      if (hour < 11) hour += 12;
    } else {
      if (hour >= 7 && hour <= 11) {
        return { time: null, ambiguity: 'bare_7_to_11', bareHour: hour };
      }
      if (hour >= 1 && hour <= 6) {
        hour += 12;
        assumedPm = true;
      }
    }
  }

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return { time: `${hh}:${mm}`, assumedPm };
}

function cleanTitle(original: string): string {
  let s = original;
  s = s.replace(/[,،]?\s*و?(?:اتصل علي[ّ]?|كلمني|ذكرني|نبهني).*$/i, '');
  s = s.replace(/لمدة\s+(?:ساعة ونص|ساعتين|نص ساعة|نصف ساعة|ربع ساعة|ثلث ساعة|ساعة|\d+\s*(?:دقيقة|دقائق|دقايق|ساعة|ساعات))/g, '');
  s = s.replace(/(?:الساعة|الساعه)\s*[\d٠-٩]+(?::[\d٠-٩]{2})?(?:\s*(?:ونص|ونصف|وربع|وثلث|إلا ربع|الا ربع))?(?:\s*(?:صباحًا|صباحا|الصبح|الصباح|مساءً|مساء|المساء|العصر|المغرب|الظهر|بالليل|ص|م))?/g, '');
  s = s.replace(/\b\d{1,2}:\d{2}\s*(?:ص|م)?\b/g, '');
  s = s.replace(/كل\s+(?:يوم|أسبوع|اسبوع|شهر|(?:أحد|احد|إثنين|اثنين|ثلاثاء|أربعاء|اربعاء|خميس|جمعة|جمعه|سبت)(?:\s+و(?:أحد|احد|إثنين|اثنين|ثلاثاء|أربعاء|اربعاء|خميس|جمعة|جمعه|سبت))*)/g, '');
  s = s.replace(new RegExp(`${AR_BOUNDARY_L}(?:بعد بكرة|بعد بكره|بعد غد|اليوم|الليلة|الليله|بكرة|بكره|غدًا|غدا|باكر)${AR_BOUNDARY_R}`, 'g'), '');
  s = s.replace(/بعد\s+[\d٠-٩]+\s*(?:يوم|أيام|ايام)/g, '');
  s = s.replace(/^(?:عندي|أضف|اضف|سجل|سجّل|أنشئ|انشئ|ذكّرني بـ?|ذكرني بـ?|موعد)\s+/g, '');
  s = s.replace(/[,،]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s || 'موعد جديد';
}

export function parseArabicCommand(rawText: string, nowIso: string, tz: string): ParsedIntent {
  const norm = normalizeArabic(rawText);
  if (!norm) return { type: 'unknown' };

  const nowDt = DateTime.fromISO(nowIso, { zone: tz });

  // 1. Call toggle & test call
  if (/^(?:عطل|وقف|اقفل|ايقاف|تعطيل)\s+(?:كل|جميع)?\s*المكالمات/.test(norm)) {
    return { type: 'set_calls_enabled', enabled: false };
  }
  if (/^(?:فعل|شغل|تفعيل)\s+(?:كل|جميع)?\s*المكالمات/.test(norm)) {
    return { type: 'set_calls_enabled', enabled: true };
  }
  if (/مكالمه اختبار|اختبر الاتصال|جرب المكالمه/.test(norm)) {
    return { type: 'test_call' };
  }

  // 2. Download Nth item from last shown downloads list ("نزّل الثاني على الآيفون", "حمل الاول على الجوال")
  if (/^(?:نزل|حمل|احفظ)\s+/.test(norm) && !/ملفات/.test(norm)) {
    for (const [rx, idx] of ORDINAL_MAP) {
      if (rx.test(norm)) {
        return { type: 'download_nth_item', index: idx };
      }
    }
  }

  // 3. List recent downloads ("ورّني آخر ثلاثة ملفات حمّلتها على البي سي", "اعرض اخر الملفات المحمله")
  if (
    /(?:ورني|اعرض|شوف|هات|ما هي|وش)\s+(?:اخر|احدث)?\s*(?:[\d]+|ثلاثه|ثلاث|اربع|اربعه|خمس|خمسه|ملفين)?\s*ملفات.*(?:حملت|نزلت|التنزيلات|البي سي|الكمبيوتر)/.test(
      norm
    ) ||
    /(?:اخر|احدث)\s+(?:[\d]+|ثلاثه|ثلاث|اربع|خمس)?\s*ملفات\s+(?:حملتها|نزلتها|في التنزيلات)/.test(norm)
  ) {
    let limit = 3;
    const digitM = norm.match(/(\d+)\s*ملف/);
    if (digitM) limit = Math.max(1, Math.min(10, Number(digitM[1])));
    else if (/ملفين/.test(norm)) limit = 2;
    else if (/ثلاث/.test(norm)) limit = 3;
    else if (/اربع/.test(norm)) limit = 4;
    else if (/خمس/.test(norm)) limit = 5;

    const targetDevice: 'desktop' | 'phone' | 'all' = /البي سي|الكمبيوتر|سطح المكتب|pc/i.test(norm)
      ? 'desktop'
      : /الجوال|الايفون|هاتفي|تلفوني/.test(norm)
        ? 'phone'
        : 'all';

    const ext = /\bpdf\b|بي دي اف/i.test(norm) ? 'pdf' : undefined;
    return { type: 'list_downloads', limit, targetDevice, ext };
  }

  // 4. Batch organize files on PC ("اجمع الصور اللي استلمتها اليوم في مجلد باسم صور اليوم")
  if (/(?:اجمع|رتب|نظم|انقل)\s+(?:كل\s+)?(?:الصور|ملفات|الـ?\s*pdf)/i.test(norm) && /مجلد/.test(norm)) {
    const filterKind: 'images_today' | 'pdfs_today' | 'all_today' = /الصور|صور/.test(norm)
      ? 'images_today'
      : /pdf|بي دي اف/i.test(norm)
        ? 'pdfs_today'
        : 'all_today';

    const folderMatch = rawText.trim().match(/(?:باسم|اسمه|إلى مجلد|في مجلد)\s+[«"']?([^»"'\n]+?)[»"']?$/);
    const destFolderName = (folderMatch?.[1] || 'ملفات اليوم').replace(/^باسم\s+/, '').trim();
    return { type: 'pc_organize_files', filterKind, destFolderName };
  }

  // 5. Launch Windows application ("افتح الحاسبة على البي سي", "شغل المفكرة على الكمبيوتر")
  if (/^(?:افتح|شغل)\s+/.test(norm)) {
    if (/الحاسبه|اله حاسبه|حاسبه|calculator/i.test(norm)) {
      return { type: 'pc_launch_app', app: 'calc', appLabelAr: 'الحاسبة' };
    }
    if (/المفكره|مفكره|نوت باد|notepad/i.test(norm)) {
      return { type: 'pc_launch_app', app: 'notepad', appLabelAr: 'المفكرة' };
    }
    if (/الرسام|paint/i.test(norm)) {
      return { type: 'pc_launch_app', app: 'mspaint', appLabelAr: 'الرسام' };
    }
    if (/مدير المهام|task manager/i.test(norm)) {
      return { type: 'pc_launch_app', app: 'taskmgr', appLabelAr: 'مدير المهام' };
    }
    if (/(?:مستكشف الملفات|مجلد التنزيلات)\s*(?:علي|في)?\s*(?:البي سي|الكمبيوتر)?/.test(norm)) {
      return { type: 'pc_launch_app', app: 'explorer', appLabelAr: 'مستكشف الملفات' };
    }
    if (/المتصفح.*(?:البي سي|الكمبيوتر)/.test(norm)) {
      return { type: 'pc_launch_app', app: 'browser', appLabelAr: 'المتصفح' };
    }
  }

  // 6. Open recent/downloaded file ("افتح آخر ملف PDF نزّلته على البي سي", "افتح الملف الأخير")
  if (/^(?:افتح|شغل)\s+(?:اخر\s+ملف|الملف\s+الاخير)/.test(norm)) {
    const ext = /\bpdf\b|بي دي اف/i.test(norm)
      ? 'pdf'
      : /صور|صوره|png|jpg/i.test(norm)
        ? 'image'
        : undefined;
    const onPc = /البي سي|الكمبيوتر|سطح المكتب|pc/i.test(norm);
    const onPhone = /الجوال|الايفون|هاتفي/.test(norm);
    return {
      type: 'pc_open_file',
      ext,
      targetDevice: onPc ? 'desktop' : onPhone ? 'phone' : 'ambiguous',
    };
  }

  // 7. PC Screenshot & SysInfo
  if (/(?:صور|لقطه)\s+(?:شاشه|الشاشه)/.test(norm)) {
    const screenNum = /الثانيه|\b2\b/.test(norm) ? 2 : /الاولي|\b1\b/.test(norm) ? 1 : undefined;
    return { type: 'pc_screenshot', monitorNumber: screenNum };
  }
  if (/حاله\s+(?:الكمبيوتر|البي سي|المعالج|الرام)|استهلاك\s+(?:المعالج|الذاكره)/.test(norm)) {
    return { type: 'pc_sys_info' };
  }

  // 8. Open desktop screen
  if (/(?:افتح|اعرض|ورني)\s+(?:شاشه|الشاشه|سطح المكتب)/.test(norm)) {
    let screenNumber: number | null = null;
    if (/الثانيه|رقم 2|\b2\b/.test(norm)) screenNumber = 2;
    else if (/الاولي|رقم 1|\b1\b/.test(norm)) screenNumber = 1;
    return { type: 'open_screen', screenNumber };
  }

  // 9. Start file transfer
  if (/(?:ارسل|ابعت|انقل|نقل)\s+ملف/.test(norm)) {
    return { type: 'start_file_transfer' };
  }

  // 10. Plan overdue tasks
  if (/وزع\s+مهام/.test(norm) || /جدول\s+مهامي\s+المتاخره/.test(norm)) {
    const excludedWeekdays: number[] = [];
    const freeMatch = norm.match(/(?:خل|اترك|بدون|ماعدا|غير)\s+(.+?)(?:\s+فاضي|$)/);
    if (freeMatch) {
      for (const [rx, dayNum] of WEEKDAY_MAP) {
        if (rx.test(freeMatch[1])) excludedWeekdays.push(dayNum);
      }
    }
    return { type: 'plan_overdue', excludedWeekdays };
  }

  // 11. Agenda query
  if (/(?:وش|ايش|ماذا)\s+عندي|جدول\s+(?:اليوم|بكره|غدا)|مواعيدي/.test(norm)) {
    const d = parseDateFromNorm(norm, nowDt);
    return { type: 'get_agenda', date: d.date };
  }

  // 12. Complete task
  if (/^(?:انجزت|خلصت|اكملت|انهيت|تمت|تم)\s+(.+)/.test(norm)) {
    const m = rawText.trim().match(/^(?:أنجزت|انجزت|خلصت|أكملت|اكملت|انهيت|تمت|تم)\s+(.+)/);
    return { type: 'complete_task', targetQuery: (m?.[1] || '').trim() };
  }

  // 13. Delete task
  if (/^(?:احذف|امسح|الغي|ألغِ|شيل)\s+(.+)/.test(norm)) {
    const m = rawText.trim().match(/^(?:احذف|امسح|الغي|ألغِ|الغ|شيل)\s+(.+)/);
    return { type: 'delete_task', targetQuery: (m?.[1] || '').trim() };
  }

  // 14. Postpone / Move task
  if (/^(?:اجل|اخر|خل|انقل|غير\s+وقت)/.test(norm)) {
    let scope: 'this' | 'following' | 'all' | undefined;
    if (/بس هذي المره|هذا الموعد فقط|هذه المره فقط/.test(norm)) scope = 'this';
    else if (/هذا وما بعده|وكل القادم|السلسله/.test(norm)) scope = 'following';

    const dur = parseDurationMinutes(norm);
    const timeRes = parseTimeFromNorm(norm);
    const dateRes = parseDateFromNorm(norm, nowDt);

    if (timeRes.ambiguity === 'bare_7_to_11') {
      return {
        type: 'ambiguous',
        reason: 'bare_7_to_11',
        question: `هل تقصد الساعة ${timeRes.bareHour} صباحًا أم مساءً؟`,
        options: [
          { label: `${timeRes.bareHour} صباحًا`, value: `${rawText} صباحًا` },
          { label: `${timeRes.bareHour} مساءً`, value: `${rawText} مساءً` },
        ],
        originalText: rawText,
      };
    }

    const targetQuery = rawText
      .replace(/^(?:أج[\u064B-\u065F]*لها|اجلها|أج[\u064B-\u065F]*له|اجله|أج[\u064B-\u065F]*ل|اجل|أخ[\u064B-\u065F]*رها|اخرها|أخ[\u064B-\u065F]*ره|اخره|أخ[\u064B-\u065F]*ر|اخر|خل[\u064B-\u065F]*ها|خلها|خل[\u064B-\u065F]*ه|خله|خل[\u064B-\u065F]*|انقلها|انقله|انقل|غي[\u064B-\u065F]*ر\s+وقت)\s*/i, '')
      .replace(/(?:بس هذي المرة|بس هذي المره|هذا الموعد فقط|هذا وما بعده)/g, '')
      .replace(/(?:لمدة\s+)?(?:ساعة ونص|ساعتين|نص ساعة|نصف ساعة|ربع ساعة|ثلث ساعة|ساعة|[\d٠-٩]+\s*(?:دقيقة|دقائق|ساعة|ساعات))/g, '')
      .replace(/(?:إلى|الى|لـ)?\s*(?:الساعة|الساعه)\s*[\d٠-٩]+(?::[\d٠-٩]{2})?(?:\s*(?:صباحًا|صباحا|مساءً|مساء|ص|م))?/g, '')
      .replace(new RegExp(`${AR_BOUNDARY_L}(?:اليوم|بكرة|بكره|غدًا|غدا)${AR_BOUNDARY_R}`, 'g'), '')
      .trim();

    return {
      type: 'update_task',
      targetQuery,
      deltaMin: dur ?? undefined,
      newTime: timeRes.time ?? undefined,
      newDate: dateRes.matchedPhrase ? dateRes.date : undefined,
      scope,
    };
  }

  // 15. Create task or appointment
  const dateInfo = parseDateFromNorm(norm, nowDt);
  if (dateInfo.earlyMorningTomorrowAmbiguity) {
    const todayLabel = nowDt.toFormat('yyyy-MM-dd');
    const nextLabel = addDaysIso(todayLabel, 1);
    return {
      type: 'ambiguous',
      reason: 'early_morning_tomorrow',
      question: 'الساعة الآن بعد منتصف الليل، أي يوم تقصد بـ«بكرة»؟',
      options: [
        { label: `بعد النوم (${todayLabel})`, value: rawText.replace(/بكر[ةه]|غدًا|غدا|باكر/g, `يوم ${todayLabel}`) },
        { label: `غدًا (${nextLabel})`, value: rawText.replace(/بكر[ةه]|غدًا|غدا|باكر/g, `يوم ${nextLabel}`) },
      ],
      originalText: rawText,
    };
  }

  const explicitIso = norm.match(/يوم\s+(\d{4}-\d{2}-\d{2})/);
  const finalDate = explicitIso ? explicitIso[1] : dateInfo.date;

  const timeInfo = parseTimeFromNorm(norm);
  if (timeInfo.ambiguity === 'after_asr_no_hour') {
    return {
      type: 'ambiguous',
      reason: 'after_asr_no_hour',
      question: 'أي ساعة تقصد بعد العصر؟',
      options: [
        { label: '4:00 م', value: `${rawText} الساعة 4 مساءً` },
        { label: '4:30 م', value: `${rawText} الساعة 4:30 مساءً` },
        { label: '5:00 م', value: `${rawText} الساعة 5 مساءً` },
      ],
      originalText: rawText,
    };
  }
  if (timeInfo.ambiguity === 'fajr_no_hour') {
    return {
      type: 'ambiguous',
      reason: 'fajr_no_hour',
      question: 'أي ساعة تقصد الفجر؟',
      options: [
        { label: '4:30 ص', value: `${rawText} الساعة 4:30 صباحًا` },
        { label: '5:00 ص', value: `${rawText} الساعة 5 صباحًا` },
        { label: '5:30 ص', value: `${rawText} الساعة 5:30 صباحًا` },
      ],
      originalText: rawText,
    };
  }
  if (timeInfo.ambiguity === 'bare_7_to_11') {
    return {
      type: 'ambiguous',
      reason: 'bare_7_to_11',
      question: `هل تقصد الساعة ${timeInfo.bareHour} صباحًا أم مساءً؟`,
      options: [
        { label: `${timeInfo.bareHour} صباحًا`, value: `${rawText} صباحًا` },
        { label: `${timeInfo.bareHour} مساءً`, value: `${rawText} مساءً` },
      ],
      originalText: rawText,
    };
  }

  const rec = parseRecurrence(norm);
  let anchoredDate = finalDate;
  if (rec.rrule && rec.weekdays.length > 0 && !dateInfo.matchedPhrase && !explicitIso) {
    anchoredDate = nextWeekdayIso(nowDt.toISODate()!, rec.weekdays[0], false);
  }

  const normWithoutReminder = norm.replace(/[,،]?\s*و?(?:اتصل علي|اتصل بي|كلمني|ذكرني|نبهني|مكالمه).*$/, '');
  const durationMin = parseDurationMinutes(normWithoutReminder) ?? (timeInfo.time ? 60 : 30);
  const reminder = parseReminder(norm);

  const looksLikeCreate =
    dateInfo.matchedPhrase ||
    explicitIso !== null ||
    timeInfo.time !== null ||
    rec.rrule !== null ||
    reminder.type !== 'none' ||
    /^(?:عندي|اضف|سجل|انشئ|مهمه|موعد|اجتماع)/.test(norm);

  if (!looksLikeCreate) {
    return { type: 'unknown' };
  }

  const title = cleanTitle(rawText.replace(/يوم\s+\d{4}-\d{2}-\d{2}/g, ''));
  return {
    type: 'create_task',
    title,
    kind: timeInfo.time ? 'appointment' : 'flexible',
    date: anchoredDate,
    startTime: timeInfo.time,
    durationMin,
    rrule: rec.rrule,
    reminder,
    assumedPm: timeInfo.assumedPm,
  };
}
