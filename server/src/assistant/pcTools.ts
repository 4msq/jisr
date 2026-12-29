import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import {
  expandTasksInRange,
  formatArabicDate,
  formatTime12Ar,
  type PcQuickCommand,
  type TaskRecord,
} from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import { newId } from '../crypto.js';
import { getUnrestrictedPcControl } from './aiConfig.js';
import { getCurrentTaskSeq, rowToTaskRecord, saveTaskDirect, type RawTaskRow } from '../routes/tasks.js';
import { getCurrentTimeInfo, getWeatherInfo, performWebSearch } from './webTools.js';
import { deleteAccountMemory, listAccountMemories, upsertAccountMemory } from '../routes/memories.js';
import { buildDailyBriefing } from '../routes/briefing.js';
import { executeJarvisScene, findSceneByQuery, listAccountScenes } from '../routes/scenes.js';
import { upsertGuardSettings } from '../routes/guard.js';
import { runBackgroundWebAgent } from './webAgent.js';
import { fetchRecentEmails, getMailConfig } from '../mail/mailClient.js';
import { approveAndSendEmailDraft, createEmailDraft } from '../routes/mail.js';
import { listLearnedKnowledge, saveExplicitLearnedSkill } from './learning.js';
import { dispatchFreeInteractiveCall } from '../calls/freeCallProvider.js';
import { startBackgroundMission } from './missionRunner.js';
import { savePersonaMode } from '../routes/triggers.js';
import { getBudgetOverviewForAccount, recordBudgetExpenseForAccount } from '../routes/budget.js';

export interface PcToolContext {
  hub: WsHub;
  db: Db;
  accountId: string;
  config: ServerConfig;
  directDesktopId?: string;
  onTasksChanged?: (accountId: string, taskIds?: string[]) => void;
}

export interface PcToolExecutionResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  needsConfirmation?: { summary: string; token: string };
}

export interface PendingToolConfirmation {
  token: string;
  accountId: string;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

const CONFIRM_TTL_MS = 2 * 60 * 1000;
const pendingConfirmations = new Map<string, PendingToolConfirmation>();

function pruneExpiredConfirmations() {
  const now = Date.now();
  for (const [tok, item] of pendingConfirmations.entries()) {
    if (item.expiresAt <= now) {
      pendingConfirmations.delete(tok);
    }
  }
}

export function getPendingConfirmation(token: string, accountId: string): PendingToolConfirmation | null {
  pruneExpiredConfirmations();
  const item = pendingConfirmations.get(token);
  if (!item || item.accountId !== accountId) return null;
  return item;
}

export function consumePendingConfirmation(token: string, accountId: string): PendingToolConfirmation | null {
  const item = getPendingConfirmation(token, accountId);
  if (!item) return null;
  pendingConfirmations.delete(token);
  return item;
}

const CRITICAL_PROCESSES = new Set([
  'csrss',
  'csrss.exe',
  'wininit',
  'wininit.exe',
  'winlogon',
  'winlogon.exe',
  'lsass',
  'lsass.exe',
  'services',
  'services.exe',
  'smss',
  'smss.exe',
  'svchost',
  'svchost.exe',
  'dwm',
  'dwm.exe',
  'system',
  'ntoskrnl',
  'ntoskrnl.exe',
  'explorer',
  'explorer.exe',
]);

function isInsideUserHomePath(rawPath: string): boolean {
  const p = rawPath.trim().replace(/\//g, '\\');
  if (!p) return false;
  if (/^~\\.+/.test(p) || /^%userprofile%\\.+/i.test(p) || /^\$env:userprofile\\.+/i.test(p)) {
    return true;
  }
  // Matches C:\Users\<username>\<something> (not C:\Users or C:\Users\<username> itself)
  return /^[a-z]:\\users\\[^\\]+\\.+/i.test(p);
}

function isProtectedSystemPath(rawPath: string): boolean {
  const p = rawPath.trim().replace(/\//g, '\\').toLowerCase();
  if (!p) return false;
  if (/^[a-z]:\\?$/.test(p) || p === '\\' || p === '/') return true;
  if (/^[a-z]:\\(windows|program files|program files \(x86\)|programdata|boot|recovery|perflogs|system volume information)(\\|$)/i.test(p)) {
    return true;
  }
  if (/^[a-z]:\\users\\?$/i.test(p)) return true;
  return false;
}

export function isDangerousAction(name: string, args: Record<string, unknown>): string | null {
  const unrestricted = getUnrestrictedPcControl();

  // Catastrophic disk-wipe guard always stays active so a misheard phrase can never wipe a drive
  if (name === 'run_shell') {
    const cmd = String(args.command || '').trim();
    const lower = cmd.toLowerCase();
    if (/\bdiskpart\b|\bformat-volume\b|\bclear-disk\b|\binitialize-disk\b|\bformat\s+[a-z]:/i.test(lower)) {
      return `تنفيذ أمر تهيئة/تعديل أقراص خطير: ${cmd.slice(0, 120)}`;
    }
    if (unrestricted) return null;
  } else if (unrestricted) {
    // Full autonomous PC authority enabled: execute all other commands directly without prompting
    return null;
  }

  if (name === 'power_action') {
    const action = String(args.action || '').toLowerCase();
    if (action === 'shutdown') return 'إيقاف تشغيل الكمبيوتر (Shutdown)';
    if (action === 'restart') return 'إعادة تشغيل الكمبيوتر (Restart)';
    return null;
  }

  if (name === 'process_kill') {
    const procName = String(args.name || '').trim().toLowerCase();
    const pid = typeof args.pid === 'number' ? args.pid : Number(args.pid);
    if (procName && CRITICAL_PROCESSES.has(procName)) {
      return `إنهاء عملية نظام حساسة (${args.name})`;
    }
    if (Number.isFinite(pid) && pid > 0 && pid <= 4) {
      return `إنهاء عملية نظام أساسية (PID ${pid})`;
    }
    return null;
  }

  if (name === 'file_op') {
    const op = String(args.op || '').toLowerCase();
    const src = String(args.src || '').trim();
    if (op === 'delete') {
      if (isProtectedSystemPath(src) || !isInsideUserHomePath(src)) {
        return `حذف مسار خارج مجلد المستخدم: ${src}`;
      }
    }
    if ((op === 'move' || op === 'rename') && isProtectedSystemPath(src)) {
      return `تعديل مسار نظام محمي: ${src}`;
    }
    return null;
  }

  if (name === 'run_shell') {
    const cmd = String(args.command || '').trim();
    const lower = cmd.toLowerCase();

    if (/\bdiskpart\b|\bformat-volume\b|\bclear-disk\b|\binitialize-disk\b|\bformat\s+[a-z]:/i.test(lower)) {
      return `تنفيذ أمر تهيئة/تعديل أقراص خطير: ${cmd.slice(0, 120)}`;
    }
    if (/\breg\s+delete\b/i.test(lower) || /\bremove-item(?:property)?\b.*\bhk(?:lm|cu|cr|u|cc):/i.test(lower)) {
      return `حذف مفاتيح من سجل النظام (Registry): ${cmd.slice(0, 120)}`;
    }
    if (
      /\bstop-computer\b|\brestart-computer\b|\blogoff\b/i.test(lower) ||
      /\bshutdown(?:\.exe)?\b[^\n]*(?:\/|-)(?:s|r|l|p|h)\b/i.test(lower)
    ) {
      return `إيقاف/إعادة تشغيل أو تسجيل الخروج من الكمبيوتر: ${cmd.slice(0, 120)}`;
    }
    if (/\bbcdedit\b|\bcipher\s+\/w/i.test(lower)) {
      return `أمر نظام حساس: ${cmd.slice(0, 120)}`;
    }
    const isRecursiveDelete =
      /\b(?:remove-item|rm|ri|del|erase|rmdir|rd)\b/i.test(lower) &&
      /(?:-recurse|-r\b|-rf\b|\/s\b|\/q\b)/i.test(lower);
    if (isRecursiveDelete) {
      const targetsSystem =
        /[a-z]:\\(?:windows|program files|programdata|users\\?["'\s]|["'\s]|$)/i.test(lower) ||
        /\s\/(?:\s|$|\*)/.test(lower) ||
        !/(?:users\\[^\\]+\\|~\\|%userprofile%\\|\$env:userprofile\\)/i.test(lower);
      if (targetsSystem) {
        return `حذف متكرر (Recursive Delete) لمسار حساس: ${cmd.slice(0, 120)}`;
      }
    }
    return null;
  }

  return null;
}

export function getToolArabicLabel(name: string, args: Record<string, unknown> = {}): string {
  switch (name) {
    case 'run_shell': {
      const cmd = String(args.command || '').trim();
      const short = cmd.length > 42 ? `${cmd.slice(0, 42)}…` : cmd;
      return short ? `تنفيذ أمر: ${short}` : 'تنفيذ أمر على الكمبيوتر';
    }
    case 'look_at_screen':
      return 'التقاط ورؤية شاشة الكمبيوتر';
    case 'type_text':
      return 'كتابة نص على الكمبيوتر';
    case 'key_combo':
      return `اختصار لوحة المفاتيح (${Array.isArray(args.keys) ? args.keys.join('+') : ''})`;
    case 'mouse_action':
      return `تحكم بالماوس (${String(args.action || 'click')})`;
    case 'list_dir':
      return `استعراض مجلد: ${String(args.path || '')}`;
    case 'read_text_file':
      return `قراءة ملف: ${String(args.path || '')}`;
    case 'write_text_file':
      return `كتابة ملف: ${String(args.path || '')}`;
    case 'file_op':
      return `عملية ملف (${String(args.op || '')})`;
    case 'window_list':
      return 'قائمة النوافذ المفتوحة';
    case 'window_focus':
      return `إظهار نافذة: ${String(args.titleContains || '')}`;
    case 'window_action':
      return `تحكم بنافذة: ${String(args.titleContains || '')}`;
    case 'process_list':
      return 'قائمة البرامج والعمليات';
    case 'process_kill':
      return `إغلاق برنامج: ${String(args.name || args.pid || '')}`;
    case 'volume_control':
      return 'التحكم بمستوى الصوت';
    case 'get_current_time':
      return 'التحقق من الوقت والتاريخ';
    case 'get_weather':
      return args.city ? `جلب طقس ${String(args.city)}` : 'جلب حالة الطقس';
    case 'ui_inspect':
      return args.windowTitle ? `فحص عناصر نافذة ${String(args.windowTitle)}` : 'فحص عناصر النافذة النشطة';
    case 'ui_click':
      return `النقر الدقيق على: ${String(args.elementName || '')}`;
    case 'open_url':
      return `فتح رابط في المتصفح: ${String(args.url || '')}`;
    case 'web_search':
      return `البحث عن: ${String(args.query || '')}`;
    case 'fetch_web_page':
      return `قراءة صفحة ويب`;
    case 'search_files':
      return `بحث عن ملف: ${String(args.query || '')}`;
    case 'launch_app':
      return `فتح تطبيق: ${String(args.app || '')}`;
    case 'open_file':
      return `فتح ملف: ${String(args.query || '')}`;
    case 'send_file_to_phone':
      return `إرسال ملف للجوال: ${String(args.query || 'ملف')}`;
    case 'request_file_from_phone':
      return args.query ? `استلام ملف من الجوال: ${String(args.query)}` : 'استلام ملف من الجوال للكمبيوتر';
    case 'end_voice_call':
      return 'إنهاء المكالمة والعودة للاستماع';
    case 'remember_fact':
      return 'حفظ معلومة في الذاكرة الدائمة';
    case 'forget_fact':
      return 'حذف معلومة من الذاكرة';
    case 'list_memories':
      return 'استعراض الذاكرة الشخصية';
    case 'search_file_content':
      return `بحث داخل محتوى الملفات: ${String(args.query || '')}`;
    case 'get_daily_briefing':
      return 'تجهيز الموجز اليومي الذكي';
    case 'iphone_call_contact':
      return `الاتصال بـ ${String(args.contactName || args.phoneNumber || 'جهة اتصال')}`;
    case 'run_scene':
      return `تفعيل الوضع الذكي: ${String(args.scene || '')}`;
    case 'list_scenes':
      return 'عرض الأوضاع الذكية';
    case 'web_agent_research':
      return `بحث وقراءة ذكية بالخلفية: ${String(args.query || args.targetUrl || '')}`;
    case 'set_guard_mode':
      return args.armed ? 'تفعيل وضع الحماية والمراقبة' : 'إيقاف وضع الحماية';
    case 'capture_guard_photo':
      return 'التقاط صورة فورية من كاميرا الكمبيوتر';
    case 'toggle_jarvis_hud':
      return args.visible === false ? 'إخفاء لوحة جسر' : 'إظهار لوحة جسر الشفافة';
    case 'fetch_inbox_summary':
      return 'قراءة وتلخيص البريد الإلكتروني';
    case 'draft_email_reply':
      return `تجهيز مسودة بريد إلى ${String(args.to || '')}`;
    case 'send_email_draft':
      return 'إرسال مسودة البريد المعتمدة';
    case 'find_free_slots':
      return 'البحث عن الأوقات المتاحة في الجدول';
    case 'control_jisr_app':
      return `التحكم الذاتي في برنامج جسر (${String(args.target || 'app')})`;
    case 'get_pc_context':
      return 'قراءة الحالة الكاملة للكمبيوتر والنوافذ';
    case 'system_quick_toggle':
      return `تبديل إعداد النظام (${String(args.action || '')})`;
    case 'grep_files':
      return `بحث عميق في الكود والنصوص: ${String(args.query || '')}`;
    case 'run_batch_actions':
      return 'تنفيذ سلسلة أوامر مجمّعة على الكمبيوتر';
    case 'schedule_pc_timer':
      return `مؤقت ذكي على الكمبيوتر (${String(args.action || '')})`;
    case 'save_learned_skill':
      return `تعلّم مهارة جديدة: ${String(args.triggerPhrase || '')}`;
    case 'list_learned_knowledge':
      return 'عرض ما تعلّمه جسر عنك وعن كمبيوترك';
    case 'call_me_now':
      return `الاتصال بجوال المستخدم: ${String(args.topic || 'تنبيه من جسر')}`;
    case 'highlight_on_screen':
      return `التأشير على شاشة الكمبيوتر: ${String(args.label || 'العنصر المطلوب')}`;
    case 'start_background_mission':
      return `إطلاق مهمة خلفية مستقلة: ${String(args.goal || '').slice(0, 50)}`;
    case 'set_persona_mode':
      return `تغيير وضع شخصية جسر إلى ${args.mode === 'pilot' ? 'الطيار السريع' : args.mode === 'engineer' ? 'المهندس الخبير' : 'المتوازن'}`;
    case 'media_control':
      return 'التحكم بالوسائط';
    case 'clipboard_get':
      return 'قراءة الحافظة';
    case 'clipboard_set':
      return 'نسخ نص إلى الحافظة';
    case 'sys_info':
      return 'فحص حالة وموارد الكمبيوتر';
    case 'power_action':
      return `إجراء الطاقة (${String(args.action || '')})`;
    case 'create_task':
      return `إضافة مهمة: ${String(args.title || '')}`;
    case 'get_agenda':
      return `عرض جدول يوم ${String(args.date || '')}`;
    case 'set_calls_enabled':
      return args.enabled ? 'تفعيل المكالمات التذكيرية' : 'تعطيل المكالمات التذكيرية';
    case 'open_desktop_screen':
      return 'فتح بث شاشة الكمبيوتر';
    default:
      return name;
  }
}

export const PC_TOOL_DECLARATIONS: Array<{ name: string; description: string; parameters: object }> = [
  {
    name: 'get_current_time',
    description:
      'Get the exact current local time, Hijri date, Gregorian date, and day of week. ALWAYS use this to answer time/date questions directly — NEVER open a browser.',
    parameters: {
      type: 'OBJECT',
      properties: {
        timezone: { type: 'STRING', description: 'Optional IANA timezone (default Asia/Riyadh)' },
      },
    },
  },
  {
    name: 'get_weather',
    description:
      'Get real-time live weather (temperature, feels-like, humidity, wind, condition, and 3-day forecast) for any city. ALWAYS use this to answer weather questions directly — NEVER open a browser.',
    parameters: {
      type: 'OBJECT',
      properties: {
        city: { type: 'STRING', description: 'City name in Arabic or English (e.g. الرياض، جدة، الدمام، دبي). Leave empty for current location.' },
      },
    },
  },
  {
    name: 'run_shell',
    description:
      'Execute a PowerShell or CMD command directly on the user Windows 11 PC and return stdout, stderr, and exitCode. Use this for anything on Windows: installing/running programs, searching files, git, Python/Node scripts, system settings, automation, checking Wi-Fi/battery/disks, opening apps with arguments, etc.',
    parameters: {
      type: 'OBJECT',
      properties: {
        shell: {
          type: 'STRING',
          enum: ['powershell', 'cmd'],
          description: 'Shell to use (default powershell)',
        },
        command: { type: 'STRING', description: 'The PowerShell or CMD command to execute' },
        cwd: { type: 'STRING', description: 'Optional working directory path' },
        timeoutMs: { type: 'INTEGER', description: 'Optional timeout in milliseconds (default 60000, max 120000)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'look_at_screen',
    description:
      'Capture a live 1280x720 screenshot of the user Windows 11 PC screen along with active window title and physical screen dimensions so you can visually verify what is displayed before clicking or acting.',
    parameters: {
      type: 'OBJECT',
      properties: {
        monitorNumber: { type: 'INTEGER', description: 'Optional 1-based monitor number (defaults to primary screen 1)' },
      },
    },
  },
  {
    name: 'ui_inspect',
    description:
      'Inspect interactive UI Automation elements (buttons, text inputs, tabs, menus, links) of the active or named Windows window, returning exact element names and clickable coordinates. ALWAYS prefer ui_inspect + ui_click over guessing pixel coordinates.',
    parameters: {
      type: 'OBJECT',
      properties: {
        windowTitle: { type: 'STRING', description: 'Optional window title or app name substring (defaults to currently focused window)' },
        maxElements: { type: 'INTEGER', description: 'Optional max elements to return (default 35)' },
      },
    },
  },
  {
    name: 'ui_click',
    description:
      'Surgically click or focus a named UI element (button, input box, tab, menu item) inside a Windows application using Windows UI Automation — 100% accurate with zero coordinate guessing.',
    parameters: {
      type: 'OBJECT',
      properties: {
        elementName: { type: 'STRING', description: 'Visible name or AutomationId substring of the button/input/element to click' },
        windowTitle: { type: 'STRING', description: 'Optional window title or app name (e.g. Chrome, Notepad, Settings) to focus first' },
        action: { type: 'STRING', enum: ['click', 'double_click', 'right_click', 'focus'], description: 'Default click' },
      },
      required: ['elementName'],
    },
  },
  {
    name: 'type_text',
    description:
      'Type Unicode text (Arabic & English) accurately into a window on the Windows PC. Pass targetWindow to automatically focus the exact target window first so text NEVER goes to the wrong window.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'Text to type' },
        targetWindow: { type: 'STRING', description: 'Optional window title or app name (e.g. notepad, chrome, whatsapp) to focus before typing' },
        pressEnter: { type: 'BOOLEAN', description: 'If true, press Enter immediately after typing' },
      },
      required: ['text'],
    },
  },
  {
    name: 'key_combo',
    description:
      'Press a keyboard shortcut or key combination on the Windows PC, e.g. ["ctrl","c"], ["ctrl","l"], ["win","d"], ["alt","f4"], ["enter"], ["ctrl","shift","esc"]. Pass targetWindow when targeting a specific app.',
    parameters: {
      type: 'OBJECT',
      properties: {
        keys: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Array of key names such as ctrl, alt, shift, win, enter, esc, tab, space, backspace, up, down, left, right, f1-f12, a-z, 0-9',
        },
        targetWindow: { type: 'STRING', description: 'Optional window title or app name to focus before pressing the shortcut' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'mouse_action',
    description:
      'Move, click, double-click, right-click, or scroll the mouse cursor on the Windows PC screen. Coordinates from look_at_screen (1280x720) are automatically scaled to physical monitor pixels when coordSpace is "screenshot" (default).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['move', 'click', 'double_click', 'right_click', 'scroll'] },
        x: { type: 'INTEGER', description: 'X coordinate (0..1280 in screenshot space, or physical pixels when coordSpace="physical")' },
        y: { type: 'INTEGER', description: 'Y coordinate (0..720 in screenshot space, or physical pixels when coordSpace="physical")' },
        monitor: { type: 'INTEGER', description: 'Optional 1-based monitor number (defaults to primary monitor 1)' },
        coordSpace: { type: 'STRING', enum: ['screenshot', 'physical', 'normalized'], description: 'Default "screenshot" (1280x720 scaled cleanly to physical monitor pixels)' },
        delta: { type: 'INTEGER', description: 'Scroll delta (positive up, negative down, e.g. -360)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'list_dir',
    description: 'List files and subdirectories inside a folder path on the Windows PC (supports ~ or %USERPROFILE%).',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Directory path on Windows, e.g. C:\\Users\\...\\Desktop or ~\\Downloads' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_text_file',
    description: 'Read UTF-8 text content of a file on the Windows PC.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Full or ~ file path on Windows' },
        maxBytes: { type: 'INTEGER', description: 'Maximum bytes to read (default 16384)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_text_file',
    description: 'Create, overwrite, or append text to a file on the Windows PC (creates parent directories automatically).',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', description: 'Full or ~ file path on Windows' },
        content: { type: 'STRING', description: 'Text content to write' },
        append: { type: 'BOOLEAN', description: 'If true, append to existing file instead of overwriting' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'file_op',
    description: 'Perform file operations on the Windows PC: copy, move, delete (moves safely to Recycle Bin), mkdir, or rename.',
    parameters: {
      type: 'OBJECT',
      properties: {
        op: { type: 'STRING', enum: ['copy', 'move', 'delete', 'mkdir', 'rename'] },
        src: { type: 'STRING', description: 'Source file or folder path' },
        dest: { type: 'STRING', description: 'Destination path (required for copy, move, rename)' },
      },
      required: ['op', 'src'],
    },
  },
  {
    name: 'window_list',
    description: 'List all currently open visible windows on the Windows PC with their process names, PIDs, and titles.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'window_focus',
    description: 'Bring a visible window whose title contains titleContains to the foreground on the Windows PC.',
    parameters: {
      type: 'OBJECT',
      properties: {
        titleContains: { type: 'STRING', description: 'Substring of the window title or process name' },
      },
      required: ['titleContains'],
    },
  },
  {
    name: 'window_action',
    description: 'Minimize, maximize, or close an open window matching titleContains on the Windows PC.',
    parameters: {
      type: 'OBJECT',
      properties: {
        titleContains: { type: 'STRING', description: 'Substring of the window title or process name' },
        action: { type: 'STRING', enum: ['minimize', 'maximize', 'close'] },
      },
      required: ['titleContains', 'action'],
    },
  },
  {
    name: 'process_list',
    description: 'List running processes on the Windows PC sorted by memory usage.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'process_kill',
    description: 'Terminate a running process on the Windows PC by process name or PID.',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Process name (e.g. notepad or chrome.exe)' },
        pid: { type: 'INTEGER', description: 'Process ID' },
      },
    },
  },
  {
    name: 'volume_control',
    description: 'Control master audio volume on the Windows PC: set exact percentage (0-100), up, down, mute, or unmute.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['set', 'up', 'down', 'mute', 'unmute'] },
        level: { type: 'INTEGER', description: 'Target volume percentage 0..100 when action is "set"' },
      },
      required: ['action'],
    },
  },
  {
    name: 'open_url',
    description:
      'Open a website URL in the PC browser. ONLY call this when the user EXPLICITLY asks to open a browser, website, YouTube video, or web page on screen (e.g. "افتح موقع...", "افتح يوتيوب", "افتح المتصفح"). NEVER call open_url to answer factual questions, weather, time, or web searches.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: { type: 'STRING', description: 'HTTP or HTTPS URL to open on the user PC screen' },
      },
      required: ['url'],
    },
  },
  {
    name: 'web_search',
    description:
      'Search the internet silently in the background and return instant answers, Wikipedia summaries, and top web snippets directly to YOU so you can answer the user out loud or in text WITHOUT opening any browser window.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Search query text in Arabic or English' },
        maxResults: { type: 'INTEGER', description: 'Maximum search hits (default 5)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'fetch_web_page',
    description:
      'Fetch and read the text content of any public webpage URL directly so you can summarize or answer questions about it out loud.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: { type: 'STRING', description: 'HTTP or HTTPS URL to read' },
      },
      required: ['url'],
    },
  },
  {
    name: 'search_files',
    description:
      'Search for files or folders by name anywhere on the Windows PC (Desktop, Documents, Downloads, Pictures, Videos, or a custom rootPath).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Filename or partial text to search for' },
        rootPath: { type: 'STRING', description: 'Optional starting directory (defaults to user profile folders)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'launch_app',
    description:
      'Launch any application on the Windows PC (e.g. chrome, edge, code, spotify, notepad, calc, explorer, settings, taskmgr, mspaint, winword, excel, discord, whatsapp, or full exe path).',
    parameters: {
      type: 'OBJECT',
      properties: {
        app: { type: 'STRING', description: 'Application name, alias, or executable path' },
      },
      required: ['app'],
    },
  },
  {
    name: 'open_file',
    description: 'Open a file on the Windows PC by full path or by searching Desktop/Downloads/Documents by query.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Full file path or filename/search query' },
      },
      required: ['query'],
    },
  },
  {
    name: 'media_control',
    description: 'Control media playback on the Windows PC (play_pause, next, prev, vol_up, vol_down, vol_mute).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['play_pause', 'next', 'prev', 'vol_up', 'vol_down', 'vol_mute'] },
      },
      required: ['action'],
    },
  },
  {
    name: 'clipboard_get',
    description: 'Read current text from the Windows PC clipboard.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'clipboard_set',
    description: 'Copy text into the Windows PC clipboard.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'Text to copy into clipboard' },
      },
      required: ['text'],
    },
  },
  {
    name: 'sys_info',
    description: 'Get live Windows PC system status: CPU%, RAM, free disk space, uptime, monitor count, top processes.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'power_action',
    description: 'Perform a power action on the Windows PC: lock, sleep, shutdown, restart, monitors_off, or cancel_shutdown.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['lock', 'sleep', 'shutdown', 'restart', 'monitors_off', 'cancel_shutdown'] },
      },
      required: ['action'],
    },
  },
  {
    name: 'create_task',
    description:
      'Create an appointment, reminder, or flexible task in the Jisr app calendar/tasks. IMPORTANT: Whenever the user asks to be called or asks for a reminder with a call (e.g. «ذكّرني الساعة X», «سو لي تذكير وفعّل الاتصال», «اتصل فيني الساعة X»), you MUST set reminderType="call" and reminderOffsetMin=0 (exact time) unless they explicitly requested N minutes before!',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Task or appointment title in Arabic or English' },
        kind: { type: 'STRING', enum: ['appointment', 'flexible'], description: 'appointment if it has a startTime, else flexible' },
        date: { type: 'STRING', description: 'YYYY-MM-DD date' },
        startTime: { type: 'STRING', description: 'Optional HH:mm 24-hour start time' },
        durationMin: { type: 'INTEGER', description: 'Duration in minutes (default 30)' },
        reminderType: {
          type: 'STRING',
          enum: ['none', 'notification', 'call'],
          description: 'Set to "call" whenever the user asks for a call reminder or to enable calling',
        },
        reminderOffsetMin: {
          type: 'INTEGER',
          description: 'Minutes before start to ring (default 0 = ring at exact startTime; only set > 0 if user explicitly asked e.g. 15 min before)',
        },
      },
      required: ['title', 'date'],
    },
  },
  {
    name: 'get_agenda',
    description: 'Get the user agenda (appointments and tasks) for a specific YYYY-MM-DD date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        date: { type: 'STRING', description: 'YYYY-MM-DD date' },
      },
      required: ['date'],
    },
  },
  {
    name: 'set_calls_enabled',
    description: 'Enable or disable automated reminder phone calls in the Jisr app.',
    parameters: {
      type: 'OBJECT',
      properties: {
        enabled: { type: 'BOOLEAN' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'open_desktop_screen',
    description: 'Provide a button/action to open the live remote desktop screen viewer on the user phone.',
    parameters: {
      type: 'OBJECT',
      properties: {
        screenNumber: { type: 'INTEGER', description: 'Optional 1-based monitor number' },
      },
    },
  },
  {
    name: 'send_file_to_phone',
    description:
      'Find a file on the user Windows PC (by exact path, filename/partial query, or keywords "latest", "latest_image", "latest_pdf", "latest_video") and immediately push/send it to the user paired iPhone so it downloads directly onto the phone.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description:
            'Full Windows path, filename or partial name (Arabic or English), OR "latest" / "latest_image" / "latest_pdf" / "latest_video"',
        },
        rootPath: {
          type: 'STRING',
          description: 'Optional starting directory on the PC (e.g. ~\\Desktop, ~\\Downloads, ~\\Documents, ~\\Pictures)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'request_file_from_phone',
    description:
      'Request or send a file/photo from the user iPhone to the Windows PC. If the requested file is already in the phone Jisr library it transfers automatically; otherwise opens an instant 1-tap photo/file picker on the user iPhone and saves the chosen file(s) directly to the PC.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Optional filename, description, or "latest" / "latest_image" if the user named a specific file on their phone',
        },
        destFolder: {
          type: 'STRING',
          description: 'Optional target folder on PC (default "Downloads\\من الجوال", or "Desktop", "Documents", "Pictures", or full path)',
        },
        openAfterSave: {
          type: 'BOOLEAN',
          description: 'If true, automatically open the received file on the PC after it finishes uploading',
        },
      },
    },
  },
  {
    name: 'end_voice_call',
    description:
      'End the active voice call immediately and return to hands-free standby mode waiting for the user to call "جسر" again. Call this whenever the user asks to hang up, close, end, or pause the call (e.g. "اقفل المكالمة", "قفل المكالمة", "أنهِ المكالمة", "وقف المكالمة", "خلاص شكرًا", "مع السلامة", "ارجع للاستماع", "نام").',
    parameters: {
      type: 'OBJECT',
      properties: {
        reason: { type: 'STRING', description: 'Optional brief reason for ending the call' },
      },
    },
  },
  {
    name: 'remember_fact',
    description:
      'Save a lasting personal preference, favorite folder, project name, contact, or habit into the user permanent long-term memory so you automatically remember it in all future conversations.',
    parameters: {
      type: 'OBJECT',
      properties: {
        content: { type: 'STRING', description: 'Concise Arabic or English fact/preference to remember permanently' },
        category: {
          type: 'STRING',
          enum: ['preference', 'project', 'folder', 'person', 'routine', 'general'],
          description: 'Category of the memory (default general)',
        },
        key: { type: 'STRING', description: 'Optional short stable key to update an existing memory cleanly' },
      },
      required: ['content'],
    },
  },
  {
    name: 'forget_fact',
    description: 'Delete a saved personal memory matching an id, key, or text query when the user asks you to forget something.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Memory id, key, or substring to forget' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_memories',
    description: 'List all saved personal long-term memories stored for the user.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'search_file_content',
    description:
      'Search INSIDE the actual text contents of PC files (.pdf, .docx, .txt, .md, .json, .csv, code files) across Desktop, Downloads, and Documents! Use this whenever the user looks for a file by what is WRITTEN inside it (e.g. company name, contract number, keyword inside a document), then optionally pass the found fullPath to send_file_to_phone or open_file.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Text phrase or keyword to search INSIDE file contents (Arabic or English)' },
        rootPath: { type: 'STRING', description: 'Optional specific folder path on PC to narrow search' },
        extensions: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional file extensions filter (e.g. [".pdf", ".docx"])',
        },
        maxResults: { type: 'INTEGER', description: 'Max matching files to return (default 8)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_daily_briefing',
    description:
      'Get the complete smart daily briefing: Hijri & Gregorian date, current time, live weather, today agenda/tasks, latest received files, and PC status & unread alerts.',
    parameters: {
      type: 'OBJECT',
      properties: {
        city: { type: 'STRING', description: 'Optional city for weather (defaults to user location/Riyadh)' },
      },
    },
  },
  {
    name: 'iphone_call_contact',
    description:
      'Place a real phone call from the user iPhone to a contact name in their iPhone Contacts or a specific phone number (e.g. "اتصل على أحمد", "دق على أمي", "كلم 0551234567"). Works seamlessly via iOS Shortcuts & Siri.',
    parameters: {
      type: 'OBJECT',
      properties: {
        contactName: {
          type: 'STRING',
          description: 'Exact contact name to search in iPhone Contacts (Arabic or English), without prepositions like بـ or على',
        },
        phoneNumber: {
          type: 'STRING',
          description: 'Optional direct phone number if the user dictated digits instead of a contact name',
        },
      },
    },
  },
  {
    name: 'run_scene',
    description:
      'Execute a smart multi-step Jarvis Scene / Routine on the PC by one phrase or name: e.g. "وضع الشغل" (work), "وضع اللعب" (gaming), "وضع الخروج" (away), "وضع النوم" (sleep), or any custom scene.',
    parameters: {
      type: 'OBJECT',
      properties: {
        scene: { type: 'STRING', description: 'Scene name or slug (e.g. work, gaming, away, sleep, وضع الشغل, وضع اللعب, وضع النوم)' },
      },
      required: ['scene'],
    },
  },
  {
    name: 'list_scenes',
    description: 'List all available Jarvis smart scenes / routines configured for the user.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'web_agent_research',
    description:
      'Autonomous headless background Web Agent: searches the web, opens & reads multiple real web pages silently in the background (ZERO visible browser popups!), extracts prices/structured JSON-LD offers/order status/comparisons, and returns a rich summary. Use for flight tickets, price comparisons, tracking pages, or deep research.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Research question, flight/price query, or comparison request' },
        targetUrl: { type: 'STRING', description: 'Optional specific webpage URL to inspect directly in the background' },
        maxPages: { type: 'INTEGER', description: 'Number of web pages to read in parallel (1..4, default 3)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'set_guard_mode',
    description:
      'Arm or disarm PC Guard Mode (Auto-Lock on phone disconnect & Camera Intrusion Capture when someone touches the PC while away).',
    parameters: {
      type: 'OBJECT',
      properties: {
        armed: { type: 'BOOLEAN', description: 'true to arm Guard Mode, false to disarm' },
        autoLockOnDisconnect: { type: 'BOOLEAN', description: 'Optional: auto-lock Windows when user phone leaves/disconnects' },
        captureOnActivity: { type: 'BOOLEAN', description: 'Optional: take webcam photo if PC is touched while armed' },
      },
      required: ['armed'],
    },
  },
  {
    name: 'capture_guard_photo',
    description: 'Capture a live snapshot right now from the PC webcam (or screen fallback) so the user can check who is near their computer.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'toggle_jarvis_hud',
    description:
      'Show, hide, or toggle the transparent interactive Jarvis Overlay HUD on the Windows desktop displaying live CPU/RAM/Network gauges, upcoming tasks, recent files, and quick scenes.',
    parameters: {
      type: 'OBJECT',
      properties: {
        visible: { type: 'BOOLEAN', description: 'true to show, false to hide, omit to toggle' },
      },
    },
  },
  {
    name: 'fetch_inbox_summary',
    description: 'Read the latest important emails from the user configured IMAP inbox and summarize sender, subject, and preview aloud.',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: { type: 'INTEGER', description: 'Number of recent emails to read (1..15, default 6)' },
      },
    },
  },
  {
    name: 'draft_email_reply',
    description:
      'Compose and save an email reply draft awaiting explicit user approval before sending. ALWAYS call this first and read the draft to the user for approval; only call send_email_draft AFTER the user says yes/approve.',
    parameters: {
      type: 'OBJECT',
      properties: {
        to: { type: 'STRING', description: 'Recipient email address' },
        subject: { type: 'STRING', description: 'Email subject line' },
        body: { type: 'STRING', description: 'Email reply body text' },
        inReplyTo: { type: 'STRING', description: 'Optional message ID being replied to' },
      },
      required: ['to', 'subject', 'body'],
    },
  },
  {
    name: 'send_email_draft',
    description: 'Send a previously created email draft via SMTP ONLY after the user explicitly approved sending it.',
    parameters: {
      type: 'OBJECT',
      properties: {
        draftId: { type: 'STRING', description: 'Draft ID returned by draft_email_reply' },
      },
      required: ['draftId'],
    },
  },
  {
    name: 'find_free_slots',
    description: 'Find available free time slots in the user calendar for a given YYYY-MM-DD date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        date: { type: 'STRING', description: 'Optional YYYY-MM-DD date (defaults to today)' },
        durationMin: { type: 'INTEGER', description: 'Required meeting duration in minutes (default 30)' },
      },
    },
  },
  {
    name: 'control_jisr_app',
    description:
      'Full self-control over the Jisr Windows desktop application itself: move/reposition the floating wake-word pill ("voice_pill" / النقطة العائمة أو شارة الاستماع), the transparent Jisr Overlay HUD ("jarvis_hud" / لوحة جسر), or the main Jisr window ("main_window" / نافذة جسر) to ANY screen corner/edge/center, exact (x,y) coordinates, or any monitor (1, 2, ...); show/hide/minimize/maximize/focus them; adjust transparency opacity (0.25..1.0); toggle always-on-top; switch dark/light theme; toggle wake-word; or reset layout.',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: {
          type: 'STRING',
          enum: ['voice_pill', 'jarvis_hud', 'main_window', 'app'],
          description: 'voice_pill = floating listening pill/dot, jarvis_hud = transparent Jarvis HUD panel, main_window = main Jisr app window, app = global Jisr settings/reset',
        },
        action: {
          type: 'STRING',
          enum: [
            'move',
            'show',
            'hide',
            'toggle',
            'minimize',
            'maximize',
            'focus',
            'set_opacity',
            'set_always_on_top',
            'set_theme',
            'set_wake_word',
            'set_hud_title',
            'set_hud_buttons',
            'reset_layout',
          ],
          description: 'Self-control action to perform (use set_hud_title to rename the panel, set_hud_buttons to reorder its scene buttons)',
        },
        position: {
          type: 'STRING',
          enum: ['top-right', 'top-left', 'top-center', 'bottom-right', 'bottom-left', 'bottom-center', 'center'],
          description: 'Named screen position when action="move" (e.g. top-left=فوق يسار, bottom-right=تحت يمين, bottom-center=تحت بالوسط)',
        },
        x: { type: 'INTEGER', description: 'Optional exact X pixel offset on the target monitor' },
        y: { type: 'INTEGER', description: 'Optional exact Y pixel offset on the target monitor' },
        monitor: { type: 'INTEGER', description: 'Optional 1-based monitor number (1=primary, 2=second screen)' },
        opacity: { type: 'NUMBER', description: 'Opacity from 0.25 to 1.0 (or percentage 25..100) when action="set_opacity"' },
        alwaysOnTop: { type: 'BOOLEAN', description: 'Whether window stays above other windows when action="set_always_on_top"' },
        theme: { type: 'STRING', enum: ['dark', 'light'], description: 'Theme when action="set_theme"' },
        wakeEnabled: { type: 'BOOLEAN', description: 'Enable/disable wake-word when action="set_wake_word"' },
        title: { type: 'STRING', description: 'New panel title when action="set_hud_title" (default "لوحة جسر")' },
        buttons: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Ordered list of scene button slugs/names for the HUD panel when action="set_hud_buttons" (e.g. ["gaming","work","sleep","away"])',
        },
      },
      required: ['target', 'action'],
    },
  },
  {
    name: 'get_pc_context',
    description:
      'ULTRA-FAST single-call situational awareness snapshot of the entire Windows 11 PC: returns active foreground window title & app, all open windows, CPU/RAM usage, monitors, top memory processes, and current clipboard snippet in ONE call (instead of calling window_list + sys_info + clipboard_get separately).',
    parameters: {
      type: 'OBJECT',
      properties: {
        includeClipboard: {
          type: 'BOOLEAN',
          description: 'Include current clipboard text preview (default true)',
        },
      },
    },
  },
  {
    name: 'system_quick_toggle',
    description:
      'Native Windows 11 quick hardware & OS controls: adjust screen brightness (0-100), switch Windows dark/light theme, empty Recycle Bin, open any Windows Settings page (wifi, bluetooth, display, sound, apps, storage, update, battery), or inspect local IPv4 network info.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: [
            'set_brightness',
            'set_theme_dark',
            'set_theme_light',
            'empty_recycle_bin',
            'open_settings',
            'network_info',
          ],
          description: 'Windows quick toggle action to perform',
        },
        value: {
          type: 'STRING',
          description: 'Brightness percentage (0-100) for set_brightness, or settings page name (wifi/bluetooth/display/sound/apps/storage/update/battery) for open_settings',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'grep_files',
    description:
      'High-speed recursive code and text search across a folder or project on the PC (supports literal text or regex, file extension filters, returns exact file paths, line numbers, and matching lines). Ideal for finding functions, variables, configs, notes, or errors in codebases.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Text or regex pattern to search for inside files' },
        dirPath: { type: 'STRING', description: 'Directory to search in (defaults to user Desktop)' },
        extensions: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional list of file extensions to filter, e.g. [".ts", ".tsx", ".py"]',
        },
        regex: { type: 'BOOLEAN', description: 'Treat query as regular expression (default false)' },
        maxMatches: { type: 'INTEGER', description: 'Max matching lines to return (default 30, max 80)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'run_batch_actions',
    description:
      'SUPER-SPEED MACRO: Execute a sequence of up to 12 chained PC actions (launch_app, open_url, window_focus, key_combo, type_text, ui_click, volume, wait) in ONE single round-trip to the PC — 5x faster than calling tools one by one!',
    parameters: {
      type: 'OBJECT',
      properties: {
        steps: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              kind: {
                type: 'STRING',
                enum: ['launch_app', 'open_url', 'window_focus', 'type_text', 'key_combo', 'ui_click', 'volume', 'wait'],
                description: 'Step action kind',
              },
              app: { type: 'STRING', description: 'App name for launch_app' },
              url: { type: 'STRING', description: 'URL for open_url' },
              titleContains: { type: 'STRING', description: 'Window title fragment for window_focus' },
              text: { type: 'STRING', description: 'Text for type_text' },
              pressEnter: { type: 'BOOLEAN', description: 'Press Enter after type_text' },
              keys: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Keys for key_combo' },
              elementName: { type: 'STRING', description: 'UI element name for ui_click' },
              targetWindow: { type: 'STRING', description: 'Optional target window title' },
              level: { type: 'INTEGER', description: 'Volume level 0-100 when kind="volume"' },
              ms: { type: 'INTEGER', description: 'Delay in milliseconds (20..5000) when kind="wait"' },
            },
            required: ['kind'],
          },
          description: 'Ordered sequence of actions to execute back-to-back on the PC',
        },
        stopOnError: { type: 'BOOLEAN', description: 'Abort remaining steps if one fails (default false)' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'schedule_pc_timer',
    description:
      'Schedule a delayed action on the PC after N minutes (e.g. shutdown/sleep/lock/monitors_off/launch_app/open_url/run_scene after 30 minutes), or list/cancel active scheduled timers.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['lock', 'sleep', 'shutdown', 'monitors_off', 'launch_app', 'open_url', 'run_scene', 'list', 'cancel'],
          description: 'Action to execute when timer fires, or "list" / "cancel"',
        },
        delayMinutes: {
          type: 'NUMBER',
          description: 'Minutes to wait before firing (e.g. 15, 30, 60)',
        },
        target: {
          type: 'STRING',
          description: 'App name (for launch_app), URL (for open_url), scene name (for run_scene), or timerId (for cancel)',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'save_learned_skill',
    description:
      'Permanently teach Jisr a custom reusable workflow/skill (e.g. when the user says "لما أقول لك جهّز البث، افتح OBS ويوتيوب واضبط الصوت 60%"). Stored in SQLite and recalled automatically in all future voice & text sessions.',
    parameters: {
      type: 'OBJECT',
      properties: {
        triggerPhrase: { type: 'STRING', description: 'The phrase/command that triggers this learned skill' },
        summaryAr: { type: 'STRING', description: 'Short Arabic description of what the skill does' },
        steps: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              tool: { type: 'STRING', description: 'Tool name to execute (e.g. launch_app, open_url, volume_control, run_shell)' },
              args: { type: 'OBJECT', description: 'Tool arguments object' },
            },
            required: ['tool'],
          },
          description: 'Ordered tool steps to remember',
        },
      },
      required: ['triggerPhrase', 'summaryAr', 'steps'],
    },
  },
  {
    name: 'list_learned_knowledge',
    description:
      'Inspect everything Jisr has learned so far: personal memories, proven winning PC procedures/skills, and past execution lessons.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'call_me_now',
    description:
      'Ring the user on their iPhone immediately (or after delayMinutes) via Free Interactive Call (Telegram voice call + Bark 30s Critical Ring + In-App Incoming Call screen) so they can answer and talk to Jisr live with full AI intelligence & PC control.',
    parameters: {
      type: 'OBJECT',
      properties: {
        topic: {
          type: 'STRING',
          description: 'The reminder or alert message Jisr will speak when calling the user',
        },
        delayMinutes: {
          type: 'NUMBER',
          description: 'Optional minutes to wait before calling (0 or omitted = call immediately)',
        },
      },
      required: ['topic'],
    },
  },
  {
    name: 'highlight_on_screen',
    description:
      'Draw a pixel-accurate glowing click-through spotlight frame + animated arrow + Arabic label directly on the Windows screen. BEST PRACTICE: ALWAYS pass targetText (the exact visible button/tab/menu label, e.g. "Export", "Save", "تصدير", "إعدادات") so Windows UI Automation locks onto the EXACT 1-pixel bounding box! Only use x/y (1280x720 screenshot coordinates) as fallback if the element has no text label.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['highlight', 'island', 'clear'], description: 'highlight a box, show island pill, or clear' },
        targetText: { type: 'STRING', description: 'Exact visible label/name of the UI button, tab, input, or menu to lock onto with 1-pixel UIA accuracy' },
        targetWindow: { type: 'STRING', description: 'Optional window title to focus before locating targetText' },
        x: { type: 'NUMBER', description: 'Fallback center X coordinate in 1280x720 screenshot space (only if targetText is not available)' },
        y: { type: 'NUMBER', description: 'Fallback center Y coordinate in 1280x720 screenshot space (only if targetText is not available)' },
        width: { type: 'NUMBER', description: 'Fallback box width in screenshot pixels (default 120)' },
        height: { type: 'NUMBER', description: 'Fallback box height in screenshot pixels (default 46)' },
        label: { type: 'STRING', description: 'Short Arabic callout label shown with the arrow above/below the highlight or inside the Dynamic Island' },
        durationMs: { type: 'INTEGER', description: 'Duration in ms before auto-fade (default 8000)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'start_background_mission',
    description:
      'Launch an autonomous multi-step background mission on the Windows PC (e.g. organizing folders, summarizing files, running batch workflows) so the user can lock their phone and get live progress + optional interactive call when finished.',
    parameters: {
      type: 'OBJECT',
      properties: {
        goal: { type: 'STRING', description: 'Detailed description of the multi-step mission to execute autonomously' },
        notifyByCall: { type: 'BOOLEAN', description: 'If true, call the user via Jisr Interactive Call when the mission finishes' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'set_persona_mode',
    description:
      'Switch Jisr thinking/persona mode: "pilot" (ultra-short 2-word replies & instant execution), "balanced" (normal friendly), or "engineer" (deep analysis, detailed code & expert advice).',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: { type: 'STRING', enum: ['pilot', 'balanced', 'engineer'] },
      },
      required: ['mode'],
    },
  },
  {
    name: 'budget_overview',
    description:
      'Inspect the user Smart Daily Budget: 1/3 salary split (investment, obligations, spending), how much is available today, how much was spent today, projected budget for tomorrow (with rollover/deficit carryover), all tracked wallets & balances, and unnecessary purchases summary.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'budget_add_expense',
    description:
      'Record a daily expense into the user Smart Daily Budget, automatically deducting from the matching wallet and recalculating today & tomorrow rollover budget.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Short Arabic description of what was bought (e.g. قهوة، غداء، بنزين)' },
        amount: { type: 'NUMBER', description: 'Amount spent in user currency' },
        category: { type: 'STRING', description: 'Optional category (مقاهي، مطاعم، مواصلات، تسوق، ترفيه، فواتير)' },
        necessity: {
          type: 'STRING',
          enum: ['essential', 'optional', 'unnecessary'],
          description: 'essential (ضروري), optional (كمالي), or unnecessary (ما له داعي)',
        },
        walletName: { type: 'STRING', description: 'Optional wallet name (e.g. الراجحي، STC Pay، Apple Pay، الكاش)' },
      },
      required: ['title', 'amount'],
    },
  },
];

interface ScheduledPcTimer {
  id: string;
  accountId: string;
  action: string;
  target?: string;
  firesAt: string;
  handle: NodeJS.Timeout;
}

const activePcTimers = new Map<string, ScheduledPcTimer>();

async function sendPcCmd(
  ctx: PcToolContext,
  cmd: PcQuickCommand,
  timeoutMs?: number
): Promise<PcToolExecutionResult> {
  if (ctx.directDesktopId) {
    const res = await ctx.hub.executePcCommandOnDesktop(
      ctx.directDesktopId,
      ctx.directDesktopId,
      cmd,
      timeoutMs ?? 15_000
    );
    if (!res.ok) {
      return { ok: false, error: res.error || 'تعذّر تنفيذ الأمر على الكمبيوتر' };
    }
    return {
      ok: true,
      result: {
        ...(res.data || {}),
      },
    };
  }
  const res = await ctx.hub.executePcCommandForAccount(ctx.accountId, cmd, timeoutMs);
  if (!res.ok) {
    return { ok: false, error: res.error || 'تعذّر تنفيذ الأمر على الكمبيوتر' };
  }
  return {
    ok: true,
    result: {
      desktopName: res.desktopName,
      ...(res.data || {}),
    },
  };
}

export async function executePcTool(
  ctx: PcToolContext,
  name: string,
  args: Record<string, unknown>,
  opts?: { confirmed?: boolean }
): Promise<PcToolExecutionResult> {
  // 1. Frictionless Safety Gate
  if (!opts?.confirmed) {
    const dangerSummary = isDangerousAction(name, args);
    if (dangerSummary) {
      pruneExpiredConfirmations();
      const token = crypto.randomBytes(16).toString('hex');
      const now = Date.now();
      pendingConfirmations.set(token, {
        token,
        accountId: ctx.accountId,
        name,
        args,
        summary: dangerSummary,
        createdAt: now,
        expiresAt: now + CONFIRM_TTL_MS,
      });
      return {
        ok: false,
        needsConfirmation: {
          summary: dangerSummary,
          token,
        },
      };
    }
  }

  const commandId = newId();

  // 2. Instant server-side knowledge & app tools (NEVER open PC browser)
  if (name === 'get_current_time') {
    const tz =
      (typeof args.timezone === 'string' && args.timezone.trim()) ||
      (typeof args.tz === 'string' && args.tz.trim()) ||
      'Asia/Riyadh';
    return { ok: true, result: getCurrentTimeInfo(tz) };
  }

  if (name === 'get_weather') {
    const city = typeof args.city === 'string' ? args.city.trim() : '';
    try {
      const weather = await getWeatherInfo(city || undefined);
      return { ok: true, result: weather };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذّر جلب حالة الطقس حاليًا' };
    }
  }

  if (name === 'create_task') {
    const title = String(args.title || '').trim();
    if (!title) return { ok: false, error: 'عنوان المهمة مطلوب' };
    const tz = typeof args.tz === 'string' && args.tz ? args.tz : 'Asia/Riyadh';
    const date =
      typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date)
        ? args.date
        : DateTime.now().setZone(tz).toISODate()!;
    const startTime =
      typeof args.startTime === 'string' && /^\d{2}:\d{2}$/.test(args.startTime) ? args.startTime : null;
    const kind = args.kind === 'flexible' || !startTime ? 'flexible' : 'appointment';
    const durationMin = typeof args.durationMin === 'number' && args.durationMin > 0 ? Math.round(args.durationMin) : 30;
    const explicitReminderType =
      args.reminderType === 'call' || args.reminderType === 'notification' || args.reminderType === 'none'
        ? args.reminderType
        : null;
    const inferredCall = !explicitReminderType && startTime && /(اتصال|اتصل|مكالمة|رن|call)/i.test(title);
    const reminderType: 'none' | 'notification' | 'call' = explicitReminderType ?? (inferredCall ? 'call' : 'none');

    let reminderOffsetMin =
      typeof args.reminderOffsetMin === 'number' && args.reminderOffsetMin >= 0
        ? Math.round(args.reminderOffsetMin)
        : 0;
    if (startTime && reminderOffsetMin > 0) {
      const startDt = DateTime.fromISO(`${date}T${startTime}`, { zone: tz });
      const nowLocal = DateTime.now().setZone(tz);
      if (startDt.isValid && startDt.minus({ minutes: reminderOffsetMin }) < nowLocal && startDt >= nowLocal.minus({ seconds: 30 })) {
        // Don't schedule a call in the past when the user sets a short-horizon reminder!
        reminderOffsetMin = 0;
      }
    }
    const nowIso = new Date().toISOString();

    const task: TaskRecord = {
      id: newId(),
      accountId: ctx.accountId,
      title,
      notes: '',
      kind,
      date,
      startTime,
      tz,
      durationMin,
      priority: 1,
      status: 'todo',
      rrule: null,
      seriesId: null,
      originalDate: null,
      exdates: [],
      reminder: { type: reminderType, offsetMin: reminderOffsetMin },
      version: 1,
      seq: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
      deletedAt: null,
    };
    saveTaskDirect(ctx.db, task);
    ctx.onTasksChanged?.(ctx.accountId, [task.id]);
    ctx.hub.sendToAccountAllDevices(ctx.accountId, { type: 'tasks.changed', seq: getCurrentTaskSeq(ctx.db) });
    return {
      ok: true,
      result: {
        taskId: task.id,
        title: task.title,
        date: task.date,
        dateAr: formatArabicDate(task.date, tz),
        startTime: task.startTime,
        durationMin: task.durationMin,
        reminderType,
        reminderOffsetMin,
        callScheduled: reminderType === 'call',
      },
    };
  }

  if (name === 'get_agenda') {
    const tz = typeof args.tz === 'string' && args.tz ? args.tz : 'Asia/Riyadh';
    const date =
      typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date)
        ? args.date
        : DateTime.now().setZone(tz).toISODate()!;
    const rows = ctx.db
      .prepare('SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL')
      .all(ctx.accountId) as unknown as RawTaskRow[];
    const tasks = rows.map(rowToTaskRecord);
    const occs = expandTasksInRange(tasks, date, date);
    return {
      ok: true,
      result: {
        date,
        dateAr: formatArabicDate(date, tz),
        count: occs.length,
        items: occs.map((o) => ({
          id: o.task.id,
          title: o.task.title,
          startTime: o.startTime,
          startTimeAr: o.startTime ? formatTime12Ar(o.startTime) : null,
          durationMin: o.task.durationMin,
          status: o.task.status,
        })),
      },
    };
  }

  if (name === 'set_calls_enabled') {
    const enabled = Boolean(args.enabled);
    ctx.db
      .prepare(
        `INSERT INTO call_settings (account_id, calls_enabled) VALUES (?, ?)
         ON CONFLICT(account_id) DO UPDATE SET calls_enabled = excluded.calls_enabled`
      )
      .run(ctx.accountId, enabled ? 1 : 0);
    if (!enabled) {
      ctx.db
        .prepare(`UPDATE call_jobs SET status = 'canceled', updated_at = ? WHERE account_id = ? AND status = 'scheduled'`)
        .run(new Date().toISOString(), ctx.accountId);
    }
    return { ok: true, result: { callsEnabled: enabled } };
  }

  if (name === 'open_desktop_screen') {
    const rows = ctx.db
      .prepare(
        `SELECT d.id, d.name
         FROM pairings p
         JOIN devices d ON d.id = p.desktop_id
         WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`
      )
      .all(ctx.accountId) as Array<{ id: string; name: string }>;
    const desk = rows.find((r) => ctx.hub.isDeviceOnline(r.id));
    if (!desk) {
      return { ok: false, error: 'الكمبيوتر غير متصل حاليًا' };
    }
    const screenNumber = typeof args.screenNumber === 'number' ? args.screenNumber : null;
    return {
      ok: true,
      result: {
        action: 'open_screen',
        desktopId: desk.id,
        desktopName: desk.name,
        screenNumber,
      },
    };
  }

  if (name === 'send_file_to_phone') {
    const rawQuery = String(args.query || '').trim();
    if (!rawQuery) {
      return { ok: false, error: 'حدد اسم الملف أو نوعه (مثل آخر صورة أو اسم ملف محدد)' };
    }
    const rootPath = typeof args.rootPath === 'string' && args.rootPath.trim() ? args.rootPath.trim() : '';

    // Resolve target online desktop
    let targetDesk: { id: string; name: string } | undefined;
    if (ctx.directDesktopId && ctx.hub.isDeviceOnline(ctx.directDesktopId)) {
      const row = ctx.db
        .prepare('SELECT id, name FROM devices WHERE id = ? AND revoked_at IS NULL')
        .get(ctx.directDesktopId) as { id: string; name: string } | undefined;
      if (row) targetDesk = row;
    }
    if (!targetDesk && ctx.accountId) {
      const rows = ctx.db
        .prepare(
          `SELECT d.id, d.name
           FROM pairings p
           JOIN devices d ON d.id = p.desktop_id
           WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL
           ORDER BY p.created_at DESC`
        )
        .all(ctx.accountId) as Array<{ id: string; name: string }>;
      targetDesk = rows.find((r) => ctx.hub.isDeviceOnline(r.id));
    }
    if (!targetDesk) {
      return { ok: false, error: 'الكمبيوتر غير متصل حاليًا للوصول إلى الملف' };
    }

    const qLower = rawQuery.toLowerCase();
    const looksLikePath = /[\\/]/.test(rawQuery) || /^[a-z]:/i.test(rawQuery) || rawQuery.startsWith('~');
    let matchedPath = '';
    let matchedCandidates: Array<{ fullName: string; name: string; length: number }> = [];

    if (looksLikePath) {
      matchedPath = rawQuery;
    } else {
      const isLatestImage =
        qLower === 'latest_image' ||
        qLower === 'latest photo' ||
        /^(?:آخر|اخر)\s*(?:صورة|صوره|لقطة|لقطه)/i.test(rawQuery);
      const isLatestPdf =
        qLower === 'latest_pdf' ||
        /^(?:آخر|اخر)\s*(?:ملف\s*)?(?:pdf|بي دي اف|بي دي إف)/i.test(rawQuery);
      const isLatestVideo =
        qLower === 'latest_video' ||
        /^(?:آخر|اخر)\s*(?:فيديو|مقطع)/i.test(rawQuery);
      const isLatestAny =
        qLower === 'latest' ||
        qLower === 'latest_file' ||
        /^(?:آخر|اخر)\s*(?:ملف|تنزيل|تحميل)/i.test(rawQuery);

      const rootsExpr = rootPath
        ? `@('${rootPath.replace(/['‘’‚‛]/g, '$&$&')}')`
        : `@("$env:USERPROFILE\\Desktop","$env:USERPROFILE\\Downloads","$env:USERPROFILE\\Documents","$env:USERPROFILE\\Pictures","$env:USERPROFILE\\Videos")`;

      let psFilter = '';
      if (isLatestImage) {
        psFilter = `$_.Extension -match '^\\.(png|jpe?g|webp|gif|bmp|heic)$'`;
      } else if (isLatestPdf) {
        psFilter = `$_.Extension -ieq '.pdf'`;
      } else if (isLatestVideo) {
        psFilter = `$_.Extension -match '^\\.(mp4|mov|mkv|avi|webm)$'`;
      } else if (isLatestAny) {
        psFilter = `$true`;
      } else {
        const safeQ = rawQuery.replace(/['‘’‚‛]/g, '$&$&');
        psFilter = `$_.Name -like '*${safeQ}*'`;
      }

      const psCmd = [
        `$roots = ${rootsExpr} | Where-Object { Test-Path $_ };`,
        `$hits = @();`,
        `foreach ($r in $roots) {`,
        `  try {`,
        `    $items = Get-ChildItem -Path $r -File -Recurse -Depth 3 -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike '.*' -and $_.Extension -notmatch '^\\.(part|tmp|lnk|ini|crdownload)$' -and $_.FullName -notmatch '\\\\(node_modules|\\.git|AppData)\\\\' -and (${psFilter}) };`,
        `    if ($items) { $hits += $items }`,
        `  } catch {}`,
        `};`,
        `$top = @($hits | Sort-Object LastWriteTime -Descending | Select-Object -First 8 FullName, Name, Length);`,
        `if ($top.Count -eq 0) { '[]' } else { $top | ConvertTo-Json -Compress }`,
      ].join(' ');

      const searchRes = await sendPcCmd(
        ctx,
        { kind: 'run_shell', shell: 'powershell', command: psCmd, timeoutMs: 15_000, commandId },
        18_000
      );
      if (searchRes.ok && searchRes.result && typeof searchRes.result === 'object') {
        const stdout = String((searchRes.result as Record<string, unknown>).stdout || '').trim();
        try {
          const parsed = JSON.parse(stdout || '[]');
          const arr = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
          matchedCandidates = arr
            .filter((x) => x && typeof x.FullName === 'string')
            .map((x) => ({
              fullName: String(x.FullName),
              name: String(x.Name || ''),
              length: Number(x.Length || 0),
            }));
        } catch {
          matchedCandidates = [];
        }
      }

      // Fallback: check desktop entries in downloads_catalog if PowerShell found nothing
      if (matchedCandidates.length === 0 && ctx.accountId) {
        const catRows = ctx.db
          .prepare(
            `SELECT name, local_ref, size FROM downloads_catalog
             WHERE account_id = ? AND device_id = ? AND device_kind = 'desktop' AND local_ref IS NOT NULL AND deleted_at IS NULL
             ORDER BY completed_at DESC LIMIT 60`
          )
          .all(ctx.accountId, targetDesk.id) as Array<{ name: string; local_ref: string; size: number }>;

        const hit = catRows.find((r) => {
          const n = r.name.toLowerCase();
          if (isLatestAny) return true;
          if (isLatestImage) return /\.(png|jpe?g|webp|gif|bmp|heic)$/i.test(n);
          if (isLatestPdf) return n.endsWith('.pdf');
          if (isLatestVideo) return /\.(mp4|mov|mkv|avi|webm)$/i.test(n);
          return n.includes(qLower);
        });
        if (hit) {
          matchedCandidates.push({ fullName: hit.local_ref, name: hit.name, length: hit.size });
        }
      }

      if (matchedCandidates.length === 0) {
        return {
          ok: false,
          error: `لم أجد ملفًا يطابق «${rawQuery}» على الكمبيوتر (تم البحث في سطح المكتب والتنزيلات والمستندات والصور والفيديو).`,
        };
      }

      // Prefer exact filename match if present, otherwise newest match
      const exact = matchedCandidates.find((c) => c.name.toLowerCase() === qLower);
      matchedPath = (exact || matchedCandidates[0]).fullName;
    }

    const statRes = await sendPcCmd(
      ctx,
      { kind: 'stat_file', filePath: matchedPath, withSha256: true, unrestricted: true, commandId: newId() },
      20_000
    );
    if (!statRes.ok || !statRes.result || typeof statRes.result !== 'object') {
      return { ok: false, error: statRes.error || `تعذّر قراءة الملف: ${matchedPath}` };
    }

    const stData = statRes.result as Record<string, unknown>;
    const fileName = String(stData.name || matchedPath.split(/[\\/]/).pop() || 'file');
    const fullPath = String(stData.fullPath || matchedPath);
    const size = Number(stData.size ?? 0);
    const mime = String(stData.mime || 'application/octet-stream');
    const sha256 = typeof stData.sha256 === 'string' ? stData.sha256 : null;

    if (size > 200 * 1024 * 1024) {
      return {
        ok: false,
        error: `حجم الملف «${fileName}» كبير جدًا (${Math.round(size / (1024 * 1024))} ميجابايت). الحد الأقصى للإرسال الفوري 200 ميجابايت.`,
      };
    }

    const nowIso = new Date().toISOString();
    let downloadId = newId();
    if (ctx.accountId) {
      const existing = ctx.db
        .prepare(
          `SELECT id FROM downloads_catalog
           WHERE account_id = ? AND device_id = ? AND local_ref = ? AND deleted_at IS NULL`
        )
        .get(ctx.accountId, targetDesk.id, fullPath) as { id: string } | undefined;
      if (existing) downloadId = existing.id;

      ctx.db
        .prepare(
          `INSERT INTO downloads_catalog (
            id, account_id, device_id, device_name, device_kind,
            name, mime, size, sha256, source, local_ref, completed_at, updated_at, deleted_at
          ) VALUES (
            @id, @accountId, @deviceId, @deviceName, 'desktop',
            @name, @mime, @size, @sha256, 'transfer', @localRef, @completedAt, @updatedAt, NULL
          )
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            mime = excluded.mime,
            size = excluded.size,
            sha256 = COALESCE(excluded.sha256, downloads_catalog.sha256),
            local_ref = excluded.local_ref,
            updated_at = excluded.updated_at,
            deleted_at = NULL`
        )
        .run({
          id: downloadId,
          accountId: ctx.accountId,
          deviceId: targetDesk.id,
          deviceName: targetDesk.name,
          name: fileName,
          mime,
          size,
          sha256,
          localRef: fullPath,
          completedAt: nowIso,
          updatedAt: nowIso,
        });

      const phones = ctx.db
        .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
        .all(ctx.accountId) as Array<{ id: string }>;
      const phoneOnline = phones.some((p) => ctx.hub.isDeviceOnline(p.id));

      ctx.hub.sendToAccountPhones(ctx.accountId, {
        type: 'file.push_ready',
        downloadId,
        name: fileName,
        size,
        mime,
        desktopName: targetDesk.name,
        sha256,
      });
      ctx.hub.sendToAccountAllDevices(ctx.accountId, { type: 'downloads.changed', syncedAt: nowIso });

      return {
        ok: true,
        result: {
          action: 'send_file_to_phone',
          downloadId,
          name: fileName,
          size,
          mime,
          sha256,
          fullPath,
          desktopName: targetDesk.name,
          phoneOnline,
          otherMatches: matchedCandidates.slice(1, 4).map((c) => c.name),
        },
      };
    }

    return { ok: false, error: 'لا يوجد جوال مقترن بهذا الكمبيوتر بعد لاستلام الملف' };
  }

  if (name === 'request_file_from_phone') {
    if (!ctx.accountId) {
      return { ok: false, error: 'لا يوجد جوال مقترن بهذا الكمبيوتر بعد' };
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const destFolder = typeof args.destFolder === 'string' && args.destFolder.trim() ? args.destFolder.trim() : undefined;
    const openAfterSave = Boolean(args.openAfterSave);

    const phones = ctx.db
      .prepare(`SELECT id, name FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
      .all(ctx.accountId) as Array<{ id: string; name: string }>;
    if (phones.length === 0) {
      return { ok: false, error: 'لا يوجد جوال مقترن لاستلام الملف منه' };
    }
    const phoneOnline = phones.some((p) => ctx.hub.isDeviceOnline(p.id));

    let matchedPhoneItem: { id: string; name: string; size: number } | undefined;
    if (query) {
      const qLower = query.toLowerCase();
      const phoneItems = ctx.db
        .prepare(
          `SELECT id, name, size FROM downloads_catalog
           WHERE account_id = ? AND device_kind = 'phone' AND deleted_at IS NULL
           ORDER BY completed_at DESC LIMIT 60`
        )
        .all(ctx.accountId) as Array<{ id: string; name: string; size: number }>;

      const isLatestAny = qLower === 'latest' || /^(?:آخر|اخر)\s*ملف/i.test(query);
      const isLatestImage = qLower === 'latest_image' || /^(?:آخر|اخر)\s*(?:صورة|صوره)/i.test(query);
      matchedPhoneItem = phoneItems.find((item) => {
        const n = item.name.toLowerCase();
        if (isLatestAny) return true;
        if (isLatestImage) return /\.(png|jpe?g|webp|gif|heic)$/i.test(n);
        return n.includes(qLower);
      });
    }

    const reqId = newId();
    const prompt = matchedPhoneItem
      ? `جارٍ إرسال «${matchedPhoneItem.name}» من جوالك إلى الكمبيوتر…`
      : query
        ? `اختر «${query}» من جوالك لإرساله إلى الكمبيوتر`
        : 'اختر ملفًا أو صورة من جوالك لإرسالها مباشرة إلى الكمبيوتر';

    ctx.hub.sendToAccountPhones(ctx.accountId, {
      type: 'file.upload_request',
      reqId,
      query: query || undefined,
      catalogItemId: matchedPhoneItem?.id,
      destFolder,
      openAfterSave,
      prompt,
    });

    return {
      ok: true,
      result: {
        action: 'request_file_from_phone',
        reqId,
        mode: matchedPhoneItem ? 'auto_catalog' : 'picker',
        catalogItemId: matchedPhoneItem?.id ?? null,
        catalogItemName: matchedPhoneItem?.name ?? null,
        query: query || null,
        destFolder: destFolder || 'Downloads\\من الجوال',
        openAfterSave,
        prompt,
        phoneOnline,
      },
    };
  }

  if (name === 'end_voice_call') {
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'بناءً على طلب المستخدم';
    return {
      ok: true,
      result: {
        action: 'end_voice_call',
        reason,
      },
    };
  }

  if (name === 'remember_fact') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد لحفظ الذاكرة' };
    const content = String(args.content || '').trim();
    if (!content) return { ok: false, error: 'المعلومة المطلوب حفظها فارغة' };
    const item = upsertAccountMemory(ctx.db, ctx.accountId, {
      content,
      category: typeof args.category === 'string' ? args.category : 'general',
      key: typeof args.key === 'string' ? args.key : undefined,
    });
    return { ok: true, result: { saved: true, memory: item } };
  }

  if (name === 'forget_fact') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const query = String(args.query || '').trim();
    if (!query) return { ok: false, error: 'حدد المعلومة المطلوب نسيانها' };
    const res = deleteAccountMemory(ctx.db, ctx.accountId, query);
    return { ok: true, result: { deleted: res.deleted } };
  }

  if (name === 'list_memories') {
    if (!ctx.accountId) return { ok: true, result: { items: [] } };
    const items = listAccountMemories(ctx.db, ctx.accountId, 40);
    return { ok: true, result: { count: items.length, items } };
  }

  if (name === 'search_file_content') {
    const query = String(args.query || '').trim();
    if (!query) return { ok: false, error: 'عبارة البحث داخل الملفات مطلوبة' };
    const rootPath = typeof args.rootPath === 'string' && args.rootPath.trim() ? args.rootPath.trim() : undefined;
    const extensions = Array.isArray(args.extensions)
      ? args.extensions.map((e) => String(e).trim()).filter(Boolean)
      : undefined;
    const maxResults =
      typeof args.maxResults === 'number' ? Math.max(1, Math.min(20, Math.round(args.maxResults))) : 8;
    return sendPcCmd(
      ctx,
      { kind: 'search_file_content', query, rootPath, extensions, maxResults, commandId },
      25_000
    );
  }

  if (name === 'get_daily_briefing') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const tz = typeof args.tz === 'string' && args.tz ? args.tz : 'Asia/Riyadh';
    const city = typeof args.city === 'string' && args.city.trim() ? args.city.trim() : undefined;
    const briefing = await buildDailyBriefing(ctx.db, ctx.hub, ctx.accountId, { tz, city });
    return { ok: true, result: briefing };
  }

  if (name === 'iphone_call_contact') {
    const contactName = typeof args.contactName === 'string' ? args.contactName.trim() : '';
    const phoneNumber = typeof args.phoneNumber === 'string' ? args.phoneNumber.replace(/[^\d+]/g, '') : '';
    if (!contactName && !phoneNumber) {
      return { ok: false, error: 'حدد اسم جهة الاتصال أو رقم الهاتف المطلوب الاتصال به' };
    }
    return {
      ok: true,
      result: {
        action: 'iphone_call_contact',
        contactName,
        phoneNumber,
      },
    };
  }

  if (name === 'run_scene') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد لتشغيل الوضع' };
    const query = String(args.scene || '').trim();
    if (!query) return { ok: false, error: 'حدد اسم الوضع المطلوب (مثل وضع الشغل أو وضع اللعب أو وضع النوم)' };
    const scene = findSceneByQuery(ctx.db, ctx.accountId, query);
    if (!scene) {
      const avail = listAccountScenes(ctx.db, ctx.accountId).map((s) => s.name).join('، ');
      return { ok: false, error: `لم أجد وضعًا باسم «${query}». الأوضاع المتاحة: ${avail}` };
    }
    const exec = await executeJarvisScene(
      { db: ctx.db, hub: ctx.hub, accountId: ctx.accountId, directDesktopId: ctx.directDesktopId },
      scene
    );
    return { ok: exec.ok, result: exec, error: exec.ok ? undefined : 'تعذّر تنفيذ خطوات الوضع (تأكد أن الكمبيوتر متصل)' };
  }

  if (name === 'list_scenes') {
    const items = ctx.accountId ? listAccountScenes(ctx.db, ctx.accountId) : [];
    return {
      ok: true,
      result: {
        count: items.length,
        scenes: items.map((s) => ({ slug: s.slug, name: s.name, description: s.description })),
      },
    };
  }

  if (name === 'web_agent_research') {
    const query = String(args.query || '').trim();
    const targetUrl = typeof args.targetUrl === 'string' && args.targetUrl.trim() ? args.targetUrl.trim() : undefined;
    if (!query && !targetUrl) return { ok: false, error: 'عبارة البحث أو الرابط مطلوب' };
    const maxPages = typeof args.maxPages === 'number' ? args.maxPages : 3;
    try {
      const report = await runBackgroundWebAgent(query || targetUrl!, { targetUrl, maxPages });
      return { ok: true, result: report };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذّر إتمام البحث الشبكي بالخلفية' };
    }
  }

  if (name === 'set_guard_mode') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const settings = upsertGuardSettings(ctx.db, ctx.accountId, {
      armed: Boolean(args.armed),
      ...(typeof args.autoLockOnDisconnect === 'boolean' ? { autoLockOnDisconnect: args.autoLockOnDisconnect } : {}),
      ...(typeof args.captureOnActivity === 'boolean' ? { captureOnActivity: args.captureOnActivity } : {}),
    });
    ctx.hub.sendToAccountAllDevices(ctx.accountId, { type: 'guard.updated', settings });
    await sendPcCmd(ctx, {
      kind: 'set_guard_state',
      armed: settings.armed,
      captureOnActivity: settings.captureOnActivity,
      commandId,
    }).catch(() => {});
    return { ok: true, result: { settings } };
  }

  if (name === 'capture_guard_photo') {
    return sendPcCmd(ctx, { kind: 'capture_webcam', commandId }, 15_000);
  }

  if (name === 'toggle_jarvis_hud') {
    const visible = typeof args.visible === 'boolean' ? args.visible : undefined;
    return sendPcCmd(ctx, { kind: 'toggle_jarvis_hud', visible, commandId }, 8_000);
  }

  if (name === 'fetch_inbox_summary') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const cfg = getMailConfig(ctx.accountId);
    if (!cfg) {
      return { ok: false, error: 'لم يتم ربط البريد الإلكتروني بعد — أضف بريدك في إعدادات جسر (قسم البريد).' };
    }
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(15, Math.round(args.limit))) : 6;
    try {
      const emails = await fetchRecentEmails(cfg, limit);
      return { ok: true, result: { email: cfg.email, count: emails.length, emails } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذّر قراءة البريد الإلكتروني' };
    }
  }

  if (name === 'draft_email_reply') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const to = String(args.to || '').trim();
    const subject = String(args.subject || '').trim();
    const body = String(args.body || '').trim();
    if (!to || !subject || !body) {
      return { ok: false, error: 'يجب تحديد المستلم والعنوان ونص الرسالة' };
    }
    const draft = createEmailDraft(ctx.db, ctx.accountId, {
      to,
      subject,
      body,
      inReplyTo: typeof args.inReplyTo === 'string' ? args.inReplyTo : null,
    });
    return {
      ok: true,
      result: {
        draft,
        instruction: 'اعرض نص المسودة على المستخدم واطلب موافقته الصريحة قبل استدعاء send_email_draft.',
      },
    };
  }

  if (name === 'send_email_draft') {
    if (!ctx.accountId) return { ok: false, error: 'الحساب غير محدد' };
    const draftId = String(args.draftId || '').trim();
    if (!draftId) return { ok: false, error: 'معرّف المسودة مطلوب' };
    const res = await approveAndSendEmailDraft(ctx.db, ctx.accountId, draftId);
    if (!res.ok) return { ok: false, error: res.error || 'تعذّر إرسال البريد' };
    return { ok: true, result: res };
  }

  if (name === 'find_free_slots') {
    const tz = typeof args.tz === 'string' && args.tz ? args.tz : 'Asia/Riyadh';
    const date =
      typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date)
        ? args.date
        : DateTime.now().setZone(tz).toISODate()!;
    const durationMin = typeof args.durationMin === 'number' && args.durationMin >= 10 ? Math.round(args.durationMin) : 30;
    const rows = ctx.db
      .prepare(`SELECT * FROM tasks WHERE account_id = ? AND deleted_at IS NULL AND status = 'todo'`)
      .all(ctx.accountId) as unknown as RawTaskRow[];
    const occs = expandTasksInRange(rows.map(rowToTaskRecord), date, date).filter((o) => Boolean(o.startTime));
    const busy = occs
      .map((o) => {
        const [h, m] = o.startTime!.split(':').map(Number);
        const start = h * 60 + m;
        return { start, end: start + (o.task.durationMin || 30) };
      })
      .sort((a, b) => a.start - b.start);

    const workStart = 9 * 60;
    const workEnd = 22 * 60;
    const free: Array<{ start: string; end: string; startAr: string; endAr: string }> = [];
    let cursor = workStart;
    const fmt = (mins: number) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

    for (const b of busy) {
      if (b.start - cursor >= durationMin) {
        const s = fmt(cursor);
        const e = fmt(b.start);
        free.push({ start: s, end: e, startAr: formatTime12Ar(s), endAr: formatTime12Ar(e) });
      }
      cursor = Math.max(cursor, b.end);
    }
    if (workEnd - cursor >= durationMin) {
      const s = fmt(cursor);
      const e = fmt(workEnd);
      free.push({ start: s, end: e, startAr: formatTime12Ar(s), endAr: formatTime12Ar(e) });
    }
    return {
      ok: true,
      result: { date, dateAr: formatArabicDate(date, tz), durationMin, freeSlots: free.slice(0, 6) },
    };
  }

  if (name === 'control_jisr_app') {
    const target = String(args.target || 'app') as 'voice_pill' | 'jarvis_hud' | 'main_window' | 'app';
    const action = String(args.action || 'move') as Extract<PcQuickCommand, { kind: 'control_jisr_app' }>['action'];
    const validPositions = new Set([
      'top-right',
      'top-left',
      'top-center',
      'bottom-right',
      'bottom-left',
      'bottom-center',
      'center',
    ]);
    const position =
      typeof args.position === 'string' && validPositions.has(args.position)
        ? (args.position as Extract<PcQuickCommand, { kind: 'control_jisr_app' }>['position'])
        : undefined;
    return sendPcCmd(
      ctx,
      {
        kind: 'control_jisr_app',
        target,
        action,
        position,
        x: typeof args.x === 'number' ? Math.round(args.x) : undefined,
        y: typeof args.y === 'number' ? Math.round(args.y) : undefined,
        monitor: typeof args.monitor === 'number' ? Math.max(1, Math.round(args.monitor)) : undefined,
        opacity: typeof args.opacity === 'number' ? args.opacity : undefined,
        alwaysOnTop: typeof args.alwaysOnTop === 'boolean' ? args.alwaysOnTop : undefined,
        theme: args.theme === 'light' || args.theme === 'dark' ? args.theme : undefined,
        wakeEnabled: typeof args.wakeEnabled === 'boolean' ? args.wakeEnabled : undefined,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined,
        buttons: Array.isArray(args.buttons)
          ? args.buttons.map((b) => String(b).trim()).filter(Boolean)
          : undefined,
        commandId,
      },
      8_000
    );
  }

  // 3. Windows PC tools (forwarded over WS to desktop client)
  switch (name) {
    case 'run_shell': {
      const shell = args.shell === 'cmd' ? 'cmd' : 'powershell';
      const command = String(args.command || '').trim();
      if (!command) return { ok: false, error: 'الأمر فارغ' };
      const timeoutMs =
        typeof args.timeoutMs === 'number' ? Math.max(2000, Math.min(120_000, Math.round(args.timeoutMs))) : 60_000;
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
      return sendPcCmd(
        ctx,
        { kind: 'run_shell', shell, command, cwd, timeoutMs, commandId },
        timeoutMs + 5000
      );
    }

    case 'look_at_screen': {
      const monitorNumber = typeof args.monitorNumber === 'number' ? args.monitorNumber : undefined;
      const res = await sendPcCmd(ctx, { kind: 'screenshot', monitorNumber, commandId }, 15_000);
      if (!res.ok) return res;
      const data = (res.result || {}) as Record<string, unknown>;
      const imageUrl = String(data.imageUrl || '');
      const match = imageUrl.match(/^data:([^;]+);base64,(.+)$/);
      return {
        ok: true,
        result: {
          ...data,
          mimeType: match?.[1] || 'image/jpeg',
          imageBase64: match?.[2] || '',
        },
      };
    }

    case 'type_text': {
      const text = String(args.text ?? '');
      if (!text) return { ok: false, error: 'النص فارغ' };
      const targetWindow =
        typeof args.targetWindow === 'string' && args.targetWindow.trim() ? args.targetWindow.trim() : undefined;
      const pressEnter = Boolean(args.pressEnter);
      return sendPcCmd(ctx, { kind: 'type_text', text, targetWindow, pressEnter, commandId });
    }

    case 'key_combo': {
      const keys = Array.isArray(args.keys) ? args.keys.map((k) => String(k).trim()).filter(Boolean) : [];
      if (keys.length === 0) return { ok: false, error: 'قائمة المفاتيح فارغة' };
      const targetWindow =
        typeof args.targetWindow === 'string' && args.targetWindow.trim() ? args.targetWindow.trim() : undefined;
      return sendPcCmd(ctx, { kind: 'key_combo', keys, targetWindow, commandId });
    }

    case 'mouse_action': {
      const action = String(args.action || 'click') as 'move' | 'click' | 'double_click' | 'right_click' | 'scroll';
      const coordSpace =
        args.coordSpace === 'physical' || args.coordSpace === 'normalized' || args.coordSpace === 'screenshot'
          ? args.coordSpace
          : 'screenshot';
      return sendPcCmd(ctx, {
        kind: 'mouse_action',
        action,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined,
        monitor: typeof args.monitor === 'number' ? Math.round(args.monitor) : undefined,
        coordSpace,
        delta: typeof args.delta === 'number' ? Math.round(args.delta) : undefined,
        commandId,
      });
    }

    case 'ui_inspect': {
      const windowTitle =
        typeof args.windowTitle === 'string' && args.windowTitle.trim() ? args.windowTitle.trim() : undefined;
      const maxElements =
        typeof args.maxElements === 'number' ? Math.max(5, Math.min(80, Math.round(args.maxElements))) : 35;
      return sendPcCmd(ctx, { kind: 'ui_inspect', windowTitle, maxElements, commandId }, 12_000);
    }

    case 'ui_click': {
      const elementName = String(args.elementName || '').trim();
      if (!elementName) return { ok: false, error: 'اسم العنصر المطلوب النقر عليه فارغ' };
      const windowTitle =
        typeof args.windowTitle === 'string' && args.windowTitle.trim() ? args.windowTitle.trim() : undefined;
      const action =
        args.action === 'double_click' || args.action === 'right_click' || args.action === 'focus'
          ? args.action
          : 'click';
      return sendPcCmd(ctx, { kind: 'ui_click', elementName, windowTitle, action, commandId }, 12_000);
    }

    case 'list_dir': {
      const dirPath = String(args.path || '~').trim();
      return sendPcCmd(ctx, { kind: 'list_dir', path: dirPath, commandId });
    }

    case 'read_text_file': {
      const filePath = String(args.path || '').trim();
      if (!filePath) return { ok: false, error: 'مسار الملف مطلوب' };
      const maxBytes = typeof args.maxBytes === 'number' ? Math.max(256, Math.min(65536, Math.round(args.maxBytes))) : 16384;
      return sendPcCmd(ctx, { kind: 'read_text_file', path: filePath, maxBytes, commandId });
    }

    case 'write_text_file': {
      const filePath = String(args.path || '').trim();
      if (!filePath) return { ok: false, error: 'مسار الملف مطلوب' };
      const content = String(args.content ?? '');
      const append = Boolean(args.append);
      return sendPcCmd(ctx, { kind: 'write_text_file', path: filePath, content, append, commandId });
    }

    case 'file_op': {
      const op = String(args.op || '') as 'copy' | 'move' | 'delete' | 'mkdir' | 'rename';
      const src = String(args.src || '').trim();
      const dest = typeof args.dest === 'string' && args.dest.trim() ? args.dest.trim() : undefined;
      if (!src) return { ok: false, error: 'المسار المصدر مطلوب' };
      return sendPcCmd(ctx, { kind: 'file_op', op, src, dest, commandId });
    }

    case 'window_list':
      return sendPcCmd(ctx, { kind: 'window_list', commandId });

    case 'window_focus': {
      const titleContains = String(args.titleContains || '').trim();
      if (!titleContains) return { ok: false, error: 'اسم النافذة مطلوب' };
      return sendPcCmd(ctx, { kind: 'window_focus', titleContains, commandId });
    }

    case 'window_action': {
      const titleContains = String(args.titleContains || '').trim();
      const action = String(args.action || 'minimize') as 'minimize' | 'maximize' | 'close';
      if (!titleContains) return { ok: false, error: 'اسم النافذة مطلوب' };
      return sendPcCmd(ctx, { kind: 'window_action', titleContains, action, commandId });
    }

    case 'process_list':
      return sendPcCmd(ctx, { kind: 'process_list', commandId });

    case 'process_kill': {
      const procName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
      const pid = typeof args.pid === 'number' ? Math.round(args.pid) : undefined;
      if (!procName && !pid) return { ok: false, error: 'يجب تحديد اسم العملية أو رقم PID' };
      return sendPcCmd(ctx, { kind: 'process_kill', name: procName, pid, commandId });
    }

    case 'volume_control': {
      const action = String(args.action || 'set') as 'set' | 'up' | 'down' | 'mute' | 'unmute';
      const level = typeof args.level === 'number' ? Math.max(0, Math.min(100, Math.round(args.level))) : undefined;
      return sendPcCmd(ctx, { kind: 'volume', action, level, commandId });
    }

    case 'open_url': {
      const url = String(args.url || '').trim();
      if (!url) return { ok: false, error: 'الرابط مطلوب' };
      const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
      return sendPcCmd(ctx, { kind: 'open_url', url: normalized, commandId }, 12_000);
    }

    case 'web_search': {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, error: 'عبارة البحث مطلوبة' };
      const maxResults =
        typeof args.maxResults === 'number' ? Math.max(1, Math.min(8, Math.round(args.maxResults))) : 5;
      try {
        const searchRes = await performWebSearch(query, maxResults);
        return { ok: true, result: searchRes };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'تعذّر البحث في الإنترنت حاليًا' };
      }
    }

    case 'fetch_web_page': {
      const rawUrl = String(args.url || '').trim();
      if (!rawUrl) return { ok: false, error: 'الرابط مطلوب' };
      const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8000);
        try {
          const res = await fetch(url, {
            signal: ac.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) JisrAssistant/1.0' },
          });
          const html = await res.text();
          const text = html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 5000);
          return { ok: true, result: { url, status: res.status, text } };
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'تعذّر قراءة الصفحة' };
      }
    }

    case 'search_files': {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, error: 'اسم الملف للبحث مطلوب' };
      const rootPath = typeof args.rootPath === 'string' && args.rootPath.trim() ? args.rootPath.trim() : '';
      const safeQ = query.replace(/['‘’‚‛]/g, '$&$&');
      const rootsExpr = rootPath
        ? `@('${rootPath.replace(/['‘’‚‛]/g, '$&$&')}')`
        : `@("$env:USERPROFILE\\Desktop","$env:USERPROFILE\\Downloads","$env:USERPROFILE\\Documents","$env:USERPROFILE\\Pictures","$env:USERPROFILE\\Videos")`;
      const psCmd = `$roots = ${rootsExpr} | Where-Object { Test-Path $_ }; $hits = @(); foreach ($r in $roots) { $hits += Get-ChildItem -Path $r -Recurse -ErrorAction SilentlyContinue -Filter '*${safeQ}*' | Select-Object -First 15 FullName, Name, Length, LastWriteTime }; $hits | Select-Object -First 25 | ConvertTo-Json -Compress`;
      return sendPcCmd(ctx, { kind: 'run_shell', shell: 'powershell', command: psCmd, timeoutMs: 15_000, commandId }, 18_000);
    }

    case 'launch_app': {
      const app = String(args.app || '').trim();
      if (!app) return { ok: false, error: 'اسم التطبيق مطلوب' };
      return sendPcCmd(ctx, { kind: 'launch_app', app, commandId });
    }

    case 'open_file': {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, error: 'اسم أو مسار الملف مطلوب' };
      const looksLikePath = /[\\/]/.test(query) || /^[a-z]:/i.test(query) || query.startsWith('~');
      return sendPcCmd(ctx, {
        kind: 'open_file',
        filePath: looksLikePath ? query : undefined,
        query: looksLikePath ? undefined : query,
        unrestricted: true,
        commandId,
      });
    }

    case 'media_control': {
      const action = String(args.action || 'play_pause') as
        | 'play_pause'
        | 'next'
        | 'prev'
        | 'vol_up'
        | 'vol_down'
        | 'vol_mute';
      return sendPcCmd(ctx, { kind: 'media', action, commandId });
    }

    case 'clipboard_get':
      return sendPcCmd(ctx, { kind: 'clipboard_get', commandId });

    case 'clipboard_set':
      return sendPcCmd(ctx, { kind: 'clipboard_set', text: String(args.text ?? ''), commandId });

    case 'sys_info':
      return sendPcCmd(ctx, { kind: 'sys_info', commandId });

    case 'get_pc_context':
      return sendPcCmd(ctx, {
        kind: 'get_pc_context',
        includeClipboard: args.includeClipboard !== false,
        commandId,
      });

    case 'system_quick_toggle': {
      const action = String(args.action || 'network_info') as
        | 'set_brightness'
        | 'set_theme_dark'
        | 'set_theme_light'
        | 'empty_recycle_bin'
        | 'open_settings'
        | 'network_info';
      const rawVal = args.value;
      const value =
        action === 'set_brightness'
          ? Math.max(0, Math.min(100, Number(rawVal ?? 70)))
          : rawVal !== undefined
            ? String(rawVal)
            : undefined;
      return sendPcCmd(ctx, { kind: 'system_quick_toggle', action, value, commandId });
    }

    case 'grep_files': {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, error: 'حدد كلمة أو نمط البحث في الملفات' };
      const extensions = Array.isArray(args.extensions) ? args.extensions.map((e) => String(e)) : undefined;
      return sendPcCmd(
        ctx,
        {
          kind: 'grep_files',
          query,
          dirPath: typeof args.dirPath === 'string' && args.dirPath.trim() ? args.dirPath.trim() : undefined,
          extensions,
          regex: Boolean(args.regex),
          maxMatches: typeof args.maxMatches === 'number' ? args.maxMatches : 30,
          commandId,
        },
        25_000
      );
    }

    case 'run_batch_actions': {
      const rawSteps = Array.isArray(args.steps) ? (args.steps as Array<Record<string, unknown>>) : [];
      if (rawSteps.length === 0) return { ok: false, error: 'قائمة الخطوات فارغة' };
      const mappedSteps: Array<{ kind: 'wait'; ms: number } | { kind: 'cmd'; cmd: PcQuickCommand }> = [];
      for (const s of rawSteps.slice(0, 12)) {
        const k = String(s.kind || '').trim();
        if (k === 'wait') {
          mappedSteps.push({ kind: 'wait', ms: Math.max(20, Math.min(5000, Number(s.ms ?? 250))) });
        } else if (k === 'launch_app' && s.app) {
          mappedSteps.push({ kind: 'cmd', cmd: { kind: 'launch_app', app: String(s.app) } });
        } else if (k === 'open_url' && s.url) {
          let u = String(s.url).trim();
          if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
          mappedSteps.push({ kind: 'cmd', cmd: { kind: 'open_url', url: u } });
        } else if (k === 'window_focus' && s.titleContains) {
          mappedSteps.push({ kind: 'cmd', cmd: { kind: 'window_focus', titleContains: String(s.titleContains) } });
        } else if (k === 'type_text' && s.text !== undefined) {
          mappedSteps.push({
            kind: 'cmd',
            cmd: {
              kind: 'type_text',
              text: String(s.text),
              pressEnter: Boolean(s.pressEnter),
              targetWindow: typeof s.targetWindow === 'string' ? s.targetWindow : undefined,
            },
          });
        } else if (k === 'key_combo' && Array.isArray(s.keys)) {
          mappedSteps.push({
            kind: 'cmd',
            cmd: {
              kind: 'key_combo',
              keys: s.keys.map((x) => String(x)),
              targetWindow: typeof s.targetWindow === 'string' ? s.targetWindow : undefined,
            },
          });
        } else if (k === 'ui_click' && s.elementName) {
          mappedSteps.push({
            kind: 'cmd',
            cmd: {
              kind: 'ui_click',
              elementName: String(s.elementName),
              windowTitle: typeof s.targetWindow === 'string' ? s.targetWindow : undefined,
            },
          });
        } else if (k === 'volume') {
          mappedSteps.push({
            kind: 'cmd',
            cmd: { kind: 'volume', action: 'set', level: Math.max(0, Math.min(100, Number(s.level ?? 50))) },
          });
        }
      }
      if (mappedSteps.length === 0) return { ok: false, error: 'لم يتم العثور على خطوات صالحة للتنفيذ' };
      return sendPcCmd(
        ctx,
        {
          kind: 'run_batch_actions',
          steps: mappedSteps,
          stopOnError: Boolean(args.stopOnError),
          commandId,
        },
        30_000
      );
    }

    case 'schedule_pc_timer': {
      const action = String(args.action || 'list').trim();
      const target = typeof args.target === 'string' ? args.target.trim() : undefined;

      if (action === 'list') {
        const mine = Array.from(activePcTimers.values())
          .filter((t) => t.accountId === ctx.accountId)
          .map((t) => ({ id: t.id, action: t.action, target: t.target, firesAt: t.firesAt }));
        return { ok: true, result: { count: mine.length, timers: mine } };
      }

      if (action === 'cancel') {
        let cancelled = 0;
        for (const [id, entry] of activePcTimers.entries()) {
          if (entry.accountId !== ctx.accountId) continue;
          if (!target || target === id || target === entry.action) {
            clearTimeout(entry.handle);
            activePcTimers.delete(id);
            cancelled++;
          }
        }
        await sendPcCmd(ctx, { kind: 'power', action: 'cancel_shutdown' }).catch(() => {});
        return { ok: true, result: { cancelled } };
      }

      const delayMinutes = Math.max(0.1, Math.min(720, Number(args.delayMinutes ?? 15)));
      const delayMs = Math.round(delayMinutes * 60_000);
      const timerId = `tmr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const firesAt = new Date(Date.now() + delayMs).toISOString();

      const handle = setTimeout(() => {
        activePcTimers.delete(timerId);
        if (action === 'lock' || action === 'sleep' || action === 'shutdown' || action === 'monitors_off') {
          void sendPcCmd(ctx, { kind: 'power', action }).catch(() => {});
        } else if (action === 'launch_app' && target) {
          void sendPcCmd(ctx, { kind: 'launch_app', app: target }).catch(() => {});
        } else if (action === 'open_url' && target) {
          const url = /^https?:\/\//i.test(target) ? target : `https://${target}`;
          void sendPcCmd(ctx, { kind: 'open_url', url }).catch(() => {});
        } else if (action === 'run_scene' && target) {
          const found = findSceneByQuery(ctx.db, ctx.accountId, target);
          if (found) {
            void executeJarvisScene(
              { db: ctx.db, hub: ctx.hub, accountId: ctx.accountId, directDesktopId: ctx.directDesktopId },
              found
            ).catch(() => {});
          }
        }
      }, delayMs);
      handle.unref?.();

      activePcTimers.set(timerId, {
        id: timerId,
        accountId: ctx.accountId,
        action,
        target,
        firesAt,
        handle,
      });

      return {
        ok: true,
        result: {
          timerId,
          action,
          target: target ?? null,
          delayMinutes,
          firesAt,
        },
      };
    }

    case 'save_learned_skill': {
      const triggerPhrase = String(args.triggerPhrase || '').trim();
      const summaryAr = String(args.summaryAr || '').trim();
      const rawSteps = Array.isArray(args.steps) ? (args.steps as Array<{ tool?: string; args?: Record<string, unknown> }>) : [];
      if (!triggerPhrase || !summaryAr) {
        return { ok: false, error: 'حدد عبارة التفعيل ووصف المهارة المطلوب تعلمها' };
      }
      const saved = saveExplicitLearnedSkill(ctx.db, ctx.accountId, {
        triggerPhrase,
        summaryAr,
        steps: rawSteps.map((s) => ({ tool: String(s.tool || ''), args: s.args })),
      });
      if (!saved) return { ok: false, error: 'تعذر حفظ المهارة المتعلمة' };
      return { ok: true, result: saved };
    }

    case 'list_learned_knowledge': {
      const knowledge = listLearnedKnowledge(ctx.db, ctx.accountId);
      return {
        ok: true,
        result: {
          memoriesCount: knowledge.memories.length,
          proceduresCount: knowledge.procedures.length,
          lessonsCount: knowledge.lessons.length,
          ...knowledge,
        },
      };
    }

    case 'call_me_now': {
      const topic = String(args.topic || 'تنبيه من جسر').trim();
      const delayMinutes = Math.max(0, Math.min(720, Number(args.delayMinutes ?? 0)));
      if (delayMinutes > 0) {
        const delayMs = Math.round(delayMinutes * 60_000);
        const firesAt = new Date(Date.now() + delayMs).toISOString();
        const timerId = `fcall_tmr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const handle = setTimeout(() => {
          activePcTimers.delete(timerId);
          void dispatchFreeInteractiveCall({
            accountId: ctx.accountId,
            topic,
            reason: 'reminder',
            config: ctx.config,
            hub: ctx.hub,
          }).catch(() => {});
        }, delayMs);
        handle.unref?.();
        activePcTimers.set(timerId, {
          id: timerId,
          accountId: ctx.accountId,
          action: 'call_me_now',
          target: topic,
          firesAt,
          handle,
        });
        return { ok: true, result: { scheduled: true, timerId, delayMinutes, firesAt, topic } };
      }

      const res = await dispatchFreeInteractiveCall({
        accountId: ctx.accountId,
        topic,
        reason: 'direct',
        config: ctx.config,
        hub: ctx.hub,
      });
      return { ok: res.ok, result: res };
    }

    case 'highlight_on_screen': {
      const action = (['highlight', 'island', 'clear'].includes(String(args.action))
        ? String(args.action)
        : 'highlight') as 'highlight' | 'island' | 'clear';
      const labelStr = typeof args.label === 'string' ? args.label.trim() : undefined;
      let targetText = typeof args.targetText === 'string' && args.targetText.trim() ? args.targetText.trim() : undefined;
      // If the model passed label (e.g. "لعبة Palworld هنا" or "زر التصدير هنا") without targetText,
      // automatically extract the core target name so 1-pixel UIA + Windows OCR locks onto it accurately!
      if (!targetText && labelStr && action === 'highlight') {
        const cleaned = labelStr
          .replace(/(?:لعبة|لعبه|برنامج|تطبيق|زر|أيقونة|ايقونة|ايقونه|ملف|مجلد|خانة|خانه|قائمة|قائمه|هنا|هذا|هذه|تجد|موجود|موجودة|اضغط|على|في|ال|▲|▼)/g, ' ')
          .replace(/[«»"'()،,:!?.-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned.length >= 2) targetText = cleaned;
      }
      return sendPcCmd(ctx, {
        kind: 'screen_overlay',
        action,
        targetText,
        targetWindow: typeof args.targetWindow === 'string' ? args.targetWindow : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined,
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        coordSpace: 'screenshot',
        anchor: 'center',
        label: labelStr,
        durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        commandId,
      });
    }

    case 'start_background_mission': {
      const goal = String(args.goal || '').trim();
      if (!goal) return { ok: false, error: 'وصف المهمة الخلفية مطلوب' };
      const mission = startBackgroundMission({
        db: ctx.db,
        hub: ctx.hub,
        config: ctx.config,
        accountId: ctx.accountId,
        goal,
        notifyByCall: Boolean(args.notifyByCall),
      });
      return { ok: true, result: { missionId: mission.id, status: mission.status, goal: mission.goal } };
    }

    case 'set_persona_mode': {
      const mode = (args.mode === 'pilot' || args.mode === 'engineer' ? args.mode : 'balanced') as
        | 'pilot'
        | 'balanced'
        | 'engineer';
      const saved = savePersonaMode(ctx.accountId, mode, ctx.config);
      return { ok: true, result: { personaMode: saved.personaMode } };
    }

    case 'budget_overview': {
      const overview = getBudgetOverviewForAccount(ctx.db, ctx.accountId, 'Asia/Riyadh');
      return {
        ok: true,
        result: {
          salary: overview.summary.config.monthlySalary,
          currency: overview.summary.config.currency,
          investmentTotal: overview.summary.investmentTotal,
          obligationsActualTotal: overview.summary.obligationsActualTotal,
          unusedObligationsToInvestment: overview.summary.unusedObligationsToInvestment,
          spendingThird: overview.summary.spendingThird,
          baseDailyBudget: overview.summary.baseDailyBudget,
          todayBudgetAvailable: overview.summary.todayBudgetAvailable,
          todaySpent: overview.summary.todaySpent,
          todayRemaining: overview.summary.todayRemaining,
          tomorrowProjectedBudget: overview.summary.tomorrowProjectedBudget,
          totalWalletsBalance: overview.summary.totalWalletsBalance,
          wallets: overview.summary.walletStats,
        },
      };
    }

    case 'budget_add_expense': {
      const title = String(args.title || '').trim();
      const amount = Number(args.amount || 0);
      if (!title || !(amount > 0)) {
        return { ok: false, error: 'يرجى تحديد وصف ومبلغ صحيح للمصروف' };
      }
      const necessity =
        args.necessity === 'essential' || args.necessity === 'unnecessary' ? args.necessity : 'optional';
      const rec = recordBudgetExpenseForAccount(ctx.db, ctx.accountId, {
        title,
        amount,
        category: typeof args.category === 'string' ? args.category : 'عام',
        necessity,
        walletNameQuery: typeof args.walletName === 'string' ? args.walletName : undefined,
      });
      const overview = getBudgetOverviewForAccount(ctx.db, ctx.accountId, 'Asia/Riyadh');
      return {
        ok: true,
        result: {
          expenseId: rec.expenseId,
          walletName: rec.walletName,
          todaySpent: overview.summary.todaySpent,
          todayRemaining: overview.summary.todayRemaining,
          tomorrowProjectedBudget: overview.summary.tomorrowProjectedBudget,
          currency: overview.summary.config.currency,
        },
      };
    }

    case 'power_action': {
      const action = String(args.action || 'lock') as
        | 'lock'
        | 'sleep'
        | 'shutdown'
        | 'restart'
        | 'monitors_off'
        | 'cancel_shutdown';
      return sendPcCmd(ctx, { kind: 'power', action, commandId });
    }

    default:
      return { ok: false, error: `الأداة غير معروفة: ${name}` };
  }
}

export async function resolvePendingConfirmation(
  ctx: PcToolContext,
  token: string,
  approve: boolean
): Promise<{
  ok: boolean;
  cancelled?: boolean;
  name?: string;
  label?: string;
  summary?: string;
  result?: unknown;
  error?: string;
}> {
  const pending = consumePendingConfirmation(token, ctx.accountId);
  if (!pending) {
    return { ok: false, error: 'انتهت صلاحية طلب التأكيد أو تم استخدامه مسبقًا' };
  }
  const label = getToolArabicLabel(pending.name, pending.args);
  if (!approve) {
    return {
      ok: true,
      cancelled: true,
      name: pending.name,
      label,
      summary: pending.summary,
    };
  }
  const res = await executePcTool(ctx, pending.name, pending.args, { confirmed: true });
  return {
    ok: res.ok,
    name: pending.name,
    label,
    summary: pending.summary,
    result: res.result,
    error: res.error,
  };
}
