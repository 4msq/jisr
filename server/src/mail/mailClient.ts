import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';
import type { EmailSummaryDto } from '@jisr/shared';
import { REPO_ROOT } from '../config.js';

export type MailProviderPreset = 'gmail' | 'outlook' | 'icloud' | 'custom';

export interface StoredMailConfig {
  provider: MailProviderPreset;
  email: string;
  password: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  updatedAt: string;
}

const MAIL_SETTINGS_FILE = path.join(REPO_ROOT, 'data', 'mail-settings.json');

export const MAIL_PROVIDER_DEFAULTS: Record<
  Exclude<MailProviderPreset, 'custom'>,
  { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }
> = {
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  outlook: { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 },
  icloud: { imapHost: 'imap.mail.me.com', imapPort: 993, smtpHost: 'smtp.mail.me.com', smtpPort: 587 },
};

function readAllMailConfigs(): Record<string, StoredMailConfig> {
  try {
    if (!fs.existsSync(MAIL_SETTINGS_FILE)) return {};
    return JSON.parse(fs.readFileSync(MAIL_SETTINGS_FILE, 'utf8')) as Record<string, StoredMailConfig>;
  } catch {
    return {};
  }
}

function writeAllMailConfigs(data: Record<string, StoredMailConfig>) {
  fs.mkdirSync(path.dirname(MAIL_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(MAIL_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

export function getMailConfig(accountId: string): StoredMailConfig | null {
  if (!accountId) return null;
  const all = readAllMailConfigs();
  return all[accountId] ?? null;
}

export function saveMailConfig(accountId: string, cfg: Omit<StoredMailConfig, 'updatedAt'>): StoredMailConfig {
  const all = readAllMailConfigs();
  const next: StoredMailConfig = { ...cfg, updatedAt: new Date().toISOString() };
  all[accountId] = next;
  writeAllMailConfigs(all);
  return next;
}

export function deleteMailConfig(accountId: string) {
  const all = readAllMailConfigs();
  delete all[accountId];
  writeAllMailConfigs(all);
}

/** Decode RFC 2047 encoded words like =?UTF-8?B?...?= or =?UTF-8?Q?...?= */
export function decodeMimeWord(raw: string): string {
  return raw
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, _charset: string, enc: string, payload: string) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(payload, 'base64').toString('utf8');
        }
        const qp = payload
          .replace(/_/g, ' ')
          .replace(/=([0-9A-Fa-f]{2})/g, (_h, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        return Buffer.from(qp, 'latin1').toString('utf8');
      } catch {
        return payload;
      }
    })
    .replace(/\r?\n\s+/g, ' ')
    .trim();
}

function imapQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class LineSocket {
  private buf = '';
  private waiters: Array<{ predicate: (chunk: string) => boolean; resolve: (val: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];

  constructor(private sock: net.Socket | tls.TLSSocket) {
    this.sock.on('data', (d) => {
      this.buf += d.toString('utf8');
      this.flush();
    });
    this.sock.on('error', (err) => {
      for (const w of this.waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(err);
      }
    });
  }

  private flush() {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i];
      if (w.predicate(this.buf)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        const out = this.buf;
        this.buf = '';
        w.resolve(out);
      }
    }
  }

  write(line: string) {
    this.sock.write(line);
  }

  waitUntil(predicate: (buf: string) => boolean, timeoutMs = 10_000): Promise<string> {
    if (predicate(this.buf)) {
      const out = this.buf;
      this.buf = '';
      return Promise.resolve(out);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('انتهت مهلة الاتصال بخادم البريد'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close() {
    try {
      this.sock.end();
      this.sock.destroy();
    } catch {
      // ignore
    }
  }
}

export async function fetchRecentEmails(cfg: StoredMailConfig, limit = 8): Promise<EmailSummaryDto[]> {
  const maxItems = Math.max(1, Math.min(20, Math.round(limit)));
  const sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect({ host: cfg.imapHost, port: cfg.imapPort, servername: cfg.imapHost, rejectUnauthorized: true }, () =>
      resolve(s)
    );
    s.once('error', reject);
  });

  const ls = new LineSocket(sock);
  let tagNum = 1;
  const cmd = async (command: string): Promise<string> => {
    const tag = `J${tagNum++}`;
    ls.write(`${tag} ${command}\r\n`);
    const resp = await ls.waitUntil((b) => new RegExp(`(?:^|\\r\\n)${tag} (?:OK|NO|BAD)[^\\r\\n]*\\r\\n`).test(b), 12_000);
    if (new RegExp(`(?:^|\\r\\n)${tag} (?:NO|BAD)`).test(resp)) {
      throw new Error('فشل مصادقة أو قراءة البريد — تأكد من كلمة مرور التطبيق (App Password).');
    }
    return resp;
  };

  try {
    await ls.waitUntil((b) => b.includes('\r\n'), 8000);
    await cmd(`LOGIN ${imapQuote(cfg.email)} ${imapQuote(cfg.password)}`);
    const sel = await cmd('EXAMINE INBOX');
    const existsMatch = sel.match(/\*\s+(\d+)\s+EXISTS/i);
    const total = existsMatch ? Number(existsMatch[1]) : 0;
    if (total === 0) {
      await cmd('LOGOUT').catch(() => {});
      return [];
    }

    const start = Math.max(1, total - maxItems + 1);
    const fetched = await cmd(
      `FETCH ${start}:${total} (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.450>)`
    );
    await cmd('LOGOUT').catch(() => {});

    const blocks = fetched.split(/\r\n(?=\*\s+\d+\s+FETCH\s)/);
    const items: EmailSummaryDto[] = [];

    for (const blk of blocks) {
      if (!/^\*?\s*\d+\s+FETCH/i.test(blk.trim())) continue;
      const uid = blk.match(/UID\s+(\d+)/i)?.[1] || String(items.length + 1);
      const seen = /\\Seen/i.test(blk);
      const fromRaw = blk.match(/^From:\s*(.+)$/im)?.[1] || 'مرسل غير معروف';
      const subjRaw = blk.match(/^Subject:\s*(.+)$/im)?.[1] || '(بدون عنوان)';
      const dateRaw = blk.match(/^Date:\s*(.+)$/im)?.[1] || '';

      const textStart = blk.indexOf('BODY[TEXT]<0>');
      let snippet = '';
      if (textStart >= 0) {
        const after = blk.slice(textStart).replace(/^BODY\[TEXT\]<0>\s*\{\d+\}\r?\n/, '');
        snippet = after
          .replace(/<[^>]+>/g, ' ')
          .replace(/--[a-zA-Z0-9_=.-]+/g, ' ')
          .replace(/Content-[^\r\n]+/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);
      }

      items.push({
        uid,
        from: decodeMimeWord(fromRaw),
        subject: decodeMimeWord(subjRaw),
        date: dateRaw.trim(),
        snippet,
        seen,
      });
    }

    return items.reverse();
  } finally {
    ls.close();
  }
}

export async function sendSmtpEmail(
  cfg: StoredMailConfig,
  msg: { to: string; subject: string; body: string; inReplyTo?: string | null }
): Promise<{ ok: true; messageId: string }> {
  const useImplicitTls = cfg.smtpPort === 465;
  let rawSock: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
    const s = useImplicitTls
      ? tls.connect({ host: cfg.smtpHost, port: cfg.smtpPort, servername: cfg.smtpHost, rejectUnauthorized: true }, () =>
          resolve(s)
        )
      : net.connect({ host: cfg.smtpHost, port: cfg.smtpPort }, () => resolve(s));
    s.once('error', reject);
  });

  let ls = new LineSocket(rawSock);
  const readResp = () => ls.waitUntil((b) => /(?:^|\r\n)\d{3} [^\r\n]*\r\n$/.test(b), 12_000);
  const sendCmd = async (line: string, expectedPrefix: string) => {
    ls.write(`${line}\r\n`);
    const r = await readResp();
    if (!r.trim().startsWith(expectedPrefix)) {
      throw new Error(`خطأ SMTP: ${r.trim().slice(0, 140)}`);
    }
    return r;
  };

  try {
    await readResp();
    await sendCmd('EHLO jisr.local', '250');

    if (!useImplicitTls) {
      await sendCmd('STARTTLS', '220');
      const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const ts = tls.connect({ socket: rawSock as net.Socket, servername: cfg.smtpHost, rejectUnauthorized: true }, () =>
          resolve(ts)
        );
        ts.once('error', reject);
      });
      rawSock = upgraded;
      ls = new LineSocket(rawSock);
      await sendCmd('EHLO jisr.local', '250');
    }

    await sendCmd('AUTH LOGIN', '334');
    await sendCmd(Buffer.from(cfg.email, 'utf8').toString('base64'), '334');
    await sendCmd(Buffer.from(cfg.password, 'utf8').toString('base64'), '235');

    const cleanTo = msg.to.replace(/[<>]/g, '').trim();
    const messageId = `<${crypto.randomUUID()}@jisr.local>`;
    await sendCmd(`MAIL FROM:<${cfg.email}>`, '250');
    await sendCmd(`RCPT TO:<${cleanTo}>`, '250');
    await sendCmd('DATA', '354');

    const encodedSubject = `=?UTF-8?B?${Buffer.from(msg.subject, 'utf8').toString('base64')}?=`;
    const bodyB64 = Buffer.from(msg.body, 'utf8').toString('base64');
    const mimeLines = [
      `From: <${cfg.email}>`,
      `To: <${cleanTo}>`,
      `Subject: ${encodedSubject}`,
      `Message-ID: ${messageId}`,
      `Date: ${new Date().toUTCString()}`,
      ...(msg.inReplyTo ? [`In-Reply-To: ${msg.inReplyTo}`] : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      bodyB64,
      '.',
    ];
    await sendCmd(mimeLines.join('\r\n'), '250');
    await sendCmd('QUIT', '221').catch(() => {});

    return { ok: true, messageId };
  } finally {
    ls.close();
  }
}
