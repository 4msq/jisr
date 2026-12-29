import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Bell, CheckCircle2, Loader2, ShieldAlert, X } from 'lucide-react';
import type { PcAlertDto } from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';

export const GlobalAlertToast: React.FC = () => {
  const [alert, setAlert] = useState<PcAlertDto | null>(null);
  const [acting, setActing] = useState(false);
  const [actionDoneMsg, setActionDoneMsg] = useState<string | null>(null);

  useEffect(() => {
    let dismissTimer: number | null = null;
    const unsub = phoneWs.onMessage((msg) => {
      if (msg.type === 'pc.alert' && msg.alert) {
        setAlert(msg.alert);
        setActionDoneMsg(null);
        setActing(false);
        if (dismissTimer) window.clearTimeout(dismissTimer);
        const holdMs = msg.alert.imageUrl || msg.alert.suggestedAction ? 16_000 : 9000;
        dismissTimer = window.setTimeout(() => setAlert(null), holdMs);
      } else if (msg.type === 'budget.updated') {
        const sev = msg.todayRemaining < 0 ? 'critical' : msg.todayRemaining === 0 ? 'warning' : 'info';
        setAlert({
          id: `budget-${Date.now()}`,
          accountId: '',
          desktopId: '',
          desktopName: 'ميزانية جسر',
          kind: 'custom',
          severity: sev,
          title: msg.noticeTitle || `جسر · تم خصم ${msg.amount} ر.س من الميزانية اليومية`,
          body:
            msg.noticeBody ||
            `${msg.title} · باقي لك اليوم: ${msg.todayRemaining} ر.س · ميزانية بكرة: ${msg.tomorrowProjectedBudget} ر.س`,
          readAt: null,
          createdAt: new Date().toISOString(),
        });
        setActionDoneMsg(null);
        setActing(false);
        if (dismissTimer) window.clearTimeout(dismissTimer);
        dismissTimer = window.setTimeout(() => setAlert(null), 9000);
      }
    });
    return () => {
      unsub();
      if (dismissTimer) window.clearTimeout(dismissTimer);
    };
  }, []);

  if (!alert) return null;

  const accent =
    alert.severity === 'critical'
      ? '#ff453a'
      : alert.severity === 'warning'
        ? '#ff9f0a'
        : '#38bdf8';

  const handleRunSuggestedAction = async () => {
    if (!alert.suggestedAction) return;
    setActing(true);
    try {
      const res = await apiFetch<{ ok: boolean; message?: string }>(
        `/api/alerts/${encodeURIComponent(alert.id)}/act`,
        { method: 'POST', body: '{}' }
      );
      setActionDoneMsg(res.message || 'تم التنفيذ بنجاح ✓');
      window.setTimeout(() => setAlert(null), 2200);
    } catch (err) {
      setActionDoneMsg(err instanceof Error ? err.message : 'تعذّر التنفيذ');
    } finally {
      setActing(false);
    }
  };

  const node = (
    <div
      role="status"
      aria-live="assertive"
      data-testid="global-pc-alert-toast"
      style={{
        position: 'fixed',
        top: 'calc(env(safe-area-inset-top, 0px) + 12px)',
        left: '50%',
        transform: 'translateX(-50%)',
        width: 'min(410px, calc(100vw - 24px))',
        zIndex: 9550,
        borderRadius: 20,
        padding: '12px 14px',
        background: 'rgba(13, 20, 36, 0.94)',
        border: `1px solid ${accent}66`,
        boxShadow: '0 18px 46px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.16)',
        backdropFilter: 'blur(24px) saturate(180%)',
        WebkitBackdropFilter: 'blur(24px) saturate(180%)',
        color: '#f4f8ff',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        direction: 'rtl',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div
          style={{
            width: 34,
            height: 34,
            borderRadius: 11,
            display: 'grid',
            placeItems: 'center',
            flexShrink: 0,
            background: `${accent}26`,
            color: accent,
          }}
        >
          {alert.kind === 'guard_intrusion' ? (
            <ShieldAlert size={18} />
          ) : alert.kind === 'download_done' ? (
            <CheckCircle2 size={18} />
          ) : alert.severity === 'info' ? (
            <Bell size={18} />
          ) : (
            <AlertTriangle size={18} />
          )}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: '0.86rem' }}>{alert.title}</div>
          <div style={{ fontSize: '0.76rem', color: 'rgba(232, 242, 255, 0.80)', lineHeight: 1.4 }}>
            {alert.body}
          </div>
        </div>
        <button
          type="button"
          aria-label="إغلاق التنبيه"
          onClick={() => setAlert(null)}
          style={{
            width: 28,
            height: 28,
            borderRadius: 999,
            border: 'none',
            background: 'rgba(255, 255, 255, 0.10)',
            color: '#fff',
            display: 'grid',
            placeItems: 'center',
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          <X size={14} />
        </button>
      </div>

      {alert.imageUrl && (
        <img
          src={alert.imageUrl}
          alt="لقطة الحماية"
          style={{
            width: '100%',
            maxHeight: 190,
            objectFit: 'cover',
            borderRadius: 12,
            border: '0.5px solid rgba(255,255,255,0.16)',
          }}
        />
      )}

      {alert.suggestedAction && !actionDoneMsg && (
        <button
          type="button"
          disabled={acting}
          onClick={() => void handleRunSuggestedAction()}
          style={{
            width: '100%',
            minHeight: 38,
            borderRadius: 12,
            border: 'none',
            background: accent,
            color: '#fff',
            fontWeight: 700,
            fontSize: '0.82rem',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            cursor: 'pointer',
          }}
        >
          {acting && <Loader2 size={14} className="spin" />}
          <span>{alert.suggestedAction.label}</span>
        </button>
      )}

      {actionDoneMsg && (
        <div style={{ fontSize: '0.78rem', color: '#34d399', fontWeight: 700 }}>{actionDoneMsg}</div>
      )}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
};
