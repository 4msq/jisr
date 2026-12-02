import type { AssistantCard, AssistantToolStep } from '@jisr/shared';
import { executePcTool, getToolArabicLabel, type PcToolContext } from './pcTools.js';

export interface FastPathResult {
  text: string;
  steps: AssistantToolStep[];
  cards: AssistantCard[];
  model: string;
}

interface FastPathMatch {
  tool: string;
  args: Record<string, unknown>;
  readOnly: boolean;
  formatReply: (res: Record<string, unknown>) => string;
}

const COMPOUND_CONNECTORS = /\s+(?:ثم|وبعدين|وبعدها|وكمان|وايضا|وأيضًا|وابحث|واكتب|وارسل|وأرسل|وشوف|وافحص|and\s+then)\b/i;

function normalizeQuick(raw: string): string {
  return raw
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[؟?!.,،؛]+/g, ' ')
    .replace(/^(?:يا\s*جسر|جسر|لو\s*سمحت|ممكن|بالله)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseArabicOrLatinNumber(str: string): number | null {
  const mapped = str.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const m = mapped.match(/\d+/);
  return m ? Number(m[0]) : null;
}

export function matchInstantFastPath(rawText: string, tz: string): FastPathMatch | null {
  const cleaned = normalizeQuick(rawText);
  if (!cleaned || cleaned.length > 56) return null;
  // Never hijack multi-step/compound instructions — let the full Gemini agent handle them intelligently
  if (COMPOUND_CONNECTORS.test(cleaned)) return null;

  // 1. Time / Date queries (~1ms!)
  if (
    /^(?:كم الساعه|الساعه كم|وش الوقت|الوقت الان|الوقت الحين|تاريخ اليوم|وش التاريخ|اليوم كم بالهجري|التاريخ الهجري|what time is it|current time)$/i.test(
      cleaned
    )
  ) {
    return {
      tool: 'get_current_time',
      args: { timezone: tz },
      readOnly: true,
      formatReply: (r) => String(r.spokenSummaryAr || `الساعة الآن ${String(r.time12Ar || r.time24 || '')}.`),
    };
  }

  // 2. Daily Briefing (~20ms!)
  if (/^(?:موجز اليوم|الموجز الصباحي|ملخص اليوم|عطني موجز اليوم|موجزي اليومي|daily briefing)$/i.test(cleaned)) {
    return {
      tool: 'get_daily_briefing',
      args: { tz },
      readOnly: true,
      formatReply: (r) => String(r.spokenSummaryAr || 'تم تجهيز موجز اليوم.'),
    };
  }

  // 3. PC System Status (~25ms!)
  if (
    /^(?:حاله الكمبيوتر|حاله الجهاز|استهلاك المعالج|كم استهلاك المعالج|كم الرام|استهلاك الرام|معلومات الكمبيوتر|معلومات الجهاز|pc status|sys info)$/i.test(
      cleaned
    )
  ) {
    return {
      tool: 'sys_info',
      args: {},
      readOnly: true,
      formatReply: (r) => {
        const cpu = typeof r.cpuPct === 'number' ? `${r.cpuPct}%` : '—';
        const ram = typeof r.ramPct === 'number' ? `${r.ramPct}%` : '—';
        return `حالة الكمبيوتر الآن: المعالج ${cpu} · الذاكرة (RAM) ${ram}.`;
      },
    };
  }

  // 4. Jarvis / Jisr Scenes (Work, Gaming, Away, Sleep)
  const sceneMatch = cleaned.match(/^(?:شغل |فعل |ابدا )?وضع (الشغل|العمل|اللعب|الالعاب|الخروج|الطلعه|النوم)$/);
  if (sceneMatch) {
    const word = sceneMatch[1];
    const sceneQuery =
      word === 'الشغل' || word === 'العمل'
        ? 'work'
        : word === 'اللعب' || word === 'الالعاب'
          ? 'gaming'
          : word === 'النوم'
            ? 'sleep'
            : 'away';
    return {
      tool: 'run_scene',
      args: { scene: sceneQuery },
      readOnly: false,
      formatReply: (r) => `تم تشغيل «${String(r.sceneName || 'الوضع الذكي')}» بنجاح.`,
    };
  }

  // 5. Jisr HUD Show / Hide
  if (/^(?:اظهر|افتح|طلع|وري|شغل)\s+لوحه\s+(?:جسر|جارفيس)$/.test(cleaned)) {
    return {
      tool: 'toggle_jarvis_hud',
      args: { visible: true },
      readOnly: false,
      formatReply: () => 'تم إظهار لوحة جسر على الشاشة.',
    };
  }
  if (/^(?:اخفي|قفل|اقفل|سكر|اغلق)\s+لوحه\s+(?:جسر|جارفيس)$/.test(cleaned)) {
    return {
      tool: 'toggle_jarvis_hud',
      args: { visible: false },
      readOnly: false,
      formatReply: () => 'تم إخفاء لوحة جسر.',
    };
  }

  // 6. Volume / Mute controls
  if (/^(?:اكتم الصوت|كتم الصوت|كتم|mute)$/.test(cleaned)) {
    return {
      tool: 'volume_control',
      args: { action: 'mute' },
      readOnly: false,
      formatReply: () => 'تم كتم صوت الكمبيوتر.',
    };
  }
  if (/^(?:فك الكتم|الغاء الكتم|الغي الكتم|شغل الصوت|unmute)$/.test(cleaned)) {
    return {
      tool: 'volume_control',
      args: { action: 'unmute' },
      readOnly: false,
      formatReply: () => 'تم إلغاء كتم الصوت.',
    };
  }
  if (/^(?:ارفع الصوت|علي الصوت|زيد الصوت|volume up)$/.test(cleaned)) {
    return {
      tool: 'volume_control',
      args: { action: 'up' },
      readOnly: false,
      formatReply: () => 'تم رفع مستوى الصوت.',
    };
  }
  if (/^(?:وطي الصوت|نزل الصوت|خفف الصوت|قصر الصوت|volume down)$/.test(cleaned)) {
    return {
      tool: 'volume_control',
      args: { action: 'down' },
      readOnly: false,
      formatReply: () => 'تم خفض مستوى الصوت.',
    };
  }
  if (/^(?:خل|حط|اضبط|اجعل)?\s*الصوت\s+(?:على\s+)?[\d٠-٩]+%?$/.test(cleaned)) {
    const level = parseArabicOrLatinNumber(cleaned);
    if (level !== null && level >= 0 && level <= 100) {
      return {
        tool: 'volume_control',
        args: { action: 'set', level },
        readOnly: false,
        formatReply: () => `تم ضبط مستوى الصوت على ${level}%.`,
      };
    }
  }

  // 7. Brightness controls
  if (/^(?:خل|حط|اضبط|اجعل)?\s*(?:السطوع|اضاءه الشاشه)\s+(?:على\s+)?[\d٠-٩]+%?$/.test(cleaned)) {
    const level = parseArabicOrLatinNumber(cleaned);
    if (level !== null && level >= 0 && level <= 100) {
      return {
        tool: 'system_quick_toggle',
        args: { action: 'set_brightness', value: level },
        readOnly: false,
        formatReply: () => `تم ضبط سطوع الشاشة على ${level}%.`,
      };
    }
  }

  // 8. Windows Dark / Light Theme
  if (/^(?:فعل |شغل |حول لل)?(?:الوضع الداكن|الوضع الليلي|الثيم الداكن|دارك مود)$/.test(cleaned)) {
    return {
      tool: 'system_quick_toggle',
      args: { action: 'set_theme_dark' },
      readOnly: false,
      formatReply: () => 'تم تفعيل الوضع الداكن في Windows.',
    };
  }
  if (/^(?:فعل |شغل |حول لل)?(?:الوضع الفاتح|الوضع النهاري|الثيم الفاتح|لايت مود)$/.test(cleaned)) {
    return {
      tool: 'system_quick_toggle',
      args: { action: 'set_theme_light' },
      readOnly: false,
      formatReply: () => 'تم تفعيل الوضع الفاتح في Windows.',
    };
  }

  // 9. Media playback
  if (/^(?:وقف الفيديو|وقف الموسيقى|ايقاف مؤقت|كمل التشغيل|pause|play pause)$/.test(cleaned)) {
    return {
      tool: 'media_control',
      args: { action: 'play_pause' },
      readOnly: false,
      formatReply: () => 'تم تبديل التشغيل / الإيقاف المؤقت.',
    };
  }
  if (/^(?:المقطع التالي|الاغنيه التاليه|التالي|next track)$/.test(cleaned)) {
    return {
      tool: 'media_control',
      args: { action: 'next' },
      readOnly: false,
      formatReply: () => 'تم الانتقال للمقطع التالي.',
    };
  }
  if (/^(?:المقطع السابق|الاغنيه السابقه|السابق|previous track)$/.test(cleaned)) {
    return {
      tool: 'media_control',
      args: { action: 'prev' },
      readOnly: false,
      formatReply: () => 'تم الرجوع للمقطع السابق.',
    };
  }

  // 10. Lock screen
  if (/^(?:قفل الشاشه|اقفل الشاشه|قفل الكمبيوتر|اقفل الكمبيوتر|lock pc|lock screen)$/.test(cleaned)) {
    return {
      tool: 'power_action',
      args: { action: 'lock' },
      readOnly: false,
      formatReply: () => 'تم قفل شاشة الكمبيوتر فورًا.',
    };
  }

  // 11. Instant Known App / Site Launch
  const openMap: Record<string, { tool: 'launch_app' | 'open_url'; args: Record<string, unknown>; label: string }> = {
    كروم: { tool: 'launch_app', args: { app: 'chrome' }, label: 'Google Chrome' },
    'جوجل كروم': { tool: 'launch_app', args: { app: 'chrome' }, label: 'Google Chrome' },
    chrome: { tool: 'launch_app', args: { app: 'chrome' }, label: 'Google Chrome' },
    ايدج: { tool: 'launch_app', args: { app: 'edge' }, label: 'Microsoft Edge' },
    المفكره: { tool: 'launch_app', args: { app: 'notepad' }, label: 'المفكرة' },
    notepad: { tool: 'launch_app', args: { app: 'notepad' }, label: 'المفكرة' },
    الحاسبه: { tool: 'launch_app', args: { app: 'calc' }, label: 'الحاسبة' },
    'الاله الحاسبه': { tool: 'launch_app', args: { app: 'calc' }, label: 'الحاسبة' },
    'في اس كود': { tool: 'launch_app', args: { app: 'vscode' }, label: 'VS Code' },
    vscode: { tool: 'launch_app', args: { app: 'vscode' }, label: 'VS Code' },
    'مدير المهام': { tool: 'launch_app', args: { app: 'taskmgr' }, label: 'مدير المهام' },
    المستكشف: { tool: 'launch_app', args: { app: 'explorer' }, label: 'مستكشف الملفات' },
    الملفات: { tool: 'launch_app', args: { app: 'explorer' }, label: 'مستكشف الملفات' },
    ديسكورد: { tool: 'launch_app', args: { app: 'discord' }, label: 'Discord' },
    سبوتيفاي: { tool: 'launch_app', args: { app: 'spotify' }, label: 'Spotify' },
    واتساب: { tool: 'launch_app', args: { app: 'whatsapp' }, label: 'WhatsApp' },
    يوتيوب: { tool: 'open_url', args: { url: 'https://www.youtube.com' }, label: 'يوتيوب' },
    youtube: { tool: 'open_url', args: { url: 'https://www.youtube.com' }, label: 'YouTube' },
    جوجل: { tool: 'open_url', args: { url: 'https://www.google.com' }, label: 'جوجل' },
    تويتر: { tool: 'open_url', args: { url: 'https://x.com' }, label: 'X (تويتر)' },
  };
  const openMatch = cleaned.match(/^(?:افتح|شغل|open)\s+(.+)$/i);
  if (openMatch) {
    const target = openMatch[1].trim().toLowerCase();
    const hit = openMap[target];
    if (hit) {
      return {
        tool: hit.tool,
        args: hit.args,
        readOnly: false,
        formatReply: () => `تم فتح ${hit.label} فورًا.`,
      };
    }
  }

  return null;
}

export async function tryInstantFastPath(params: {
  ctx: PcToolContext;
  userText: string;
  tz: string;
  viewOnly?: boolean;
}): Promise<FastPathResult | null> {
  const matched = matchInstantFastPath(params.userText, params.tz);
  if (!matched) return null;

  if (params.viewOnly && !matched.readOnly) {
    return {
      text: 'الجلسة الحالية في وضع «مشاهدة فقط». فعّل وضع التحكم أولًا للسماح بتنفيذ هذا الأمر.',
      steps: [],
      cards: [
        {
          kind: 'pc_action',
          title: 'يلزم تفعيل وضع التحكم',
          lines: ['تم إيقاف التنفيذ احترامًا لوضع «مشاهدة فقط».'],
          targetScope: 'windows',
          execStatus: 'needs_confirm',
          buttons: [{ label: 'تفعيل وضع التحكم', action: 'enable_control_mode' }],
        },
      ],
      model: 'jisr-instant-fastpath',
    };
  }

  const label = getToolArabicLabel(matched.tool, matched.args);
  const res = await executePcTool(params.ctx, matched.tool, { ...matched.args, tz: params.tz });
  if (!res.ok) {
    return null; // Let the full AI agent diagnose & recover intelligently!
  }

  const resultObj = (res.result && typeof res.result === 'object' ? (res.result as Record<string, unknown>) : {}) || {};
  return {
    text: matched.formatReply(resultObj),
    steps: [
      {
        tool: matched.tool,
        label,
        ok: true,
      },
    ],
    cards: [],
    model: 'jisr-instant-fastpath',
  };
}
