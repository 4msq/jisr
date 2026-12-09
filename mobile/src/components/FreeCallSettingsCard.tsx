import React, { useEffect, useState } from 'react';
import { BellRing, Check, ExternalLink, Loader2, PhoneCall, Send } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface FreeCallSettings {
  telegramUsername: string;
  barkKey: string;
  enableForReminders: boolean;
  enableForAlerts: boolean;
  preferredAppUrl: string;
  nativeRingPulses: number;
}

export const FreeCallSettingsCard: React.FC = () => {
  const [settings, setSettings] = useState<FreeCallSettings>({
    telegramUsername: '',
    barkKey: '',
    enableForReminders: true,
    enableForAlerts: true,
    preferredAppUrl: window.location.origin,
    nativeRingPulses: 3,
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [pushEnabling, setPushEnabling] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleEnableNativePush = async () => {
    setPushEnabling(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        throw new Error('تأكد من فتح تطبيق جسر المثبّت على الشاشة الرئيسية في الآيفون لتفعيل الإشعارات الأصلية.');
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        throw new Error('لم يتم منح صلاحية الإشعارات — فعّلها من إعدادات الآيفون ← الإشعارات ← جسر.');
      }
      const keyRes = await apiFetch<{ publicKey: string | null }>('/api/push/vapid-key');
      if (!keyRes.publicKey) {
        throw new Error('مفتاح Web Push (VAPID) غير مفعّل على الخادم.');
      }
      const reg = await navigator.serviceWorker.ready;
      const b64 = keyRes.publicKey.replace(/-/g, '+').replace(/_/g, '/');
      const pad = '='.repeat((4 - (b64.length % 4)) % 4);
      const raw = atob(b64 + pad);
      const appServerKey = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) appServerKey[i] = raw.charCodeAt(i);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey,
      });
      const json = sub.toJSON();
      await apiFetch('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
        }),
      });
      setStatusMsg('تم تفعيل إشعارات جسر الأصلية ✓ — الضغط على الإشعار يفتح التطبيق المحفوظ مباشرة!');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذّر تفعيل إشعارات جسر الأصلية');
    } finally {
      setPushEnabling(false);
    }
  };

  useEffect(() => {
    void apiFetch<{ ok: boolean; settings: FreeCallSettings }>('/api/calls/free-config')
      .then((res) => {
        if (res.settings) {
          setSettings({
            ...res.settings,
            preferredAppUrl: res.settings.preferredAppUrl || window.location.origin,
          });
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ ok: boolean; settings: FreeCallSettings }>('/api/calls/free-config', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      if (res.settings) setSettings(res.settings);
      setStatusMsg('تم حفظ إعدادات المكالمات التفاعلية المجانية بنجاح ✓');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذّر الحفظ');
    } finally {
      setSaving(false);
    }
  };

  const handleTestCall = async () => {
    setTesting(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      await apiFetch('/api/calls/free-config', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      const res = await apiFetch<{
        ok: boolean;
        result?: {
          channels?: {
            bark?: { attempted: boolean; ok: boolean; error?: string };
            telegram?: { attempted: boolean; ok: boolean; error?: string };
          };
        };
      }>('/api/calls/free-test', {
        method: 'POST',
        body: JSON.stringify({
          topic: 'مكالمة تجريبية من جسر — ردّ الآن وتكلّم معي بكامل ذكائي!',
        }),
      });
      const ch = res.result?.channels;
      const parts: string[] = ['شاشة المكالمة الفورية داخل جسر'];
      if (ch?.bark?.attempted) parts.push(ch.bark.ok ? 'Bark (رنّة طوارئ ✓)' : `Bark (${ch.bark.error || 'خطأ'})`);
      if (ch?.telegram?.attempted)
        parts.push(ch.telegram.ok ? 'Telegram (اتصال صوتي ✓)' : `Telegram (${ch.telegram.error || 'خطأ'})`);
      setStatusMsg(`تم إرسال المكالمة عبر: ${parts.join(' · ')}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذّر إرسال مكالمة التجربة');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="card col" style={{ gap: 12 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row" style={{ gap: 8 }}>
          <PhoneCall size={19} color="#34c759" />
          <h2 className="card-title" style={{ margin: 0 }}>
            مكالمات جسر التفاعلية المجانية (100% مجاني)
          </h2>
        </div>
        <span className="badge badge-success">ذكي وتفاعلي</span>
      </div>

      <p className="muted" style={{ margin: 0, fontSize: '0.84rem', lineHeight: 1.55 }}>
        يتصل بك جسر عند مواعيدك وتنبيهات الكمبيوتر المهمة عبر <strong>رنّة Bark المتواصلة 30 ثانية</strong> (تخترق الصامت وقفل الشاشة وتفتح لك مكالمة جسر الذكية بضغطة واحدة لتسأله وتكلمه بكامل ذكائه!) و/أو <strong>مكالمة Telegram صوتية حقيقية</strong> مجانًا.
      </p>

      {loading ? (
        <div className="row muted" style={{ fontSize: '0.85rem' }}>
          <Loader2 size={15} className="spin" />
          <span>جارٍ التحميل…</span>
        </div>
      ) : (
        <>
          <div className="col" style={{ gap: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontSize: '0.84rem', fontWeight: 600 }}>
                1. مفتاح تطبيق Bark (الأقوى للآيفون — رنّة + مكالمة ذكية تفاعلية)
              </label>
              <a
                href="https://apps.apple.com/app/bark-customed-notifications/id1403753865"
                target="_blank"
                rel="noreferrer"
                className="btn btn-secondary btn-sm"
                style={{ fontSize: '0.75rem', padding: '4px 8px' }}
              >
                <ExternalLink size={12} />
                <span>تحميل Bark مجانًا</span>
              </a>
            </div>
            <input
              className="input"
              dir="ltr"
              placeholder="مثال: https://api.day.app/AbCdEf123456 أو المفتاح فقط"
              value={settings.barkKey}
              onChange={(e) => setSettings((s) => ({ ...s, barkKey: e.target.value }))}
            />
          </div>

          <div className="col" style={{ gap: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontSize: '0.84rem', fontWeight: 600 }}>
                2. معرّف تيليجرام لمكالمة صوتية حقيقية (CallMeBot)
              </label>
              <a
                href="https://t.me/CallMeBot_txtbot?start=start"
                target="_blank"
                rel="noreferrer"
                className="btn btn-secondary btn-sm"
                style={{ fontSize: '0.75rem', padding: '4px 8px' }}
              >
                <Send size={12} />
                <span>تفعيل بوت تيليجرام (اضغط Start)</span>
              </a>
            </div>
            <input
              className="input"
              dir="ltr"
              placeholder="@username"
              value={settings.telegramUsername}
              onChange={(e) => setSettings((s) => ({ ...s, telegramUsername: e.target.value }))}
            />
          </div>

          <div className="col" style={{ gap: 6 }}>
            <label style={{ fontSize: '0.84rem', fontWeight: 600 }}>
              رابط جسر عند الرد على المكالمة
            </label>
            <input
              className="input"
              dir="ltr"
              placeholder="https://100.75.105.37:3457"
              value={settings.preferredAppUrl}
              onChange={(e) => setSettings((s) => ({ ...s, preferredAppUrl: e.target.value }))}
            />
          </div>

          <div className="col" style={{ gap: 6 }}>
            <label style={{ fontSize: '0.84rem', fontWeight: 600 }}>
              نبضات الرنين المتكرر من تطبيق جسر المحفوظ
            </label>
            <select
              className="input"
              value={settings.nativeRingPulses}
              onChange={(e) => setSettings((s) => ({ ...s, nativeRingPulses: Number(e.target.value) || 3 }))}
            >
              <option value={1}>نبضة واحدة (تنبيه سريع)</option>
              <option value={3}>3 نبضات متتابعة (مثل الرنين — موصى به)</option>
              <option value={5}>5 نبضات متتابعة (تنبيه قوي جدًا)</option>
            </select>
          </div>

          <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
            <label className="row" style={{ gap: 6, fontSize: '0.84rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.enableForReminders}
                onChange={(e) => setSettings((s) => ({ ...s, enableForReminders: e.target.checked }))}
              />
              <span>اتصال تلقائي عند المواعيد والتذكيرات</span>
            </label>
            <label className="row" style={{ gap: 6, fontSize: '0.84rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.enableForAlerts}
                onChange={(e) => setSettings((s) => ({ ...s, enableForAlerts: e.target.checked }))}
              />
              <span>اتصال تلقائي عند تنبيهات جسر المهمة</span>
            </label>
          </div>

          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
              {saving ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
              <span>حفظ الإعدادات</span>
            </button>
            <button type="button" className="btn btn-secondary" onClick={handleEnableNativePush} disabled={pushEnabling}>
              {pushEnabling ? <Loader2 size={15} className="spin" /> : <BellRing size={15} />}
              <span>تفعيل إشعارات التطبيق المحفوظ</span>
            </button>
            <button type="button" className="btn btn-secondary" onClick={handleTestCall} disabled={testing}>
              {testing ? <Loader2 size={15} className="spin" /> : <PhoneCall size={15} />}
              <span>جرّب يتصل فيني الآن</span>
            </button>
          </div>

          {statusMsg && <div className="badge badge-success" style={{ whiteSpace: 'normal' }}>{statusMsg}</div>}
          {errorMsg && <div className="badge badge-danger" style={{ whiteSpace: 'normal' }}>{errorMsg}</div>}
        </>
      )}
    </div>
  );
};
