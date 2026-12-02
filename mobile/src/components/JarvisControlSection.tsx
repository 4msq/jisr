import React, { useEffect, useState } from 'react';
import {
  Camera,
  Check,
  Inbox,
  Loader2,
  Mail,
  Send,
  Shield,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {
  formatRelativePastAr,
  type EmailDraftDto,
  type EmailSummaryDto,
  type GuardEventDto,
  type GuardSettingsDto,
} from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';

export const JarvisControlSection: React.FC = () => {
  // Guard Mode state
  const [guard, setGuard] = useState<GuardSettingsDto | null>(null);
  const [guardEvents, setGuardEvents] = useState<GuardEventDto[]>([]);
  const [capturing, setCapturing] = useState(false);
  const [guardNote, setGuardNote] = useState<string | null>(null);

  // Mail Copilot state
  const [mailConfigured, setMailConfigured] = useState(false);
  const [mailEmail, setMailEmail] = useState('');
  const [mailProvider, setMailProvider] = useState<'gmail' | 'outlook' | 'icloud' | 'custom'>('gmail');
  const [mailPassword, setMailPassword] = useState('');
  const [savingMail, setSavingMail] = useState(false);
  const [inbox, setInbox] = useState<EmailSummaryDto[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [drafts, setDrafts] = useState<EmailDraftDto[]>([]);
  const [mailNote, setMailNote] = useState<string | null>(null);

  const loadAll = async () => {
    const [gSet, gEv, mCfg, mDr] = await Promise.allSettled([
      apiFetch<{ settings: GuardSettingsDto }>('/api/guard/settings'),
      apiFetch<{ items: GuardEventDto[] }>('/api/guard/events'),
      apiFetch<{ configured: boolean; email?: string; provider?: 'gmail' | 'outlook' | 'icloud' | 'custom' }>(
        '/api/mail/config'
      ),
      apiFetch<{ items: EmailDraftDto[] }>('/api/mail/drafts'),
    ]);
    if (gSet.status === 'fulfilled') setGuard(gSet.value.settings);
    if (gEv.status === 'fulfilled') setGuardEvents(gEv.value.items || []);
    if (mCfg.status === 'fulfilled') {
      setMailConfigured(Boolean(mCfg.value.configured));
      if (mCfg.value.email) setMailEmail(mCfg.value.email);
      if (mCfg.value.provider) setMailProvider(mCfg.value.provider);
    }
    if (mDr.status === 'fulfilled') setDrafts(mDr.value.items || []);
  };

  useEffect(() => {
    void loadAll();
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'guard.updated' && msg.settings) {
        setGuard(msg.settings);
      } else if (msg.type === 'pc.alert' && msg.alert?.kind === 'guard_intrusion') {
        void apiFetch<{ items: GuardEventDto[] }>('/api/guard/events')
          .then((r) => setGuardEvents(r.items || []))
          .catch(() => {});
      }
    });
  }, []);

  const updateGuard = async (patch: Partial<GuardSettingsDto>) => {
    const res = await apiFetch<{ ok: boolean; settings: GuardSettingsDto }>('/api/guard/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    setGuard(res.settings);
  };

  const handleCaptureNow = async () => {
    setCapturing(true);
    setGuardNote(null);
    try {
      await apiFetch('/api/guard/capture', { method: 'POST', body: '{}' });
      const evs = await apiFetch<{ items: GuardEventDto[] }>('/api/guard/events');
      setGuardEvents(evs.items || []);
      setGuardNote('تم التقاط صورة حية من الكمبيوتر ✓');
    } catch (err) {
      setGuardNote(err instanceof Error ? err.message : 'تعذّر التصوير (تأكد من اتصال الكمبيوتر)');
    } finally {
      setCapturing(false);
    }
  };

  const handleSaveMail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mailEmail.trim() || !mailPassword.trim()) return;
    setSavingMail(true);
    setMailNote(null);
    try {
      await apiFetch('/api/mail/config', {
        method: 'PUT',
        body: JSON.stringify({ provider: mailProvider, email: mailEmail.trim(), password: mailPassword.trim() }),
      });
      setMailConfigured(true);
      setMailPassword('');
      setMailNote('تم ربط البريد بنجاح — يمكنك الآن سؤال جسر عن إيميلاتك الجديدة!');
    } catch (err) {
      setMailNote(err instanceof Error ? err.message : 'تعذّر حفظ بيانات البريد');
    } finally {
      setSavingMail(false);
    }
  };

  const handleFetchInbox = async () => {
    setLoadingInbox(true);
    setMailNote(null);
    try {
      const res = await apiFetch<{ items: EmailSummaryDto[] }>('/api/mail/inbox?limit=6');
      setInbox(res.items || []);
      if ((res.items || []).length === 0) setMailNote('صندوق الوارد فارغ حاليًا.');
    } catch (err) {
      setMailNote(err instanceof Error ? err.message : 'تعذّرت قراءة صندوق الوارد');
    } finally {
      setLoadingInbox(false);
    }
  };

  const handleSendDraft = async (id: string) => {
    try {
      await apiFetch(`/api/mail/drafts/${encodeURIComponent(id)}/send`, { method: 'POST', body: '{}' });
      setDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, status: 'sent' } : d)));
      setMailNote('تم إرسال البريد بنجاح ✓');
    } catch (err) {
      setMailNote(err instanceof Error ? err.message : 'تعذّر إرسال المسودة');
    }
  };

  const handleCancelDraft = async (id: string) => {
    await apiFetch(`/api/mail/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setDrafts((prev) => prev.filter((d) => d.id !== id));
  };

  const pendingDrafts = drafts.filter((d) => d.status === 'pending');

  return (
    <>
      {/* 1. Auto-Lock & Camera Guard */}
      <div className="card col" data-testid="guard-settings-card">
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            {guard?.armed ? <ShieldAlert size={19} color="var(--danger)" /> : <Shield size={19} color="var(--primary)" />}
            <h2 className="card-title" style={{ margin: 0 }}>حارس الكمبيوتر والقفل التلقائي</h2>
          </div>
          <span className={`badge ${guard?.armed ? 'badge-danger' : ''}`}>
            {guard?.armed ? 'الحماية مفعّلة' : 'غير مفعّل'}
          </span>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          يقفل الويندوز تلقائيًا عند ابتعاد جوالك، وإذا لمس أحد الكمبيوتر أثناء تفعيل الحماية يلتقط صورة بالكاميرا ويرسلها فورًا لجوالك.
        </p>

        {guard && (
          <div className="col" style={{ gap: 8 }}>
            <label className="row-between" style={{ padding: '8px 10px', borderRadius: 12, background: 'var(--surface-alt)' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>تفعيل حارس الكاميرا والنشاط</span>
              <input
                type="checkbox"
                checked={guard.armed}
                onChange={(e) => void updateGuard({ armed: e.target.checked })}
              />
            </label>
            <label className="row-between" style={{ padding: '8px 10px', borderRadius: 12, background: 'var(--surface-alt)' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>قفل الويندوز تلقائيًا عند ابتعاد/انقطاع الجوال</span>
              <input
                type="checkbox"
                checked={guard.autoLockOnDisconnect}
                onChange={(e) => void updateGuard({ autoLockOnDisconnect: e.target.checked })}
              />
            </label>
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={capturing}
                onClick={() => void handleCaptureNow()}
              >
                {capturing ? <Loader2 size={14} className="spin" /> : <Camera size={14} />}
                <span>{capturing ? 'جارٍ التصوير...' : 'التقاط صورة من الكمبيوتر الآن'}</span>
              </button>
            </div>
            {guardNote && <div style={{ fontSize: '0.79rem', color: 'var(--success)', fontWeight: 600 }}>{guardNote}</div>}
          </div>
        )}

        {guardEvents.length > 0 && (
          <div className="col" style={{ gap: 8, marginTop: 4 }}>
            <div style={{ fontWeight: 700, fontSize: '0.82rem' }}>آخر لقطات وأحداث الحماية:</div>
            {guardEvents.slice(0, 3).map((ev) => (
              <div
                key={ev.id}
                className="col"
                style={{ gap: 6, padding: 10, borderRadius: 12, background: 'var(--surface-alt)' }}
              >
                <div className="row-between" style={{ fontSize: '0.78rem' }}>
                  <strong>{ev.desktopName}</strong>
                  <span className="muted">{formatRelativePastAr(ev.createdAt)}</span>
                </div>
                <div className="muted" style={{ fontSize: '0.78rem' }}>{ev.message}</div>
                {ev.imageDataUrl && (
                  <img
                    src={ev.imageDataUrl}
                    alt="لقطة الحماية"
                    style={{ width: '100%', maxHeight: 180, objectFit: 'cover', borderRadius: 10 }}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Inbox & Calendar Copilot */}
      <div className="card col" data-testid="mail-copilot-card">
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            <Mail size={19} color="var(--primary)" />
            <h2 className="card-title" style={{ margin: 0 }}>مساعد البريد الإلكتروني (Inbox Copilot)</h2>
          </div>
          {mailConfigured && <span className="badge badge-success">متصل</span>}
        </div>
        <p className="muted" style={{ margin: 0 }}>
          اربط بريدك بكلمة مرور التطبيق (App Password) ليقرأ جسر إيميلاتك المهمة صوتيًا ويجهز الردود بموافقتك.
        </p>

        <form onSubmit={(e) => void handleSaveMail(e)} className="col" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 8 }}>
            <select
              className="input"
              style={{ flex: 1 }}
              value={mailProvider}
              onChange={(e) => setMailProvider(e.target.value as 'gmail' | 'outlook' | 'icloud' | 'custom')}
            >
              <option value="gmail">Gmail (IMAP/SMTP)</option>
              <option value="outlook">Outlook / Office 365</option>
              <option value="icloud">iCloud Mail</option>
              <option value="custom">خادم مخصص</option>
            </select>
          </div>
          <input
            type="email"
            className="input"
            dir="ltr"
            placeholder="name@gmail.com"
            value={mailEmail}
            onChange={(e) => setMailEmail(e.target.value)}
          />
          <input
            type="password"
            className="input"
            dir="ltr"
            placeholder={mailConfigured ? 'اتركه فارغًا أو أدخل App Password جديدة للتحديث' : 'كلمة مرور التطبيق (App Password)'}
            value={mailPassword}
            onChange={(e) => setMailPassword(e.target.value)}
          />
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingMail || !mailEmail.trim() || !mailPassword.trim()}>
              <Check size={14} />
              <span>{savingMail ? 'جارٍ الحفظ...' : 'حفظ وربط البريد'}</span>
            </button>
            {mailConfigured && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loadingInbox}
                onClick={() => void handleFetchInbox()}
              >
                {loadingInbox ? <Loader2 size={14} className="spin" /> : <Inbox size={14} />}
                <span>قراءة آخر الإيميلات</span>
              </button>
            )}
          </div>
        </form>

        {mailNote && <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--primary)' }}>{mailNote}</div>}

        {pendingDrafts.length > 0 && (
          <div className="col" style={{ gap: 6 }}>
            <div style={{ fontWeight: 700, fontSize: '0.83rem' }}>مسودات بانتظار موافقتك للإرسال:</div>
            {pendingDrafts.map((d) => (
              <div key={d.id} className="col" style={{ gap: 6, padding: 10, borderRadius: 12, background: 'var(--surface-alt)' }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>{d.subject}</div>
                <div className="muted" style={{ fontSize: '0.76rem' }}>إلى: {d.to}</div>
                <div style={{ fontSize: '0.8rem', lineHeight: 1.4 }}>{d.body}</div>
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSendDraft(d.id)}>
                    <Send size={13} />
                    <span>موافقة وإرسال الآن</span>
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleCancelDraft(d.id)}>
                    <Trash2 size={13} color="var(--danger)" />
                    <span>إلغاء</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {inbox.length > 0 && (
          <div className="col" style={{ gap: 6, maxBlockSize: 220, overflowY: 'auto' }}>
            {inbox.map((m) => (
              <div key={m.uid} style={{ padding: '8px 10px', borderRadius: 12, background: 'var(--surface-alt)' }}>
                <div style={{ fontWeight: 700, fontSize: '0.82rem' }}>{m.subject}</div>
                <div className="muted" style={{ fontSize: '0.74rem' }}>{m.from}</div>
                {m.snippet && <div className="muted" style={{ fontSize: '0.76rem', marginTop: 2 }}>{m.snippet}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
};
