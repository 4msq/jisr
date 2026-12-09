import type { PcToolContext } from './pcTools.js';

const DEICTIC_CONTEXT_RE =
  /(?:هذا|هذه|ذي|هذا\s*الملف|الملف\s*المفتوح|الشاشة|الشاشه|النافذة|النافذه|البرنامج\s*المفتوح|اللي\s*فاتح|اللي\s*نسخت|الحافظة|الحافظه|الموجود|قدامي|أمامي|على\s*الشاشة|لخّص|لخص|ترجم|اقرأ\s*هذا|ارسل\s*هذا|أرسل\s*هذا|انسخ\s*هذا|احفظ\s*هذا|عدّل\s*هذا|عدل\s*هذا|وش\s*فاتح|ايش\s*فاتح|ايش\s*قدامي|this\s+file|this\s+window|what'?s\s+open|summarize\s+this|send\s+this|translate\s+this|clipboard)/i;

const CACHE_TTL_MS = 4_000;
const snapshotCache = new Map<string, { block: string; expiresAt: number }>();

export function needsSmartPcContext(text: string): boolean {
  return DEICTIC_CONTEXT_RE.test(String(text || ''));
}

export async function buildSmartPcContextBlock(
  ctx: PcToolContext,
  opts: { force?: boolean; userText?: string } = {}
): Promise<string> {
  if (!opts.force && opts.userText && !needsSmartPcContext(opts.userText)) {
    return '';
  }

  const cacheKey = `${ctx.accountId}:${ctx.directDesktopId || 'any'}`;
  const cached = snapshotCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.block;
  }

  const lines: string[] = [];

  // 1. Live PC Context (active window, open windows, clipboard) with tight 2.5s budget
  try {
    const pcRes = ctx.directDesktopId
      ? await ctx.hub.executePcCommandOnDesktop(
          ctx.directDesktopId,
          'assistant',
          { kind: 'get_pc_context', includeClipboard: true },
          2500
        )
      : await ctx.hub.executePcCommandForAccount(
          ctx.accountId,
          { kind: 'get_pc_context', includeClipboard: true },
          2500
        );

    if (pcRes.ok && pcRes.data) {
      const d = pcRes.data as {
        activeWindow?: { title?: string; process?: string };
        openWindows?: Array<{ title?: string; process?: string }>;
        clipboard?: string;
        sysInfo?: { cpuPct?: number; ramPct?: number };
      };
      if (d.activeWindow?.title || d.activeWindow?.process) {
        lines.push(
          `- النافذة النشطة حاليًا على الكمبيوتر: «${d.activeWindow.title || ''}» (${d.activeWindow.process || ''})`
        );
      }
      if (Array.isArray(d.openWindows) && d.openWindows.length > 0) {
        const titles = d.openWindows
          .slice(0, 6)
          .map((w) => w.title || w.process)
          .filter(Boolean)
          .join(' | ');
        if (titles) lines.push(`- النوافذ المفتوحة: ${titles}`);
      }
      if (typeof d.clipboard === 'string' && d.clipboard.trim()) {
        lines.push(`- محتوى الحافظة الآن: «${d.clipboard.trim().slice(0, 260)}»`);
      }
    }
  } catch {
    // PC offline or busy — gracefully continue with DB context
  }

  // 2. Latest files from downloads_catalog (instant SQLite lookup)
  try {
    const recentFiles = ctx.db
      .prepare(
        `SELECT name, device_kind, local_ref FROM downloads_catalog
         WHERE account_id = ? AND deleted_at IS NULL
         ORDER BY completed_at DESC LIMIT 3`
      )
      .all(ctx.accountId) as Array<{ name: string; device_kind: string; local_ref: string | null }>;
    if (recentFiles.length > 0) {
      const fileList = recentFiles.map((f) => `${f.name} (${f.device_kind === 'desktop' ? 'الكمبيوتر' : 'الجوال'})`).join('، ');
      lines.push(`- آخر الملفات المتداولة: ${fileList}`);
    }
  } catch {
    // ignore
  }

  // 3. Latest synced clipboard entry if live PC clipboard wasn't available
  if (!lines.some((l) => l.includes('الحافظة'))) {
    try {
      const clip = ctx.db
        .prepare('SELECT text FROM clipboard_entries WHERE account_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(ctx.accountId) as { text: string } | undefined;
      if (clip?.text?.trim()) {
        lines.push(`- آخر نص في الحافظة المتزامنة: «${clip.text.trim().slice(0, 220)}»`);
      }
    } catch {
      // ignore
    }
  }

  const block =
    lines.length > 0
      ? `[السياق الحي للكمبيوتر الآن — افهم المقصود بـ"هذا/الملف/الشاشة" ونفّذ مباشرة بدون أسئلة زائدة]\n${lines.join('\n')}`
      : '';

  snapshotCache.set(cacheKey, { block, expiresAt: Date.now() + CACHE_TTL_MS });
  return block;
}
