import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Bell, CheckCircle2, MessageSquare, PhoneCall, ShieldCheck } from 'lucide-react';
import type { CallSettingsDto } from '@jisr/shared';
import { apiFetch } from '../lib/api';
import { StateBox } from '../components/AsyncState';
import { FreeCallSettingsCard } from '../components/FreeCallSettingsCard';

const COUNTRY_META: Record<string, { name: string; dial: string }> = {
  SA: { name: 'السعودية', dial: '+966' },
  AE: { name: 'الإمارات', dial: '+971' },
  KW: { name: 'الكويت', dial: '+965' },
  QA: { name: 'قطر', dial: '+974' },
  BH: { name: 'البحرين', dial: '+973' },
  OM: { name: 'عُمان', dial: '+968' },
  EG: { name: 'مصر', dial: '+20' },
  JO: { name: 'الأردن', dial: '+962' },
};

interface CallConfigRes {
  provider: 'mock' | 'twilio';
  isMock: boolean;
  supportedCountries: string[];
  pricingNote: string;
  phone: {
    e164: string;
    country: string;
    verifiedAt: string | null;
    consentAt: string | null;
    testCallAt: string | null;
  } | null;
  settings: CallSettingsDto;
}

export const PhoneSetupPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');
  const [cfg, setCfg] = useState<CallConfigRes | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const [country, setCountry] = useState('SA');
  const [e164, setE164] = useState('+966');
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [consentChecked, setConsentChecked] = useState(false);
  const [delaySec, setDelaySec] = useState(0);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<CallConfigRes>('/api/calls/config');
      setCfg(data);
      if (data.phone) {
        setCountry(data.phone.country);
        setE164(data.phone.e164);
        setConsentChecked(Boolean(data.phone.consentAt));
      } else if (data.supportedCountries[0]) {
        const c = data.supportedCountries[0];
        setCountry(c);
        setE164(COUNTRY_META[c]?.dial || '+');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل إعدادات المكالمات');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleStartOtp = async () => {
    setError(null);
    setInfoMsg(null);
    try {
      await apiFetch('/api/calls/phone/otp/start', {
        method: 'POST',
        body: JSON.stringify({ e164: e164.trim(), country }),
      });
      setOtpSent(true);
      setInfoMsg(
        cfg?.isMock
          ? 'تم إنشاء رمز تحقق تجريبي — افتح صفحة /dev/calls أو سجل الخادم لقراءته.'
          : 'تم إرسال رمز التحقق إلى هاتفك.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إرسال رمز التحقق');
    }
  };

  const handleVerifyOtp = async () => {
    setError(null);
    setInfoMsg(null);
    try {
      await apiFetch('/api/calls/phone/otp/verify', {
        method: 'POST',
        body: JSON.stringify({ e164: e164.trim(), code: otpCode.trim() }),
      });
      setOtpSent(false);
      await load();
      setInfoMsg('تم توثيق رقم الهاتف بنجاح.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'رمز التحقق غير صحيح');
    }
  };

  const handleSaveConsent = async () => {
    setError(null);
    try {
      await apiFetch('/api/calls/phone/consent', {
        method: 'POST',
        body: JSON.stringify({ consent: true, version: 'v1' }),
      });
      await load();
      setInfoMsg('تم حفظ موافقتك على استقبال المكالمات التذكيرية.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر حفظ الموافقة');
    }
  };

  const handleTestCall = async () => {
    setError(null);
    setInfoMsg(null);
    try {
      await apiFetch('/api/calls/test', {
        method: 'POST',
        body: JSON.stringify({ delaySec }),
      });
      setInfoMsg(
        delaySec > 0
          ? `تمت جدولة مكالمة الاختبار بعد ${delaySec} ثانية.`
          : 'تم بدء مكالمة الاختبار الآن.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر إجراء مكالمة الاختبار');
    }
  };

  const updateSettings = async (patch: Partial<CallSettingsDto>) => {
    if (!cfg) return;
    setError(null);
    const optimistic = { ...cfg.settings, ...patch };
    setCfg({ ...cfg, settings: optimistic });
    try {
      const res = await apiFetch<{ settings: CallSettingsDto }>('/api/calls/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setCfg({ ...cfg, settings: res.settings });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر حفظ الإعدادات');
      await load();
    }
  };

  const handleSubscribePush = async () => {
    setError(null);
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator)) {
        throw new Error('المتصفح لا يدعم إشعارات الويب');
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        throw new Error('تم رفض إذن الإشعارات');
      }
      const { publicKey } = await apiFetch<{ publicKey: string | null }>('/api/push/vapid-key');
      if (!publicKey) {
        throw new Error('مفاتيح VAPID غير مضبوطة على الخادم بعد');
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      });
      await apiFetch('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify(sub.toJSON()),
      });
      setInfoMsg('تم تفعيل الإشعارات البديلة لهذا الجهاز.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تفعيل الإشعارات');
    }
  };

  if (loading && !cfg) {
    return <StateBox kind="loading" title="جارٍ تحميل إعداد المكالمات..." />;
  }

  return (
    <div className="col">
      <FreeCallSettingsCard />

      {error && <StateBox kind="error" title="تنبيه" reason={error} />}
      {infoMsg && <div className="badge badge-success">{infoMsg}</div>}
      {returnTo && (
        <button
          type="button"
          className="btn btn-primary"
          data-testid="return-to-chat-btn"
          onClick={() => navigate(returnTo)}
        >
          <MessageSquare size={17} />
          <span>العودة إلى المحادثة</span>
        </button>
      )}

      {cfg && (
        <div className="card col">
          <div className="row-between">
            <h2 className="card-title" style={{ margin: 0 }}>تفضيلات تذكيرات الاتصال وساعات الهدوء</h2>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/calls')}>
              سجل المكالمات
            </button>
          </div>

          <label className="row-between">
            <strong>تفعيل المكالمات التذكيرية</strong>
            <input
              type="checkbox"
              checked={cfg.settings.callsEnabled}
              onChange={(e) => void updateSettings({ callsEnabled: e.target.checked })}
            />
          </label>
          {!cfg.settings.callsEnabled && (
            <div className="badge badge-danger">تم تعطيل جميع المكالمات وإلغاء المجدول منها</div>
          )}

          <label className="row-between">
            <span>السماح بالمكالمات في أي وقت</span>
            <input
              type="checkbox"
              checked={cfg.settings.allowAnytime}
              onChange={(e) => void updateSettings({ allowAnytime: e.target.checked })}
            />
          </label>

          {!cfg.settings.allowAnytime && (
            <div className="col" style={{ padding: 10, borderRadius: 10, background: 'var(--surface-alt)' }}>
              <div className="row">
                <div className="field" style={{ flex: 1 }}>
                  <label>بداية الهدوء</label>
                  <input
                    type="time"
                    className="input ltr-inline"
                    value={cfg.settings.quietStart}
                    onChange={(e) => void updateSettings({ quietStart: e.target.value })}
                  />
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label>نهاية الهدوء</label>
                  <input
                    type="time"
                    className="input ltr-inline"
                    value={cfg.settings.quietEnd}
                    onChange={(e) => void updateSettings({ quietEnd: e.target.value })}
                  />
                </div>
              </div>
              <div className="field">
                <label>التصرف أثناء ساعات الهدوء</label>
                <select
                  className="select"
                  value={cfg.settings.quietPolicy}
                  onChange={(e) =>
                    void updateSettings({ quietPolicy: e.target.value as 'defer' | 'notify' | 'skip' })
                  }
                >
                  <option value="defer">تأجيل المكالمة لنهاية ساعات الهدوء</option>
                  <option value="notify">إرسال إشعار بدل الاتصال</option>
                  <option value="skip">تخطي التذكير</option>
                </select>
              </div>
            </div>
          )}

          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label>إعادة المحاولة عند عدم الرد</label>
              <input
                type="number"
                min={0}
                max={5}
                className="input"
                value={cfg.settings.maxRetries}
                onChange={(e) => void updateSettings({ maxRetries: Number(e.target.value) })}
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>الفاصل (دقائق)</label>
              <input
                type="number"
                min={1}
                max={60}
                className="input"
                value={cfg.settings.retryIntervalMin}
                onChange={(e) => void updateSettings({ retryIntervalMin: Number(e.target.value) })}
              />
            </div>
          </div>

          <label className="row-between">
            <span>وضع الخصوصية (نطق «لديك موعد قريب» بدل العنوان)</span>
            <input
              type="checkbox"
              checked={cfg.settings.privacyMode}
              onChange={(e) => void updateSettings({ privacyMode: e.target.checked })}
            />
          </label>

          <label className="row-between">
            <span>إشعار بديل عند تعذر المكالمة</span>
            <input
              type="checkbox"
              checked={cfg.settings.fallbackPush}
              onChange={(e) => void updateSettings({ fallbackPush: e.target.checked })}
            />
          </label>

          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleSubscribePush()}>
            <Bell size={16} />
            <span>تفعيل إشعارات الويب لهذا الجهاز</span>
          </button>
        </div>
      )}

      <details className="card col" style={{ opacity: 0.85 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '0.88rem' }}>
          خيار متقدم (اختياري): ربط رقم هاتف تقليدي عبر Twilio (غير مطلوب لمكالمات جسر التفاعلية)
        </summary>
        <div className="col" style={{ marginTop: 12 }}>
          <div className="muted" style={{ fontSize: '0.82rem' }}>{cfg?.pricingNote}</div>

          <div className="field">
            <label htmlFor="call-country">الدولة المدعومة</label>
            <select
              id="call-country"
              className="select"
              value={country}
              onChange={(e) => {
                const c = e.target.value;
                setCountry(c);
                if (COUNTRY_META[c]) setE164(COUNTRY_META[c].dial);
              }}
            >
              {(cfg?.supportedCountries || ['SA']).map((c) => (
                <option key={c} value={c}>
                  {COUNTRY_META[c]?.name || c} ({COUNTRY_META[c]?.dial || c})
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="call-phone">رقم الهاتف بالصيغة الدولية (E.164)</label>
            <input
              id="call-phone"
              data-testid="phone-e164-input"
              className="input ltr-inline"
              dir="ltr"
              value={e164}
              onChange={(e) => setE164(e.target.value)}
              placeholder="+9665XXXXXXXX"
            />
          </div>

          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleStartOtp()}>
              إرسال رمز التحقق
            </button>
            {cfg?.phone?.verifiedAt && (
              <span className="badge badge-success">
                <CheckCircle2 size={14} /> موثّق
              </span>
            )}
          </div>

          {otpSent && (
            <div className="row" style={{ marginTop: 6 }}>
              <input
                data-testid="phone-otp-input"
                className="input ltr-inline"
                dir="ltr"
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value)}
                placeholder="رمز التحقق (OTP)"
              />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleVerifyOtp()}>
                تأكيد الرمز
              </button>
            </div>
          )}

          {cfg?.phone?.verifiedAt && (
            <div className="col" style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <label className="row" style={{ cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={(e) => setConsentChecked(e.target.checked)}
                />
                <span>أوافق صراحةً على استقبال مكالمات تذكير صوتية من جسر على رقمي الموثّق.</span>
              </label>
              {!cfg.phone.consentAt && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!consentChecked}
                  onClick={() => void handleSaveConsent()}
                >
                  <ShieldCheck size={16} />
                  <span>حفظ الموافقة</span>
                </button>
              )}
            </div>
          )}

          {cfg?.phone?.verifiedAt && cfg?.phone?.consentAt && (
            <div className="row" style={{ flexWrap: 'wrap', paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <label className="row">
                <span>تأخير (ثانية):</span>
                <input
                  type="number"
                  min={0}
                  max={300}
                  className="input"
                  style={{ width: 90 }}
                  value={delaySec}
                  onChange={(e) => setDelaySec(Number(e.target.value))}
                />
              </label>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleTestCall()}>
                <PhoneCall size={16} />
                <span>مكالمة اختبار</span>
              </button>
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
