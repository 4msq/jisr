import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Link2, Maximize2, Minimize2, RefreshCw } from 'lucide-react';
import { apiFetch, resolveApiUrl } from '../lib/api';

const LOCAL_SAVED_URL_KEY = 'jisr_sadu_saved_url_v1';

export const SaduDashboardPage: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [iframeSrc, setIframeSrc] = useState<string>('');
  const [savedUrl, setSavedUrl] = useState<string | null>(() => {
    try {
      return localStorage.getItem(LOCAL_SAVED_URL_KEY) || null;
    } catch {
      return null;
    }
  });
  const [urlInput, setUrlInput] = useState('');
  const [editingUrl, setEditingUrl] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const saveAndOpenUrl = useCallback(async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\/.+/.test(trimmed)) {
      setError('أدخل رابطًا صحيحًا يبدأ بـ https://');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch<{ ok: boolean; dashboardUrl: string; url: string }>('/api/sadu/config', {
        method: 'POST',
        body: JSON.stringify({ url: trimmed }),
      });
      try {
        localStorage.setItem(LOCAL_SAVED_URL_KEY, res.dashboardUrl);
      } catch {
        // ignore
      }
      setSavedUrl(res.dashboardUrl);
      setIframeSrc(resolveApiUrl(res.url));
      setEditingUrl(false);
      setUrlInput('');
      setFrameKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر حفظ رابط اللوحة');
    } finally {
      setSaving(false);
      setLoading(false);
    }
  }, []);

  const initSession = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        configured: boolean;
        dashboardUrl: string | null;
        url: string | null;
      }>('/api/sadu/cookie', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      if (res.configured && res.url && res.dashboardUrl) {
        try {
          localStorage.setItem(LOCAL_SAVED_URL_KEY, res.dashboardUrl);
        } catch {
          // ignore
        }
        setSavedUrl(res.dashboardUrl);
        setIframeSrc(resolveApiUrl(res.url));
        setLoading(false);
        return;
      }

      // If server restarted (e.g. Render free tier) but phone still has the permanent saved link, restore it silently!
      let localUrl: string | null = null;
      try {
        localUrl = localStorage.getItem(LOCAL_SAVED_URL_KEY);
      } catch {
        // ignore
      }
      if (localUrl && /^https?:\/\/.+/.test(localUrl)) {
        await saveAndOpenUrl(localUrl);
        return;
      }

      setSavedUrl(null);
      setIframeSrc('');
      setLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تجهيز جلسة لوحة سدو');
      setLoading(false);
    }
  }, [saveAndOpenUrl]);

  useEffect(() => {
    void initSession();
  }, [initSession]);

  const showAddForm = !loading && (!savedUrl || !iframeSrc || editingUrl);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        ...(fullscreen
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: 9500,
              background: '#0b1220',
              padding: 'env(safe-area-inset-top, 8px) 0 env(safe-area-inset-bottom, 0px)',
            }
          : {
              height: 'calc(100dvh - 148px)',
              minHeight: 520,
            }),
      }}
    >
      <div
        className="card"
        style={{
          padding: '8px 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          margin: fullscreen ? '0 8px' : 0,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: 999,
              background: iframeSrc ? '#34d399' : '#f59e0b',
              boxShadow: iframeSrc ? '0 0 8px rgba(52,211,153,0.85)' : 'none',
              flexShrink: 0,
            }}
          />
          <strong style={{ fontSize: 14, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            لوحة سدو
          </strong>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {savedUrl && (
            <>
              <button
                type="button"
                className="btn"
                style={{ padding: '6px 10px', fontSize: 12 }}
                onClick={() => {
                  setUrlInput(savedUrl);
                  setEditingUrl((v) => !v);
                }}
                title="تغيير الرابط"
              >
                <Link2 size={14} />
              </button>
              <button
                type="button"
                className="btn"
                style={{ padding: '6px 10px', fontSize: 12 }}
                onClick={() => setFrameKey((k) => k + 1)}
                title="تحديث اللوحة"
              >
                <RefreshCw size={14} />
              </button>
              <button
                type="button"
                className="btn"
                style={{ padding: '6px 10px', fontSize: 12 }}
                onClick={() => setFullscreen((f) => !f)}
                title={fullscreen ? 'تصغير' : 'ملء الشاشة'}
              >
                {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <a
                href={savedUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn"
                style={{ padding: '6px 10px', fontSize: 12, textDecoration: 'none' }}
                title="فتح في المتصفح الخارجي"
              >
                <ExternalLink size={14} />
              </a>
            </>
          )}
        </div>
      </div>

      {loading ? (
        <div
          className="card"
          style={{
            flex: 1,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
          }}
        >
          <div className="muted">جارٍ تجهيز لوحة سدو…</div>
        </div>
      ) : showAddForm ? (
        <div className="card col" style={{ gap: 14, padding: 18 }}>
          <div className="row" style={{ gap: 10, alignItems: 'center' }}>
            <Link2 size={20} style={{ color: '#38bdf8' }} />
            <h2 style={{ margin: 0, fontSize: 17 }}>
              {savedUrl ? 'تغيير رابط الداشبورد' : 'أضف رابط الداشبورد'}
            </h2>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65 }}>
            الصق رابط لوحة سدو هنا مرة واحدة فقط — سيُحفظ ثابتًا إلى الأبد في جوالك وعلى الخادم، ولن يُغلق أو يُطلب منك إضافته مرة أخرى.
          </p>
          <form
            className="col"
            style={{ gap: 10 }}
            onSubmit={(e) => {
              e.preventDefault();
              void saveAndOpenUrl(urlInput);
            }}
          >
            <input
              type="url"
              dir="ltr"
              className="input"
              placeholder="https://sadugame.netlify.app/admin?pair=..."
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              required
              autoFocus
            />
            {error && (
              <div style={{ color: '#f87171', fontSize: 13 }}>{error}</div>
            )}
            <div className="row" style={{ gap: 8 }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={saving || !urlInput.trim()}
                style={{ flex: 1 }}
              >
                {saving ? 'جارٍ الحفظ والفتح…' : 'حفظ وفتح اللوحة للأبد'}
              </button>
              {savedUrl && editingUrl && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setEditingUrl(false)}
                >
                  إلغاء
                </button>
              )}
            </div>
          </form>
        </div>
      ) : (
        <iframe
          key={frameKey}
          ref={iframeRef}
          src={iframeSrc}
          title="لوحة سدو"
          style={{
            flex: 1,
            width: '100%',
            border: '1px solid rgba(148,163,184,0.18)',
            borderRadius: fullscreen ? 0 : 18,
            background: '#0b1220',
          }}
          allow="clipboard-read; clipboard-write"
        />
      )}
    </div>
  );
};
