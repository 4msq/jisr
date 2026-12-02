import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { EmailDraftDto } from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import {
  deleteMailConfig,
  fetchRecentEmails,
  getMailConfig,
  MAIL_PROVIDER_DEFAULTS,
  saveMailConfig,
  sendSmtpEmail,
} from '../mail/mailClient.js';

interface RawDraftRow {
  id: string;
  account_id: string;
  to_addr: string;
  subject: string;
  body: string;
  in_reply_to: string | null;
  status: 'pending' | 'sent' | 'cancelled';
  created_at: string;
  sent_at: string | null;
}

function rowToDraft(r: RawDraftRow): EmailDraftDto {
  return {
    id: r.id,
    to: r.to_addr,
    subject: r.subject,
    body: r.body,
    inReplyTo: r.in_reply_to,
    status: r.status,
    createdAt: r.created_at,
    sentAt: r.sent_at,
  };
}

export function createEmailDraft(
  db: Db,
  accountId: string,
  input: { to: string; subject: string; body: string; inReplyTo?: string | null }
): EmailDraftDto {
  const id = newId();
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO mail_drafts (id, account_id, to_addr, subject, body, in_reply_to, status, created_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`
  ).run(id, accountId, input.to.trim(), input.subject.trim(), input.body.trim(), input.inReplyTo ?? null, nowIso);
  return {
    id,
    to: input.to.trim(),
    subject: input.subject.trim(),
    body: input.body.trim(),
    inReplyTo: input.inReplyTo ?? null,
    status: 'pending',
    createdAt: nowIso,
    sentAt: null,
  };
}

export async function approveAndSendEmailDraft(
  db: Db,
  accountId: string,
  draftId: string
): Promise<{ ok: boolean; draft?: EmailDraftDto; messageId?: string; error?: string }> {
  const row = db
    .prepare('SELECT * FROM mail_drafts WHERE id = ? AND account_id = ?')
    .get(draftId, accountId) as RawDraftRow | undefined;
  if (!row) return { ok: false, error: 'المسودة غير موجودة' };
  if (row.status === 'sent') return { ok: true, draft: rowToDraft(row) };

  const cfg = getMailConfig(accountId);
  if (!cfg) {
    return { ok: false, error: 'لم يتم ربط البريد الإلكتروني بعد — أضف بريدك في إعدادات جسر.' };
  }

  try {
    const res = await sendSmtpEmail(cfg, {
      to: row.to_addr,
      subject: row.subject,
      body: row.body,
      inReplyTo: row.in_reply_to,
    });
    const sentAt = new Date().toISOString();
    db.prepare(`UPDATE mail_drafts SET status = 'sent', sent_at = ? WHERE id = ?`).run(sentAt, draftId);
    return {
      ok: true,
      messageId: res.messageId,
      draft: { ...rowToDraft(row), status: 'sent', sentAt },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذّر إرسال البريد الإلكتروني' };
  }
}

const configSchema = z.object({
  provider: z.enum(['gmail', 'outlook', 'icloud', 'custom']).default('gmail'),
  email: z.string().email(),
  password: z.string().min(4).max(200),
  imapHost: z.string().max(180).optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  smtpHost: z.string().max(180).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
});

const draftSchema = z.object({
  to: z.string().min(3).max(200),
  subject: z.string().min(1).max(250),
  body: z.string().min(1).max(20_000),
  inReplyTo: z.string().max(250).nullable().optional(),
});

export function registerMailRoutes(app: FastifyInstance, db: Db) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/mail/config', { preHandler: requireAccount }, async (req) => {
    const cfg = getMailConfig(req.device!.accountId!);
    if (!cfg) return { configured: false };
    return {
      configured: true,
      provider: cfg.provider,
      email: cfg.email,
      imapHost: cfg.imapHost,
      imapPort: cfg.imapPort,
      smtpHost: cfg.smtpHost,
      smtpPort: cfg.smtpPort,
      updatedAt: cfg.updatedAt,
    };
  });

  app.put('/api/mail/config', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = configSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات البريد الإلكتروني غير مكتملة أو غير صالحة' });
    }
    const d = parsed.data;
    const preset = d.provider !== 'custom' ? MAIL_PROVIDER_DEFAULTS[d.provider] : null;
    const saved = saveMailConfig(req.device!.accountId!, {
      provider: d.provider,
      email: d.email.trim(),
      password: d.password.trim(),
      imapHost: d.imapHost?.trim() || preset?.imapHost || 'imap.gmail.com',
      imapPort: d.imapPort || preset?.imapPort || 993,
      smtpHost: d.smtpHost?.trim() || preset?.smtpHost || 'smtp.gmail.com',
      smtpPort: d.smtpPort || preset?.smtpPort || 465,
    });
    return { ok: true, configured: true, email: saved.email, provider: saved.provider };
  });

  app.delete('/api/mail/config', { preHandler: requireAccount }, async (req) => {
    deleteMailConfig(req.device!.accountId!);
    return { ok: true, configured: false };
  });

  app.get('/api/mail/inbox', { preHandler: requireAccount }, async (req, reply) => {
    const cfg = getMailConfig(req.device!.accountId!);
    if (!cfg) {
      return reply.code(400).send({ error: 'لم يتم ربط البريد الإلكتروني بعد — أضفه من إعدادات جسر.' });
    }
    const q = (req.query || {}) as { limit?: string };
    const limit = Math.max(1, Math.min(20, Number(q.limit) || 8));
    try {
      const items = await fetchRecentEmails(cfg, limit);
      return { ok: true, email: cfg.email, items };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : 'تعذّر قراءة صندوق الوارد' });
    }
  });

  app.get('/api/mail/drafts', { preHandler: requireAccount }, async (req) => {
    const rows = db
      .prepare('SELECT * FROM mail_drafts WHERE account_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(req.device!.accountId!) as unknown as RawDraftRow[];
    return { items: rows.map(rowToDraft) };
  });

  app.post('/api/mail/drafts', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = draftSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات مسودة البريد غير صالحة' });
    }
    const draft = createEmailDraft(db, req.device!.accountId!, parsed.data);
    return { ok: true, draft };
  });

  app.post('/api/mail/drafts/:id/send', { preHandler: requireAccount }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await approveAndSendEmailDraft(db, req.device!.accountId!, id);
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return res;
  });

  app.delete('/api/mail/drafts/:id', { preHandler: requireAccount }, async (req) => {
    const { id } = req.params as { id: string };
    db.prepare(`UPDATE mail_drafts SET status = 'cancelled' WHERE id = ? AND account_id = ?`).run(
      id,
      req.device!.accountId!
    );
    return { ok: true };
  });
}
