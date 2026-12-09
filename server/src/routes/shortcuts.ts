import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import { makeAuthPreHandler } from '../auth.js';
import { hashToken } from '../crypto.js';
import { buildDailyBriefing } from './briefing.js';
import { saveClipboardEntry } from './clipboard.js';
import { runGeminiAgentLoop } from '../assistant/gemini.js';
import { buildJisrShortcutPlist } from './shortcutBuilder.js';

// Short-lived in-memory conversation context for multi-turn iOS Shortcut voice loops
const shortcutSessions = new Map<
  string,
  { history: Array<{ role: 'user' | 'assistant'; text: string }>; updatedAt: number }
>();

function pruneShortcutSessions() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [sid, sess] of shortcutSessions.entries()) {
    if (sess.updatedAt < cutoff) shortcutSessions.delete(sid);
  }
}

const HANGUP_RE =
  /^(?:يا\s*جسر\s+)?(?:(?:اقفل|أقفل|قفل|سكر|سكّر|انهي|أنهِ|إنهاء|انهاء|وقف|أوقف|اغلق|أغلق)\s*(?:ال)?(?:مكالمة|مكالمه|المحادثة|المحادثه|الصوت|الجلسة|الجلسه|الاختصار)|مع السلامة|خلاص(?: شكرًا| شكرا| يكفي)?|شكرًا جسر|شكرا جسر|وقف الاستماع|باي|وداعًا|وداعا)[\s.!؟،]*$/i;

function parseDirectCallIntent(rawText: string): { contactQuery: string; phoneNumber: string } | null {
  const text = rawText
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/^يا\s*جسر[\s،,:.-]*/i, '')
    .trim();

  // Matches: اتصل بـ X / اتصل على X / اتصل بالرقم X / دق على X / كلم X / call X
  const m = text.match(
    /^(?:اتصل|اتّصل|تواصل|دق|رن|كلم|كلّم|call)\s+(?:على|علي|بـ|ب|بالرقم|برقم|على\s+رقم|على\s+الرقم|بشخص\s+اسمه|على\s+شخص\s+اسمه)?\s*(.+)$/i
  );
  if (!m) return null;

  let target = m[1]
    .replace(/^(?:بـ|على|علي|رقم|الرقم|شخص\s+اسمه|جهة\s+الاتصال)\s+/i, '')
    .replace(/(?:في\s+جهات\s+الاتصال|في\s+جهة\s+اتصالي|من\s+جهات\s+الاتصال|بالجوال|على\s+الجوال|لو\s+سمحت|الحين|الآن|اللحين)$/i, '')
    .replace(/[؟?!.،,]+$/g, '')
    .trim();

  // Strip Arabic attached "ب" prefix only when preceded by "اتصل " with no space (e.g., "اتصل بأحمد" -> "أحمد")
  if (/^اتصل\s+ب[^\s]/i.test(text) && target.startsWith('ب') && target.length > 2 && !/^بدر|^بندر|^باسل|^باسم|^بشرى|^بيان/.test(target)) {
    target = target.slice(1).trim();
  }
  if (!target) return null;

  // Normalize Arabic-Indic digits to ASCII digits
  const asciiDigits = target.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const digitsOnly = asciiDigits.replace(/[\s()-]/g, '');
  if (/^\+?\d{6,15}$/.test(digitsOnly)) {
    return { contactQuery: '', phoneNumber: digitsOnly };
  }

  return { contactQuery: target, phoneNumber: '' };
}

function getOrMintShortcutToken(db: Db, accountId: string, forceRegenerate = false): {
  token: string;
  createdAt: string;
  lastUsedAt: string | null;
} {
  if (!forceRegenerate) {
    const existing = db
      .prepare('SELECT token_plain, created_at, last_used_at FROM shortcut_tokens WHERE account_id = ?')
      .get(accountId) as { token_plain: string; created_at: string; last_used_at: string | null } | undefined;
    if (existing) {
      return {
        token: existing.token_plain,
        createdAt: existing.created_at,
        lastUsedAt: existing.last_used_at,
      };
    }
  }

  const token = `jisr_sc_${crypto.randomBytes(20).toString('hex')}`;
  const tokenHash = hashToken(token);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO shortcut_tokens (account_id, token_hash, token_plain, created_at, last_used_at)
     VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(account_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       token_plain = excluded.token_plain,
       created_at = excluded.created_at,
       last_used_at = NULL`
  ).run(accountId, tokenHash, token, nowIso);

  return { token, createdAt: nowIso, lastUsedAt: null };
}

function authenticateShortcutKey(db: Db, rawKey: string | undefined): { accountId: string } | null {
  const key = (rawKey || '').trim();
  if (!key) return null;
  const h = hashToken(key);
  const row = db
    .prepare('SELECT account_id FROM shortcut_tokens WHERE token_hash = ?')
    .get(h) as { account_id: string } | undefined;
  if (!row) return null;
  db.prepare('UPDATE shortcut_tokens SET last_used_at = ? WHERE account_id = ?').run(
    new Date().toISOString(),
    row.account_id
  );
  return { accountId: row.account_id };
}

export function registerShortcutRoutes(app: FastifyInstance, db: Db, hub: WsHub, config: ServerConfig) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/shortcuts/status', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const info = getOrMintShortcutToken(db, accountId, false);
    const baseUrl = (config.tailscaleUrl || config.lanUrl || config.publicUrl || `http://127.0.0.1:${config.port}`).replace(/\/+$/, '');
    const endpointUrl = `${baseUrl}/api/shortcuts/run`;
    const downloadUrl = `${baseUrl}/api/shortcuts/download?key=${encodeURIComponent(info.token)}`;
    return {
      ok: true,
      key: info.token,
      createdAt: info.createdAt,
      lastUsedAt: info.lastUsedAt,
      endpointUrl,
      downloadUrl,
      presets: [
        {
          id: 'siri_loop',
          title: 'مكالمة «جسر» المستمرة عبر Siri + الاتصال بجهات الاتصال',
          description:
            'تقول «يا سيري، جسر» حتى والتطبيق مغلق: يحادثك باستمرار، يتصل بجهات اتصالك بدقة، ويغلق تلقائيًا عند قول «أنهِ المكالمة».',
          bodyTemplate: { text: '<النص المملى>', sessionId: 'siri-main' },
        },
        {
          id: 'clip_to_pc',
          title: 'إرسال حافظة الآيفون للكمبيوتر بضغطة زر',
          description: 'ينسخ ما في حافظة الآيفون مباشرة إلى حافظة الويندوز لتلصقه بـ Ctrl+V.',
          bodyTemplate: { action: 'clipboard_send', text: '<الحافظة>' },
        },
        {
          id: 'morning_briefing',
          title: 'موجز الصباح من جسر',
          description: 'يقرأ لك الطقس ومواعيدك اليوم وآخر ملفاتك وحالة الكمبيوتر.',
          bodyTemplate: { action: 'briefing' },
        },
        {
          id: 'lock_pc',
          title: 'قفل الكمبيوتر فورًا',
          description: 'يقفل شاشة الويندوز بضغطة واحدة من زر الأكشن أو شاشة القفل.',
          bodyTemplate: { action: 'lock' },
        },
      ],
    };
  });

  app.post('/api/shortcuts/token', { preHandler: requireAccount }, async (req) => {
    const info = getOrMintShortcutToken(db, req.device!.accountId!, true);
    return { ok: true, key: info.token, createdAt: info.createdAt };
  });

  app.delete('/api/shortcuts/token', { preHandler: requireAccount }, async (req) => {
    db.prepare('DELETE FROM shortcut_tokens WHERE account_id = ?').run(req.device!.accountId!);
    return { ok: true };
  });

  // Download pre-configured Jisr.shortcut file with the user's exact LAN URL & API key embedded
  app.get('/api/shortcuts/download', async (req, reply) => {
    const query = (req.query || {}) as { key?: string };
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const rawKey = (query.key || bearer || '').trim();
    const authed = authenticateShortcutKey(db, rawKey);
    if (!authed) {
      return reply.code(401).send({ ok: false, error: 'مفتاح الاختصار غير صالح' });
    }
    const baseUrl = (config.tailscaleUrl || config.lanUrl || config.publicUrl || `http://127.0.0.1:${config.port}`).replace(/\/+$/, '');
    const endpointUrl = `${baseUrl}/api/shortcuts/run`;
    const xml = buildJisrShortcutPlist({
      endpointUrl,
      shortcutKey: rawKey,
      sessionId: 'siri-main',
    });
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', 'attachment; filename="Jisr.shortcut"')
      .header('Cache-Control', 'no-store')
      .send(xml);
  });

  app.post('/api/shortcuts/run', async (req, reply) => {
    const headers = req.headers;
    const query = (req.query || {}) as { key?: string; format?: string };
    const authHeader = typeof headers.authorization === 'string' ? headers.authorization : '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const headerKey = typeof headers['x-jisr-shortcut-key'] === 'string' ? headers['x-jisr-shortcut-key'].trim() : '';
    const rawKey = headerKey || bearer || query.key || '';

    const authed = authenticateShortcutKey(db, rawKey);
    if (!authed) {
      return reply.code(401).send({ ok: false, error: 'مفتاح اختصار iOS غير صالح — انسخه من إعدادات جسر.' });
    }

    const body = (req.body || {}) as {
      action?: string;
      text?: string;
      sessionId?: string;
      tz?: string;
      city?: string;
      format?: 'json' | 'text';
    };
    const wantPlainText = query.format === 'text' || body.format === 'text';

    const sendResult = (payload: {
      ok: boolean;
      spokenText: string;
      endCall?: boolean;
      iphoneAction?: 'none' | 'call_contact';
      contactQuery?: string;
      phoneNumber?: string;
      data?: unknown;
    }) => {
      if (wantPlainText) {
        return reply.type('text/plain; charset=utf-8').send(payload.spokenText);
      }
      return {
        ok: payload.ok,
        spokenText: payload.spokenText,
        endCall: Boolean(payload.endCall),
        endCallText: payload.endCall ? 'yes' : 'no',
        iphoneAction: payload.iphoneAction || 'none',
        contactQuery: payload.contactQuery || '',
        phoneNumber: payload.phoneNumber || '',
        ...(payload.data !== undefined ? { data: payload.data } : {}),
      };
    };

    const action = (body.action || '').trim().toLowerCase();
    const accountId = authed.accountId;
    const accRow = db.prepare('SELECT timezone FROM accounts WHERE id = ?').get(accountId) as
      | { timezone?: string }
      | undefined;
    const tz = body.tz?.trim() || accRow?.timezone || 'Asia/Riyadh';

    // 1. Instant direct actions (zero AI latency)
    if (action === 'lock' || action === 'sleep' || action === 'monitors_off') {
      const res = await hub.executePcCommandForAccount(accountId, {
        kind: 'power',
        action: action as 'lock' | 'sleep' | 'monitors_off',
      });
      const label = action === 'lock' ? 'قفل الكمبيوتر' : action === 'sleep' ? 'وضع السكون' : 'إطفاء الشاشات';
      return sendResult({
        ok: res.ok,
        spokenText: res.ok ? `تم ${label} بنجاح.` : res.error || `تعذّر ${label}.`,
        endCall: true,
        data: res.data,
      });
    }

    if (action === 'mute' || action === 'play_pause') {
      const res = await hub.executePcCommandForAccount(accountId, {
        kind: 'media',
        action: action === 'mute' ? 'vol_mute' : 'play_pause',
      });
      return sendResult({
        ok: res.ok,
        spokenText: res.ok
          ? action === 'mute'
            ? 'تم كتم صوت الكمبيوتر.'
            : 'تم تشغيل أو إيقاف الوسائط على الكمبيوتر.'
          : res.error || 'الكمبيوتر غير متصل.',
      });
    }

    if (action === 'clipboard_send') {
      const clipText = String(body.text || '').trim();
      if (!clipText) {
        return sendResult({ ok: false, spokenText: 'حافظة الآيفون فارغة.' });
      }
      const { entry, changed } = saveClipboardEntry(db, {
        accountId,
        sourceDeviceId: 'ios_shortcut',
        sourceDeviceName: 'اختصار iOS',
        sourceKind: 'phone',
        text: clipText,
      });
      if (changed) {
        hub.sendToAccountAllDevices(accountId, { type: 'clipboard.updated', entry });
      }
      const pcRes = await hub.executePcCommandForAccount(accountId, { kind: 'clipboard_set', text: clipText }, 6_000);
      return sendResult({
        ok: true,
        spokenText: pcRes.ok
          ? 'تم نسخ النص إلى حافظة الكمبيوتر فورًا.'
          : 'تم حفظ النص في حافظة جسر، وسيصل للكمبيوتر فور اتصاله.',
        endCall: true,
        data: { entry, pushedToPc: pcRes.ok },
      });
    }

    if (action === 'clipboard_get') {
      const pcRes = await hub.executePcCommandForAccount(accountId, { kind: 'clipboard_get' }, 6_000);
      const text = String(pcRes.data?.text ?? '');
      return sendResult({
        ok: pcRes.ok,
        spokenText: pcRes.ok ? (text || 'حافظة الكمبيوتر فارغة حاليًا.') : pcRes.error || 'الكمبيوتر غير متصل.',
        data: { text },
      });
    }

    if (action === 'briefing') {
      const briefing = await buildDailyBriefing(db, hub, accountId, { tz, city: body.city });
      return sendResult({
        ok: true,
        spokenText: briefing.spokenSummaryAr,
        data: briefing,
      });
    }

    if (action === 'sys_info') {
      const res = await hub.executePcCommandForAccount(accountId, { kind: 'sys_info' }, 8_000);
      if (!res.ok || !res.data) {
        return sendResult({ ok: false, spokenText: res.error || 'الكمبيوتر غير متصل حاليًا.' });
      }
      const d = res.data as Record<string, unknown>;
      return sendResult({
        ok: true,
        spokenText: `المعالج عند ${d.cpuPct ?? 0}%، والذاكرة ${d.ramPct ?? 0}%، والكمبيوتر متصل ويعمل بشكل طبيعي.`,
        data: d,
      });
    }

    // 2. Natural-language Siri / Shortcut conversation turn
    const userText = String(body.text || '').trim();
    if (!userText) {
      return sendResult({
        ok: true,
        spokenText: 'أهلًا، أنا جسر. كيف أساعدك؟',
        endCall: false,
      });
    }

    const sessionKey = `${accountId}:${String(body.sessionId || 'default').slice(0, 64)}`;

    // 2a. Instant deterministic hangup detection (<5ms, zero AI delay!)
    if (HANGUP_RE.test(userText)) {
      shortcutSessions.delete(sessionKey);
      return sendResult({
        ok: true,
        spokenText: 'حاضر، أنا في خدمتك وقت ما تناديني.',
        endCall: true,
        iphoneAction: 'none',
      });
    }

    // 2b. Instant deterministic iPhone Contact / Phone Number Dialing (100% surgical precision!)
    const directCall = parseDirectCallIntent(userText);
    if (directCall) {
      const targetLabel = directCall.contactQuery || directCall.phoneNumber;
      shortcutSessions.delete(sessionKey);
      return sendResult({
        ok: true,
        spokenText: `حاضر، جارٍ الاتصال بـ ${targetLabel}.`,
        endCall: true,
        iphoneAction: 'call_contact',
        contactQuery: directCall.contactQuery,
        phoneNumber: directCall.phoneNumber,
      });
    }

    // 2c. Full Gemini AI loop with multi-turn Shortcut session memory
    pruneShortcutSessions();
    const sess = shortcutSessions.get(sessionKey) ?? { history: [], updatedAt: Date.now() };
    const aiRes = await runGeminiAgentLoop({
      ctx: { hub, db, accountId, config },
      userText,
      history: sess.history,
      nowIso: new Date().toISOString(),
      tz,
      maxTurns: 6,
    });

    if (!aiRes) {
      return sendResult({ ok: false, spokenText: 'مفتاح Gemini AI غير مُعد على خادم جسر.', endCall: true });
    }

    const calledEndCall = aiRes.steps.some((s) => s.tool === 'end_voice_call' && s.ok);
    const callStep = aiRes.steps.find((s) => s.tool === 'iphone_call_contact' && s.ok);
    let iphoneAction: 'none' | 'call_contact' = 'none';
    let contactQuery = '';
    let phoneNumber = '';

    if (callStep) {
      iphoneAction = 'call_contact';
      const detail = String(callStep.detail || '').trim();
      if (/^\+?\d{6,15}$/.test(detail.replace(/[\s()-]/g, ''))) {
        phoneNumber = detail.replace(/[^\d+]/g, '');
      } else {
        contactQuery = detail;
      }
    }

    // Strip markdown symbols so Siri speaks smoothly
    const spokenText = aiRes.text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/[*_`#>-]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (calledEndCall || iphoneAction === 'call_contact') {
      shortcutSessions.delete(sessionKey);
    } else {
      sess.history.push({ role: 'user', text: userText });
      sess.history.push({ role: 'assistant', text: spokenText || aiRes.text });
      sess.history = sess.history.slice(-10);
      sess.updatedAt = Date.now();
      shortcutSessions.set(sessionKey, sess);
    }

    return sendResult({
      ok: true,
      spokenText: spokenText || 'تم تنفيذ طلبك بنجاح.',
      endCall: calledEndCall || iphoneAction === 'call_contact',
      iphoneAction,
      contactQuery,
      phoneNumber,
      data: {
        text: aiRes.text,
        steps: aiRes.steps,
        model: aiRes.model,
      },
    });
  });

  /**
   * Apple Shortcuts / iPhone Share Sheet info endpoint: returns personal Share Sheet URL & token.
   */
  app.get('/api/shortcuts/share-info', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const info = getOrMintShortcutToken(db, accountId, false);
    const baseUrl = (config.tailscaleUrl || config.lanUrl || config.publicUrl || `http://127.0.0.1:${config.port}`).replace(/\/+$/, '');
    return {
      ok: true,
      shareUrl: `${baseUrl}/api/shortcuts/share`,
      token: info.token,
      stepsAr: [
        'افتح تطبيق الاختصارات (Shortcuts) في الآيفون واضغط + لإنشاء اختصار جديد باسم «أرسل لجسر».',
        'فعّل خيار «إظهار في ورقة المشاركة (Show in Share Sheet)» واستقبل الصور والملفات والروابط والنصوص.',
        'أضف إجراء Get Contents of URL بالطريقة POST إلى الرابط أعلاه، وأضف ترويسة x-jisr-key بالمفتاح، ومرّر fileName و contentBase64 أو url أو text.',
      ],
    };
  });

  /**
   * Direct iPhone Share Sheet -> PC endpoint!
   * Accepts:
   * - File / Photo / PDF (`fileName` + `contentBase64`, optional `openAfterSave` default true)
   * - URL (`url` or `text` starting with http/https -> opens directly on PC screen + copies to clipboard)
   * - Plain Text (`text` -> copies directly to PC clipboard)
   */
  app.post('/api/shortcuts/share', async (req, reply) => {
    const query = (req.query || {}) as { key?: string };
    const body = (req.body || {}) as {
      key?: string;
      fileName?: string;
      contentBase64?: string;
      url?: string;
      text?: string;
      openAfterSave?: boolean;
      destFolder?: string;
    };
    const rawKey = String(req.headers['x-jisr-key'] || query.key || body.key || '').trim();
    const auth = authenticateShortcutKey(db, rawKey);
    if (!auth) {
      return reply.code(401).send({ ok: false, error: 'مفتاح اختصار جسر غير صالح' });
    }

    const accountId = auth.accountId;
    const openAfterSave = body.openAfterSave !== false;

    // 1. File / Photo / PDF share
    if (body.contentBase64 && typeof body.contentBase64 === 'string') {
      const cleanB64 = body.contentBase64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleanB64, 'base64');
      if (buf.length === 0) {
        return reply.code(400).send({ ok: false, error: 'الملف المرسل فارغ' });
      }
      if (buf.length > 25 * 1024 * 1024) {
        return reply.code(413).send({ ok: false, error: 'حجم الملف يتجاوز 25 ميجابايت' });
      }
      const fileName = String(body.fileName || `iphone-share-${Date.now()}.bin`).trim();
      const uploadId = `share_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const CHUNK_SIZE = 180 * 1024;
      let lastRes: { ok: boolean; data?: Record<string, unknown>; error?: string } = { ok: false };

      for (let offset = 0; offset < buf.length; offset += CHUNK_SIZE) {
        const slice = buf.subarray(offset, Math.min(buf.length, offset + CHUNK_SIZE));
        const eof = offset + slice.length >= buf.length;
        lastRes = await hub.executePcCommandForAccount(
          accountId,
          {
            kind: 'write_file_chunk',
            uploadId,
            fileName,
            offset,
            b64: slice.toString('base64'),
            eof,
            destFolder: body.destFolder,
            openAfterSave: eof ? openAfterSave : false,
          },
          20_000
        );
        if (!lastRes.ok) {
          return reply.code(502).send({ ok: false, error: lastRes.error || 'تعذّر حفظ الملف على الكمبيوتر' });
        }
      }

      return {
        ok: true,
        mode: 'file',
        fileName,
        bytes: buf.length,
        openedOnPc: openAfterSave,
        spokenText: openAfterSave
          ? `تم إرسال وفتح «${fileName}» على شاشة الكمبيوتر بنجاح.`
          : `تم حفظ «${fileName}» في الكمبيوتر بنجاح.`,
        data: lastRes.data,
      };
    }

    // 2. URL share -> open on PC screen immediately
    const rawUrl = String(body.url || (typeof body.text === 'string' && /^https?:\/\/\S+$/i.test(body.text.trim()) ? body.text.trim() : '')).trim();
    if (rawUrl) {
      const { entry } = saveClipboardEntry(db, {
        accountId,
        sourceDeviceId: 'ios_share',
        sourceDeviceName: 'مشاركة الآيفون',
        sourceKind: 'phone',
        text: rawUrl,
      });
      hub.sendToAccountAllDevices(accountId, { type: 'clipboard.updated', entry });
      const pcRes = await hub.executePcCommandForAccount(accountId, { kind: 'open_url', url: rawUrl }, 12_000);
      return {
        ok: pcRes.ok,
        mode: 'url',
        url: rawUrl,
        spokenText: pcRes.ok ? 'تم فتح الرابط فورًا على شاشة الكمبيوتر.' : pcRes.error || 'تعذّر فتح الرابط على الكمبيوتر',
      };
    }

    // 3. Plain text share -> copy to PC clipboard
    const rawText = String(body.text || '').trim();
    if (rawText) {
      const { entry } = saveClipboardEntry(db, {
        accountId,
        sourceDeviceId: 'ios_share',
        sourceDeviceName: 'مشاركة الآيفون',
        sourceKind: 'phone',
        text: rawText,
      });
      hub.sendToAccountAllDevices(accountId, { type: 'clipboard.updated', entry });
      const pcRes = await hub.executePcCommandForAccount(accountId, { kind: 'clipboard_set', text: rawText }, 10_000);
      return {
        ok: true,
        mode: 'text',
        copiedToPc: pcRes.ok,
        spokenText: 'تم نسخ النص إلى حافظة الكمبيوتر بنجاح.',
      };
    }

    return reply.code(400).send({ ok: false, error: 'أرسل ملفًا (contentBase64) أو رابطًا (url) أو نصًا (text)' });
  });
}
