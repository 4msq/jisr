import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Maximize2, Minimize2, RefreshCw } from 'lucide-react';
import { apiFetch, resolveApiUrl } from '../lib/api';

export const SaduDashboardPage: React.FC = () => {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [iframeSrc, setIframeSrc] = useState<string>('');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const initSession = useCallback(async () => {
    setError(null);
    setReady(false);
    try {
      const res = await apiFetch<{ ok: boolean; url: string }>('/api/sadu/cookie', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const target = resolveApiUrl(res.url || '/sadu-proxy/reports');
      setIframeSrc(target);
      setReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تجهيز جلسة لوحة سدو');
    }
  }, []);

  useEffect(() => {
    void initSession();
  }, [initSession]);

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
              background: ready ? '#34d399' : '#f59e0b',
              boxShadow: ready ? '0 0 8px rgba(52,211,153,0.85)' : 'none',
              flexShrink: 0,
            }}
          />
          <strong style={{ fontSize: 14, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            لوحة سدو — التحكم الكامل
          </strong>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
            href="https://sadugame.netlify.app/reports"
            target="_blank"
            rel="noopener noreferrer"
            className="btn"
            style={{ padding: '6px 10px', fontSize: 12, textDecoration: 'none' }}
            title="فتح في المتصفح الخارجي"
          >
            <ExternalLink size={14} />
          </a>
        </div>
      </div>

      {error ? (
        <div className="card col" style={{ gap: 10, padding: 16 }}>
          <div style={{ fontWeight: 700 }}>تعذّر تحميل لوحة سدو</div>
          <div className="muted" style={{ fontSize: 13 }}>{error}</div>
          <button type="button" className="btn btn-primary" onClick={() => void initSession()}>
            إعادة المحاولة
          </button>
        </div>
      ) : !ready ? (
        <div
          className="card"
          style={{
            flex: 1,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
          }}
        >
          <div className="muted">جارٍ فتح لوحة سدو واستعادة الجلسة الدائمة…</div>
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
