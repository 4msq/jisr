import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Laptop,
  PhoneCall,
  Trash2,
  QrCode,
  History,
  Smartphone,
  Sun,
  Moon,
  Wifi,
  ShieldCheck,
  Copy,
  Check,
  ExternalLink,
  Download,
} from 'lucide-react';
import { formatRelativePastAr, type PairedDeviceDto } from '@jisr/shared';
import {
  apiFetch,
  fetchDevices,
  getServerBaseUrl,
  mintLinkToken,
  phoneWs,
  resolveApiUrl,
  setServerBaseUrl,
} from '../lib/api';
import { mobileDb } from '../lib/db';
import {
  getThemePreference,
  resolveEffectiveTheme,
  setThemePreference,
  subscribeTheme,
  type ThemePreference,
} from '../lib/theme';
import { StateBox } from '../components/AsyncState';
import { AiSettingsCard } from '../components/AiSettingsCard';
import { ProSettingsSection } from '../components/ProSettingsSection';
import { JarvisControlSection } from '../components/JarvisControlSection';
import { FreeCallSettingsCard } from '../components/FreeCallSettingsCard';
import { SmartTriggersCard } from '../components/SmartTriggersCard';
import { HomeOrderCard } from '../components/HomeOrderCard';

interface HealthLinks {
  publicUrl: string | null;
  lanUrl: string | null;
  tailscaleUrl: string | null;
}

export const SettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const [devices, setDevices] = useState<PairedDeviceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsAuthError, setWsAuthError] = useState<string | null>(() => phoneWs.getAuthError());
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [themePref, setThemePrefState] = useState<ThemePreference>(() => getThemePreference());
  const [serverInput, setServerInput] = useState<string>(() => getServerBaseUrl());
  const [healthLinks, setHealthLinks] = useState<HealthLinks>({
    publicUrl: null,
    lanUrl: null,
    tailscaleUrl: null,
  });
  const [transferringUrl, setTransferringUrl] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [serverSavedNote, setServerSavedNote] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchDevices();
      setDevices(list);
    } catch (err) {
      const cached = await mobileDb.pairedDesktops.toArray();
      setDevices(cached);
      setError(err instanceof Error ? err.message : 'تعذر تحديث قائمة الأجهزة');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    void fetch(resolveApiUrl('/api/health'))
      .then((r) => (r.ok ? r.json() : null))
      .then((h: { publicUrl?: string | null; lanUrl?: string | null; tailscaleUrl?: string | null } | null) => {
        if (h) {
          setHealthLinks({
            publicUrl: h.publicUrl || null,
            lanUrl: h.lanUrl || null,
            tailscaleUrl: h.tailscaleUrl || null,
          });
        }
      })
      .catch(() => {});
    const unsubTheme = subscribeTheme(() => setThemePrefState(getThemePreference()));
    const unsubAuthErr = phoneWs.onAuthError((err) => setWsAuthError(err));
    const unsubWs = phoneWs.onMessage((msg) => {
      if (msg.type === 'presence') {
        setDevices((prev) =>
          prev.map((d) =>
            d.deviceId === msg.desktopId
              ? { ...d, online: msg.online, lastSeenAt: msg.lastSeenAt }
              : d
          )
        );
      } else if (
        msg.type === 'pairing.revoked' ||
        msg.type === 'pairing.updated' ||
        msg.type === 'pairing.approved' ||
        msg.type === 'pairings.changed'
      ) {
        void load();
      }
    });
    return () => {
      unsubTheme();
      unsubAuthErr();
      unsubWs();
    };
  }, []);

  const handleRevoke = async (pairingId: string) => {
    setRevokingId(pairingId);
    try {
      await apiFetch(`/api/devices/pairings/${pairingId}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل إلغاء الاقتران');
    } finally {
      setRevokingId(null);
    }
  };

  const handleOpenWithTransfer = async (targetUrl: string) => {
    setTransferError(null);
    setTransferringUrl(targetUrl);
    try {
      const { token } = await mintLinkToken();
      const base = targetUrl.replace(/\/+$/, '');
      window.location.href = `${base}/?link=${encodeURIComponent(token)}`;
    } catch (err) {
      setTransferError(err instanceof Error ? err.message : 'تعذر إنشاء رابط نقل الربط');
      setTransferringUrl(null);
    }
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const permanentLinkRows: Array<{ key: string; label: string; badge: string; url: string }> = [];
  if (healthLinks.lanUrl) {
    permanentLinkRows.push({
      key: 'lan',
      label: 'الرابط الدائم عبر IP (Wi-Fi المنزلي)',
      badge: 'ثابت لا يتغير',
      url: healthLinks.lanUrl,
    });
  }
  if (healthLinks.tailscaleUrl) {
    permanentLinkRows.push({
      key: 'tailscale',
      label: 'رابط Tailscale الدائم (Wi-Fi و5G)',
      badge: 'IP ثابت خارجي',
      url: healthLinks.tailscaleUrl,
    });
  }
  if (healthLinks.publicUrl && healthLinks.publicUrl !== healthLinks.lanUrl) {
    permanentLinkRows.push({
      key: 'public',
      label: 'الرابط الخارجي (النفق السحابي)',
      badge: 'واي فاي و5G',
      url: healthLinks.publicUrl,
    });
  }

  // Mirror the phone's theme on every online paired PC (best effort; needs the control permission).
  const chooseTheme = (pref: ThemePreference) => {
    setThemePreference(pref);
    const theme = pref === 'system' ? resolveEffectiveTheme(pref) : pref;
    for (const d of devices) {
      if (!d.online) continue;
      void phoneWs.sendPcCommand(d.deviceId, { kind: 'control_jisr_app', target: 'app', action: 'set_theme', theme });
    }
  };

  return (
    <div className="col">
      {wsAuthError && (
        <StateBox
          kind="error"
          title="تحتاج الجلسة إلى إعادة توثيق"
          reason={wsAuthError}
          actionLabel="إعادة الربط المباشر"
          onAction={() => navigate('/pair')}
        />
      )}

      <div className="card col">
        <div className="row">
          {themePref === 'light' ? <Sun size={19} color="var(--primary)" /> : <Moon size={19} color="var(--primary)" />}
          <h2 className="card-title" style={{ margin: 0 }}>المظهر والوضع البصري</h2>
        </div>
        <div className="ios-segmented" role="group" aria-label="اختيار المظهر">
          {(
            [
              { id: 'dark', label: 'داكن' },
              { id: 'light', label: 'فاتح' },
              { id: 'system', label: 'تلقائي' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`theme-btn-${opt.id}`}
              className={`ios-seg-btn ${themePref === opt.id ? 'active' : ''}`}
              onClick={() => chooseTheme(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="muted" style={{ fontSize: '0.85rem' }}>ألوان خاصة</div>
        <div className="ios-segmented" role="group" aria-label="ألوان خاصة">
          {(
            [
              { id: 'najdi', label: 'الليل النجدي', swatch: '#d9a85b' },
              { id: 'gazelle', label: 'دم الغزال', swatch: '#c8283a' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`theme-btn-${opt.id}`}
              className={`ios-seg-btn ${themePref === opt.id ? 'active' : ''}`}
              onClick={() => chooseTheme(opt.id)}
            >
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-block',
                  inlineSize: 12,
                  blockSize: 12,
                  borderRadius: 999,
                  background: opt.swatch,
                  marginInlineEnd: 6,
                  verticalAlign: 'middle',
                }}
              />
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <HomeOrderCard />

      <div className="card col">
        <div className="row-between">
          <h2 className="card-title" style={{ margin: 0 }}>الأجهزة المقترنة</h2>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/pair')}>
            <QrCode size={16} />
            <span>ربط كمبيوتر</span>
          </button>
        </div>

        {loading && <StateBox kind="loading" title="جارٍ تحميل الأجهزة..." />}
        {error && <StateBox kind="error" title="تعذّر التحديث" reason={error} actionLabel="إعادة المحاولة" onAction={() => void load()} />}

        {!loading && devices.length === 0 && (
          <p className="muted">لا توجد أجهزة كمبيوتر مقترنة بعد. اضغط «ربط كمبيوتر» للربط المباشر عبر IP بدون باركود.</p>
        )}

        {devices.map((d) => (
          <div key={d.pairingId} className="card" style={{ padding: 12, background: 'var(--surface-alt)' }}>
            <div className="row-between">
              <div className="row">
                <Laptop size={20} color="var(--primary)" />
                <div>
                  <div style={{ fontWeight: 700 }}>{d.name}</div>
                  <div className="muted">
                    {d.online
                      ? 'متاح للاتصال الآن'
                      : `غير متصل · آخر ظهور ${formatRelativePastAr(d.lastSeenAt)}`}
                  </div>
                </div>
              </div>
              <span className={`badge ${d.online ? 'badge-success' : 'badge-muted'}`}>
                {d.online ? 'متاح للاتصال' : 'غير متصل'}
              </span>
            </div>

            <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
              <span className="badge badge-muted">مشاهدة: {d.permissions.view ? 'مسموح' : 'ممنوع'}</span>
              <span className="badge badge-muted">تحكم: {d.permissions.control ? 'مسموح' : 'ممنوع'}</span>
              <span className="badge badge-muted">ملفات: {d.permissions.files ? 'مسموح' : 'ممنوع'}</span>
              <span className="badge badge-muted">
                دخول أثناء الغياب: {d.permissions.unattended ? 'مفعل' : 'معطل'}
              </span>
            </div>

            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={revokingId === d.pairingId}
                onClick={() => void handleRevoke(d.pairingId)}
              >
                <Trash2 size={15} />
                <span>{revokingId === d.pairingId ? 'جارٍ الإلغاء...' : 'إلغاء الاقتران وإنهاء الجلسة'}</span>
              </button>
            </div>
          </div>
        ))}
      </div>

      <AiSettingsCard />

      <div className="card col">
        <div className="row">
          <Wifi size={19} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>الروابط الدائمة والربط عبر IP</h2>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          انتقل للرابط الدائم عبر IP مع نقل الربط تلقائيًا بدون باركود أو فقدان للأجهزة المقترنة.
        </p>

        {transferError && (
          <StateBox kind="error" title="تعذّر نقل الربط" reason={transferError} />
        )}

        {permanentLinkRows.map((item) => (
          <div
            key={item.key}
            className="col"
            style={{ gap: 8, padding: '10px 12px', borderRadius: 12, background: 'var(--surface-alt)' }}
          >
            <div className="row-between">
              <div style={{ fontSize: '0.84rem', fontWeight: 700 }}>{item.label}</div>
              <span className="badge badge-muted">{item.badge}</span>
            </div>
            <div className="ltr" style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
              {item.url}
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={transferringUrl === item.url}
                onClick={() => void handleOpenWithTransfer(item.url)}
              >
                <ExternalLink size={14} />
                <span>{transferringUrl === item.url ? 'جارٍ نقل الربط...' : 'فتح مع نقل الربط تلقائيًا'}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleCopy(item.key, item.url)}
              >
                {copiedKey === item.key ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === item.key ? 'تم النسخ' : 'نسخ'}</span>
              </button>
            </div>
          </div>
        ))}

        <div
          className="col"
          style={{ gap: 8, padding: '12px', borderRadius: 12, background: 'var(--surface-alt)' }}
        >
          <div className="row">
            <ShieldCheck size={18} color="var(--primary)" />
            <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>تثبيت ملف الربط الدائم للآيفون (مرة واحدة فقط)</div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <a className="btn btn-primary btn-sm" href={resolveApiUrl('/install/jisr-lan.mobileconfig')}>
              <Download size={14} />
              <span>تنزيل ملف IP الدائم (.mobileconfig)</span>
            </a>
            <a className="btn btn-secondary btn-sm" href={resolveApiUrl('/install/jisr-ca.crt')}>
              <ShieldCheck size={14} />
              <span>الشهادة المحلية فقط</span>
            </a>
          </div>
          <div className="muted" style={{ fontSize: '0.8rem', lineHeight: 1.6 }}>
            1) ثبّت الملف من <strong>الإعدادات ← عام ← VPN وإدارة الجهاز</strong>.
            <br />
            2) فعّل الثقة مرة واحدة من <strong>الإعدادات ← عام ← حول ← إعدادات الثقة في الشهادات</strong> لشهادة <strong>Jisr Local Root CA</strong>.
          </div>
        </div>

        <div className="row" style={{ gap: 8 }}>
          <input
            type="url"
            dir="ltr"
            className="input ltr"
            placeholder="https://... (عنوان خادم مخصص اختياري)"
            value={serverInput}
            onChange={(e) => setServerInput(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setServerBaseUrl(serverInput);
              setServerSavedNote('تم حفظ عنوان الخادم وإعادة الاتصال فورًا.');
              setTimeout(() => setServerSavedNote(null), 3000);
              void load();
            }}
          >
            حفظ
          </button>
        </div>
        {serverSavedNote && <div className="badge badge-success">{serverSavedNote}</div>}
      </div>

      <FreeCallSettingsCard />
      <SmartTriggersCard />
      <JarvisControlSection />
      <ProSettingsSection />

      <div className="card col">
        <h2 className="card-title">تفضيلات وسجل مكالمات جسر</h2>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/phone-setup')}>
            <PhoneCall size={17} />
            <span>ساعات الهدوء وتفضيلات التذكير</span>
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/calls')}>
            <History size={17} />
            <span>سجل المكالمات</span>
          </button>
        </div>
      </div>

      <div className="card col">
        <div className="row">
          <Smartphone size={19} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>تثبيت جسر كتطبيق على الآيفون (iPhone)</h2>
        </div>
        <div className="ios-guide-step">
          <span className="ios-step-num">1</span>
          <div>افتح رابط خادم «جسر» الدائم في متصفح <strong>Safari</strong> على الآيفون أو ثبّت ملف <strong>jisr-lan.mobileconfig</strong> أعلاه.</div>
        </div>
        <div className="ios-guide-step">
          <span className="ios-step-num">2</span>
          <div>اضغط زر <strong>المشاركة</strong> أسفل الشاشة ثم اختر <strong>«إضافة إلى الصفحة الرئيسية»</strong> ليظهر بأيقونة جسر الأصلية.</div>
        </div>
      </div>
    </div>
  );
};
