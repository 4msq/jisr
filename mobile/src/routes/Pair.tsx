import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import jsQR from 'jsqr';
import { QrCode, Camera, Link2, CheckCircle2, Wifi, Laptop, RefreshCw, Zap } from 'lucide-react';
import { computeKeyFingerprint, formatRelativePastAr } from '@jisr/shared';
import { apiFetch, fetchDevices, phoneWs, resolveApiUrl } from '../lib/api';
import { getOrCreatePhoneKeyPair } from '../lib/keys';
import { mobileDb } from '../lib/db';
import { StateBox } from '../components/AsyncState';

interface QrPayload {
  pairingId: string;
  secret: string;
  desktopId: string;
  desktopKeyFingerprint: string;
  server?: string;
}

interface DiscoveredDesktop {
  desktopId: string;
  name: string;
  online: boolean;
  lastSeenAt: string | null;
}

function decodeQrUrl(raw: string): QrPayload {
  const trimmed = raw.trim();
  const hashIdx = trimmed.indexOf('#');
  const token = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : trimmed;
  // base64url to base64
  const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const json = decodeURIComponent(escape(atob(b64 + pad)));
  const parsed = JSON.parse(json) as QrPayload;
  if (!parsed.pairingId || !parsed.secret || !parsed.desktopKeyFingerprint) {
    throw new Error('بيانات رمز الاقتران غير مكتملة');
  }
  return parsed;
}

export const PairPage: React.FC = () => {
  const navigate = useNavigate();
  const [mode, setMode] = useState<'direct' | 'qr'>('direct');
  const [discovered, setDiscovered] = useState<DiscoveredDesktop[]>([]);
  const [discoverLoading, setDiscoverLoading] = useState(true);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [directTargetId, setDirectTargetId] = useState<string | null>(null);
  const [preferredTailscaleUrl, setPreferredTailscaleUrl] = useState<string | null>(null);

  const [linkInput, setLinkInput] = useState('');
  const [phoneName, setPhoneName] = useState('جوالي');
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'claiming' | 'waiting' | 'approved' | 'rejected' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [claimInfo, setClaimInfo] = useState<{
    pairingId: string;
    desktopName: string;
    sas: string;
  } | null>(null);

  const pairOriginRef = useRef<'direct' | 'qr'>('direct');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const stopCamera = () => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) t.stop();
      streamRef.current = null;
    }
    setScanning(false);
  };

  const loadDiscoveredDesktops = useCallback(async () => {
    setDiscoverLoading(true);
    setDiscoverError(null);
    try {
      const res = await fetch(resolveApiUrl('/api/pairing/discover'));
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'تعذر اكتشاف أجهزة الكمبيوتر على الشبكة');
      }
      const raw = (await res.json()) as DiscoveredDesktop[] | { desktops?: DiscoveredDesktop[] };
      const list = Array.isArray(raw) ? raw : raw.desktops ?? [];
      setDiscovered(list);
    } catch (err) {
      setDiscoverError(err instanceof Error ? err.message : 'تعذر اكتشاف أجهزة الكمبيوتر');
    } finally {
      setDiscoverLoading(false);
    }
  }, []);

  useEffect(() => {
    void mobileDb.identity.get('me').then((id) => {
      if (id?.phoneName) setPhoneName(id.phoneName);
    });
    if (window.location.hash && window.location.hash.length > 1) {
      const fullUrl = window.location.href;
      setMode('qr');
      setLinkInput(fullUrl);
      void handleClaim(fullUrl);
    } else {
      void loadDiscoveredDesktops();
    }
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll / listen for approval once claimed (works for both Direct IP and QR flows)
  useEffect(() => {
    if (status !== 'waiting' || !claimInfo) return;
    let active = true;

    const unsub = phoneWs.onMessage((msg) => {
      if (msg.type === 'pairing.approved') {
        void fetchDevices().then(() => {
          if (active) setStatus('approved');
        });
      }
    });

    const timer = window.setInterval(async () => {
      try {
        const res = await apiFetch<{ status: string }>(`/api/pairing/sessions/${claimInfo.pairingId}`);
        if (!active) return;
        if (res.status === 'approved') {
          await fetchDevices();
          setStatus('approved');
        } else if (res.status === 'rejected') {
          setStatus('rejected');
        } else if (res.status === 'expired') {
          setErrorMsg('انتهت مهلة جلسة الاقتران — أعد إرسال الطلب مرة أخرى.');
          setStatus('error');
        }
      } catch {
        // keep polling
      }
    }, 1500);

    return () => {
      active = false;
      unsub();
      clearInterval(timer);
    };
  }, [status, claimInfo]);

  // Auto-prefer Tailscale permanent URL when phone is in the same tailnet
  useEffect(() => {
    let active = true;
    void fetch(resolveApiUrl('/api/health'))
      .then((r) => (r.ok ? r.json() : null))
      .then(async (h: { tailscaleUrl?: string | null } | null) => {
        if (!active || !h?.tailscaleUrl) return;
        const tsUrl = h.tailscaleUrl.replace(/\/+$/, '');
        if (window.location.origin.replace(/\/+$/, '') === tsUrl) return;
        try {
          const ctrl = new AbortController();
          const t = window.setTimeout(() => ctrl.abort(), 2000);
          const probe = await fetch(`${tsUrl}/api/health`, { signal: ctrl.signal });
          window.clearTimeout(t);
          if (active && probe.ok) {
            setPreferredTailscaleUrl(tsUrl);
          }
        } catch {
          // Not on same tailnet — stay on LAN fallback silently
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Reconnect WS & sync fresh devices immediately upon pairing approval, and auto-navigate home
  useEffect(() => {
    if (status !== 'approved') return;
    phoneWs.reconnectNow();
    void fetchDevices().catch(() => {});
    if (pairOriginRef.current !== 'direct') return;
    const t = window.setTimeout(() => {
      navigate('/');
    }, 1200);
    return () => clearTimeout(t);
  }, [status, navigate]);

  const startCamera = async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      streamRef.current = stream;
      setScanning(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play();
          requestAnimationFrame(scanFrame);
        }
      });
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? `تعذّر الوصول إلى الكاميرا (${err.message}). يمكنك لصق رابط الاقتران يدويًا أدناه.`
          : 'تعذّر الوصول إلى الكاميرا. يمكنك لصق رابط الاقتران يدويًا أدناه.'
      );
      setScanning(false);
    }
  };

  const scanFrame = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !streamRef.current) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(img.data, img.width, img.height);
        if (code?.data) {
          stopCamera();
          setLinkInput(code.data);
          void handleClaim(code.data);
          return;
        }
      }
    }
    requestAnimationFrame(scanFrame);
  };

  const handleDirectPair = async (desktopId: string) => {
    setErrorMsg(null);
    setDirectTargetId(desktopId);
    pairOriginRef.current = 'direct';
    setStatus('claiming');
    try {
      const kp = await getOrCreatePhoneKeyPair();
      const res = await apiFetch<{
        pairingId: string;
        sas: string;
        expiresAt: string;
        desktopName: string;
        status: string;
      }>('/api/pairing/direct', {
        method: 'POST',
        body: JSON.stringify({
          desktopId,
          phoneName: phoneName.trim() || 'جوالي',
          phonePublicKey: kp.publicKeySpkiB64,
        }),
      });

      setClaimInfo({
        pairingId: res.pairingId,
        desktopName: res.desktopName,
        sas: res.sas,
      });
      setStatus('waiting');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل إرسال طلب الربط المباشر');
      setStatus('error');
    } finally {
      setDirectTargetId(null);
    }
  };

  const handleClaim = async (rawValue = linkInput) => {
    setErrorMsg(null);
    pairOriginRef.current = 'qr';
    setStatus('claiming');
    try {
      const payload = decodeQrUrl(rawValue);
      const kp = await getOrCreatePhoneKeyPair();
      const res = await apiFetch<{
        pairingId: string;
        desktopId: string;
        desktopName: string;
        desktopPublicKey: string;
        sas: string;
      }>('/api/pairing/claim', {
        method: 'POST',
        body: JSON.stringify({
          pairingId: payload.pairingId,
          secret: payload.secret,
          phonePublicKey: kp.publicKeySpkiB64,
          phoneName: phoneName.trim() || 'جوالي',
        }),
      });

      const actualFp = await computeKeyFingerprint(res.desktopPublicKey);
      if (actualFp !== payload.desktopKeyFingerprint) {
        throw new Error('بصمة مفتاح الكمبيوتر لا تطابق رمز QR — تم رفض الاقتران لأسباب أمنية');
      }

      setClaimInfo({
        pairingId: res.pairingId,
        desktopName: res.desktopName,
        sas: res.sas,
      });
      setStatus('waiting');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'فشل الاقتران');
      setStatus('error');
    }
  };

  return (
    <div className="col">
      <div className="card col">
        <div className="row">
          <Wifi size={22} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>ربط مباشر عبر IP الشبكة (بدون باركود)</h2>
        </div>

        {status === 'approved' && (
          <div className="col">
            <div className="badge badge-success">
              <CheckCircle2 size={16} />
              <span>تم الاقتران بنجاح مع {claimInfo?.desktopName}</span>
            </div>
            <button type="button" className="btn btn-primary" onClick={() => navigate('/')}>
              العودة إلى الرئيسية
            </button>
          </div>
        )}

        {status === 'rejected' && (
          <StateBox
            kind="error"
            title="تم رفض طلب الاقتران من الكمبيوتر"
            reason="تأكد من مطابقة الرمز ثم أعد المحاولة."
            actionLabel="محاولة جديدة"
            onAction={() => {
              setStatus('idle');
              setClaimInfo(null);
            }}
          />
        )}

        {status === 'waiting' && claimInfo && (
          <div className="col">
            <p className="muted" style={{ margin: 0 }}>
              تحقق من تطابق هذا الرمز مع الرمز الظاهر على شاشة <strong>{claimInfo.desktopName}</strong> ثم اضغط «موافقة على الاقتران» من الكمبيوتر:
            </p>
            <div className="sas-box" data-testid="sas-code">
              {claimInfo.sas}
            </div>
            <StateBox kind="loading" title="بانتظار الموافقة على الكمبيوتر..." />
          </div>
        )}

        {(status === 'idle' || status === 'claiming' || status === 'error') && (
          <>
            {preferredTailscaleUrl && (
              <div
                className="card"
                style={{
                  marginBottom: 12,
                  borderColor: 'rgba(56, 189, 248, 0.45)',
                  background: 'rgba(14, 165, 233, 0.08)',
                }}
              >
                <div style={{ fontWeight: 700, marginBottom: 4 }}>تم اكتشاف رابط Tailscale الدائم</div>
                <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
                  جوالك متصل بنفس شبكة Tailscale — يُفضّل الإقران عبر الرابط الدائم ليعمل من أي مكان:
                </div>
                <a
                  href={`${preferredTailscaleUrl}/pair${window.location.hash || ''}`}
                  className="btn btn-primary"
                  style={{ display: 'inline-flex', textDecoration: 'none' }}
                >
                  الانتقال إلى رابط Tailscale الدائم
                </a>
              </div>
            )}
            <div className="ios-segmented" role="tablist" aria-label="طريقة الربط">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'direct'}
                className={`ios-seg-btn ${mode === 'direct' ? 'active' : ''}`}
                onClick={() => {
                  stopCamera();
                  setMode('direct');
                  void loadDiscoveredDesktops();
                }}
              >
                ربط مباشر عبر IP
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'qr'}
                className={`ios-seg-btn ${mode === 'qr' ? 'active' : ''}`}
                onClick={() => setMode('qr')}
              >
                أو عبر رمز QR
              </button>
            </div>

            <div className="field">
              <label htmlFor="phone-name">اسم هذا الجوال</label>
              <input
                id="phone-name"
                className="input"
                value={phoneName}
                onChange={(e) => setPhoneName(e.target.value)}
                placeholder="جوالي"
              />
            </div>

            {mode === 'direct' ? (
              <div className="col">
                <div className="row-between">
                  <span className="muted" style={{ fontSize: '0.88rem' }}>
                    الأجهزة المكتشفة على هذا الخادم:
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={discoverLoading}
                    onClick={() => void loadDiscoveredDesktops()}
                  >
                    <RefreshCw size={14} />
                    <span>تحديث</span>
                  </button>
                </div>

                {discoverLoading && <StateBox kind="loading" title="جارٍ البحث عن الكمبيوتر على الشبكة..." />}

                {discoverError && (
                  <StateBox
                    kind="error"
                    title="تعذر اكتشاف الأجهزة"
                    reason={discoverError}
                    actionLabel="إعادة المحاولة"
                    onAction={() => void loadDiscoveredDesktops()}
                  />
                )}

                {!discoverLoading && !discoverError && discovered.length === 0 && (
                  <StateBox
                    kind="offline"
                    title="لم يتم العثور على كمبيوتر مسجّل بعد"
                    reason="تأكد من فتح تطبيق «جسر» على كمبيوتر Windows المتصل بنفس الخادم ثم اضغط تحديث."
                    actionLabel="تحديث القائمة"
                    onAction={() => void loadDiscoveredDesktops()}
                  />
                )}

                {discovered.map((pc) => (
                  <div
                    key={pc.desktopId}
                    className="card col"
                    style={{ padding: 12, background: 'var(--surface-alt)', gap: 10 }}
                  >
                    <div className="row-between">
                      <div className="row">
                        <Laptop size={20} color="var(--primary)" />
                        <div>
                          <div style={{ fontWeight: 700 }}>{pc.name}</div>
                          <div className="muted" style={{ fontSize: '0.82rem' }}>
                            {pc.online
                              ? 'متصل الآن وجاهز للربط المباشر'
                              : `غير متصل · آخر ظهور ${formatRelativePastAr(pc.lastSeenAt)}`}
                          </div>
                        </div>
                      </div>
                      <span className={`badge ${pc.online ? 'badge-success' : 'badge-muted'}`}>
                        {pc.online ? 'متصل' : 'غير متصل'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid={`direct-pair-${pc.desktopId}`}
                      disabled={!pc.online || status === 'claiming'}
                      onClick={() => void handleDirectPair(pc.desktopId)}
                    >
                      <Zap size={17} />
                      <span>
                        {status === 'claiming' && directTargetId === pc.desktopId
                          ? 'جارٍ إرسال طلب الربط...'
                          : 'ربط مباشر الآن'}
                      </span>
                    </button>
                  </div>
                ))}

                {status === 'error' && errorMsg && (
                  <StateBox
                    kind="error"
                    title="تعذّر إتمام الربط المباشر"
                    reason={errorMsg}
                    actionLabel="إعادة التحديث"
                    onAction={() => {
                      setStatus('idle');
                      setErrorMsg(null);
                      void loadDiscoveredDesktops();
                    }}
                  />
                )}
              </div>
            ) : (
              <div className="col">
                <div className="row" style={{ gap: 6 }}>
                  <QrCode size={18} color="var(--primary)" />
                  <span className="muted" style={{ fontSize: '0.88rem' }}>
                    الربط البديل عبر مسح رمز QR أو لصق رابط الاقتران
                  </span>
                </div>

                {!scanning ? (
                  <button type="button" className="btn btn-secondary" onClick={startCamera}>
                    <Camera size={18} />
                    <span>مسح رمز QR بالكاميرا</span>
                  </button>
                ) : (
                  <div className="col">
                    <video ref={videoRef} playsInline muted style={{ width: '100%', borderRadius: 12, background: '#000' }} />
                    <canvas ref={canvasRef} style={{ display: 'none' }} />
                    <button type="button" className="btn btn-secondary" onClick={stopCamera}>
                      إيقاف الكاميرا
                    </button>
                  </div>
                )}

                {cameraError && (
                  <StateBox
                    kind="permission"
                    title="تعذّر استخدام الكاميرا"
                    reason={cameraError}
                  />
                )}

                <div className="field">
                  <label htmlFor="pair-link">أو الصق رابط الاقتران هنا</label>
                  <input
                    id="pair-link"
                    className="input ltr-inline"
                    dir="ltr"
                    value={linkInput}
                    onChange={(e) => setLinkInput(e.target.value)}
                    placeholder="https://.../pair#..."
                  />
                </div>

                {status === 'error' && errorMsg && (
                  <StateBox
                    kind="error"
                    title="تعذّر إتمام الاقتران"
                    reason={errorMsg}
                    actionLabel="إعادة المحاولة"
                    onAction={() => void handleClaim()}
                  />
                )}

                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!linkInput.trim() || status === 'claiming'}
                  onClick={() => void handleClaim()}
                >
                  <Link2 size={18} />
                  <span>{status === 'claiming' ? 'جارٍ التحقق...' : 'ربط بالكمبيوتر'}</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
