import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Eye,
  Hand,
  Home,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  Power,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Volume2,
  VolumeX,
  ZoomOut,
} from 'lucide-react';
import type { PairedDeviceDto, QualityMode, ViewMode } from '@jisr/shared';
import { apiFetch, fetchDevices, phoneWs } from '../lib/api';
import { mobileDb } from '../lib/db';
import { StateBox } from '../components/AsyncState';
import { AssistantChatPanel } from '../components/AssistantChatPanel';
import { QuickRemotePanel } from '../components/QuickRemotePanel';
import { attachGestureSurface } from '../rtc/gestures';
import { runLatencyProbe, type LatencyProbeResult } from '../rtc/latencyProbe';
import { rtcSessionManager } from '../rtc/manager';
import { fileTransferEngine } from '../transfer/engine';

const MODIFIER_VKS: Record<'ctrl' | 'alt' | 'shift', number> = {
  ctrl: 0x11,
  alt: 0x12,
  shift: 0x10,
};

const SPECIAL_KEYS: Array<{ label: string; vk: number; testId?: string }> = [
  { label: 'Esc', vk: 0x1b },
  { label: 'Tab', vk: 0x09 },
  { label: 'Enter', vk: 0x0d },
  { label: '⌫', vk: 0x08 },
  { label: 'Del', vk: 0x2e },
  { label: 'Win', vk: 0x5b },
];

export const ComputerPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requestedDesktopId = searchParams.get('desktopId');
  const autoStart = searchParams.get('autoStart') === '1';
  const requestedMonitorNum = searchParams.get('monitor');

  const [desktops, setDesktops] = useState<PairedDeviceDto[]>([]);
  const [selectedDesktopId, setSelectedDesktopId] = useState<string>('');
  const [loadingDevices, setLoadingDevices] = useState(true);

  const [snap, setSnap] = useState(() => rtcSessionManager.getSnapshot());
  const phase = snap.purpose === 'desktop' ? snap.phase : 'idle';
  const phaseReason = snap.purpose === 'desktop' ? snap.phaseReason : '';
  const monitors = snap.monitors;
  const streams = snap.streams;
  const stats = snap.stats;
  const protectedState = snap.protectedState;
  const controlDenied = snap.controlDenied;

  const [viewMode, setViewMode] = useState<ViewMode>('dual');
  const [selectedMonitorId, setSelectedMonitorId] = useState<string>('');
  const [focusMonitorId, setFocusMonitorId] = useState<string | null>(null);
  const [quality, setQuality] = useState<QualityMode>('responsive');
  const [viewOnly, setViewOnly] = useState(false);
  const [panMode, setPanMode] = useState(false);
  const [nextRightClick, setNextRightClick] = useState(false);
  const [showKeyBar, setShowKeyBar] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [probeResult, setProbeResult] = useState<LatencyProbeResult | null>(null);
  const [probing, setProbing] = useState(false);

  // Fullscreen + collapsible mini toolbar + In-stream AI Computer Assistant
  const [fullscreenActive, setFullscreenActive] = useState(false);
  const [fsToolbarCollapsed, setFsToolbarCollapsed] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);

  const [stickyMods, setStickyMods] = useState<{ ctrl: boolean; alt: boolean; shift: boolean }>({
    ctrl: false,
    alt: false,
    shift: false,
  });

  const [zoomPan, setZoomPan] = useState({ zoom: 1, panX: 0, panY: 0 });
  const [cursorDot, setCursorDot] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  });

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const hiddenInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const autoStartedRef = useRef(false);
  const monitorsInitRef = useRef(false);
  const wasActiveBeforeHideRef = useRef<string | null>(null);
  const [autoReconnectOnWake, setAutoReconnectOnWake] = useState<boolean>(() => {
    try {
      return localStorage.getItem('jisr_auto_reconnect_wake') !== '0';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    return rtcSessionManager.subscribe(() => {
      setSnap(rtcSessionManager.getSnapshot());
    });
  }, []);

  // Initialize or reconcile monitors dynamically (including unplug/replug during active session)
  useEffect(() => {
    if (monitors.length === 0) {
      monitorsInitRef.current = false;
      return;
    }
    const sorted = [...monitors].sort((a, b) => a.left - b.left);

    if (!monitorsInitRef.current) {
      monitorsInitRef.current = true;
      const reqMon = requestedMonitorNum
        ? sorted.find((m) => String(m.windowsNumber) === requestedMonitorNum)
        : undefined;
      if (reqMon) {
        setViewMode('single');
        setSelectedMonitorId(reqMon.id);
        setFocusMonitorId(null);
      } else {
        const firstMon = sorted.find((m) => m.isPrimary) ?? sorted[0];
        if (firstMon) setSelectedMonitorId(firstMon.id);
        setViewMode(sorted.length >= 2 ? 'dual' : 'single');
        setFocusMonitorId(null);
      }
      return;
    }

    // Reconcile if a monitor was unplugged during an active session
    if (monitors.length === 1) {
      setViewMode('single');
      setSelectedMonitorId(monitors[0].id);
      setFocusMonitorId(null);
    } else {
      if (selectedMonitorId && !monitors.some((m) => m.id === selectedMonitorId)) {
        setSelectedMonitorId(sorted[0].id);
      }
      if (focusMonitorId && !monitors.some((m) => m.id === focusMonitorId)) {
        setFocusMonitorId(null);
      }
    }
  }, [monitors, requestedMonitorNum, selectedMonitorId, focusMonitorId]);

  useEffect(() => {
    if (snap.controlDenied) setViewOnly(true);
  }, [snap.controlDenied]);

  const zoomPanRef = useRef(zoomPan);
  zoomPanRef.current = zoomPan;
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const panModeRef = useRef(panMode);
  panModeRef.current = panMode;
  const nextRightRef = useRef(nextRightClick);
  nextRightRef.current = nextRightClick;

  useEffect(() => {
    const load = async () => {
      setLoadingDevices(true);
      try {
        const list = await fetchDevices();
        setDesktops(list);
        const pick =
          list.find((d) => d.deviceId === requestedDesktopId) ??
          list.find((d) => d.online) ??
          list[0];
        if (pick) setSelectedDesktopId(pick.deviceId);
      } catch {
        const cached = await mobileDb.pairedDesktops.toArray();
        setDesktops(cached);
        if (cached[0]) setSelectedDesktopId(cached[0].deviceId);
      } finally {
        setLoadingDevices(false);
      }
    };
    void load();
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'presence') {
        setDesktops((prev) =>
          prev.map((d) =>
            d.deviceId === msg.desktopId ? { ...d, online: msg.online, lastSeenAt: msg.lastSeenAt } : d
          )
        );
      }
    });
  }, [requestedDesktopId]);

  const currentDesktop = useMemo(
    () => desktops.find((d) => d.deviceId === selectedDesktopId) ?? desktops[0],
    [desktops, selectedDesktopId]
  );

  const startSession = useCallback(async (desktop: PairedDeviceDto) => {
    if (!desktop.permissions.view) {
      return;
    }
    setViewOnly(!desktop.permissions.control);
    await rtcSessionManager.start(desktop, 'desktop');
  }, []);

  useEffect(() => {
    if (
      autoStart &&
      !autoStartedRef.current &&
      currentDesktop &&
      currentDesktop.online &&
      phase === 'idle'
    ) {
      autoStartedRef.current = true;
      void startSession(currentDesktop);
    }
  }, [autoStart, currentDesktop, phase, startSession]);

  // Remember active session when phone locks / backgrounds, and auto-resume upon unlock
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        const cur = rtcSessionManager.getSnapshot();
        if (cur.purpose === 'desktop' && (cur.phase === 'connected' || cur.phase === 'connecting') && cur.desktopId) {
          wasActiveBeforeHideRef.current = cur.desktopId;
        }
      }
    };
    document.addEventListener('visibilitychange', onVis);

    const unsubWake = phoneWs.onWake(() => {
      if (!autoReconnectOnWake) return;
      const wantedId = wasActiveBeforeHideRef.current;
      if (!wantedId) return;
      const cur = rtcSessionManager.getSnapshot();
      if (cur.phase === 'connected' || cur.phase === 'connecting' || cur.phase === 'requesting') {
        return;
      }
      wasActiveBeforeHideRef.current = null;
      // Wait briefly for WS reconnect + presence refresh, then seamlessly restore the live desktop stream
      void (async () => {
        for (let i = 0; i < 20 && !phoneWs.isConnected(); i++) {
          await new Promise((r) => setTimeout(r, 150));
        }
        try {
          const freshList = await fetchDevices();
          setDesktops(freshList);
          const target = freshList.find((d) => d.deviceId === wantedId && d.online);
          if (target) {
            await startSession(target);
          }
        } catch {
          // ignore transient offline state
        }
      })();
    });

    return () => {
      document.removeEventListener('visibilitychange', onVis);
      unsubWake();
    };
  }, [autoReconnectOnWake, startSession]);

  useEffect(() => {
    const sess = rtcSessionManager.getSession();
    if (!sess || phase !== 'connected') return;
    const targetMon = focusMonitorId || selectedMonitorId || monitors[0]?.id || '';
    sess.setViewMode(viewMode, targetMon, focusMonitorId, quality);
    void apiFetch('/api/accounts/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        settings: { lastViewMode: viewMode, lastMonitorId: targetMon },
      }),
    }).catch(() => {});
  }, [viewMode, selectedMonitorId, focusMonitorId, quality, phase, monitors]);

  useEffect(() => {
    for (const [monId, stream] of streams.entries()) {
      const el = videoRefs.current.get(monId);
      if (el && el.srcObject !== stream) {
        el.srcObject = stream;
        void el.play().catch(() => {});
      }
    }
  }, [streams, viewMode, focusMonitorId, selectedMonitorId, loadingDevices, phase]);

  const activeInteractiveMonitorId = useMemo(() => {
    if (viewMode === 'single') return selectedMonitorId || monitors[0]?.id || '';
    if (focusMonitorId) return focusMonitorId;
    return '';
  }, [viewMode, selectedMonitorId, focusMonitorId, monitors]);

  useEffect(() => {
    const sess = rtcSessionManager.getSession();
    if (!activeInteractiveMonitorId || !sess || phase !== 'connected') return;
    const videoEl = videoRefs.current.get(activeInteractiveMonitorId);
    if (!videoEl) return;

    return attachGestureSurface(videoEl, sess, {
      monitorId: activeInteractiveMonitorId,
      getZoomPan: () => zoomPanRef.current,
      setZoomPan: (next) => setZoomPan(next),
      isViewOnly: () => viewOnlyRef.current,
      isPanMode: () => panModeRef.current,
      consumeNextRightClick: () => {
        if (nextRightRef.current) {
          setNextRightClick(false);
          return true;
        }
        return false;
      },
      onLocalCursor: (pos) => setCursorDot(pos),
      onUserInput: () => fileTransferEngine.noteInputActivity(),
    });
  }, [activeInteractiveMonitorId, phase, streams]);

  // Sync fullscreen class on <html> so app header & bottom tab bar completely hide in fullscreen
  useEffect(() => {
    document.documentElement.classList.toggle('jisr-fullscreen', fullscreenActive);
    return () => {
      document.documentElement.classList.remove('jisr-fullscreen');
    };
  }, [fullscreenActive]);

  const toggleFullscreen = async () => {
    const next = !fullscreenActive;
    setFullscreenActive(next);
    setFsToolbarCollapsed(false);
    try {
      if (next && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      } else if (!next && document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // CSS fullscreen overlay remains active on iOS Safari / restricted webviews
    }
  };

  const sendVkTap = (vk: number) => {
    const sess = rtcSessionManager.getSession();
    if (!sess || viewOnly) return;
    const activeMods = (Object.keys(stickyMods) as Array<'ctrl' | 'alt' | 'shift'>).filter(
      (k) => stickyMods[k]
    );
    for (const m of activeMods) {
      sess.sendControl({ t: 'key', vk: MODIFIER_VKS[m], action: 'down' });
    }
    sess.sendControl({ t: 'key', vk, action: 'down' });
    sess.sendControl({ t: 'key', vk, action: 'up' });
    for (const m of activeMods) {
      sess.sendControl({ t: 'key', vk: MODIFIER_VKS[m], action: 'up' });
    }
    if (activeMods.length > 0) {
      setStickyMods({ ctrl: false, alt: false, shift: false });
    }
  };

  const handleHiddenInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (composingRef.current) return;
    const val = e.target.value;
    const sess = rtcSessionManager.getSession();
    if (val && sess && !viewOnly) {
      sess.sendControl({ t: 'text', s: val });
    }
    e.target.value = '';
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    const val = e.currentTarget.value;
    const sess = rtcSessionManager.getSession();
    if (val && sess && !viewOnly) {
      sess.sendControl({ t: 'text', s: val });
    }
    e.currentTarget.value = '';
  };

  const handleHiddenKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      sendVkTap(0x08);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      sendVkTap(0x0d);
    }
  };

  const handleRunProbe = async () => {
    const monId = activeInteractiveMonitorId || monitors[0]?.id;
    const videoEl = monId ? videoRefs.current.get(monId) : undefined;
    const sess = rtcSessionManager.getSession();
    if (!videoEl || !sess || probing) return;
    setProbing(true);
    try {
      const res = await runLatencyProbe(videoEl, sess, monId, 30);
      setProbeResult(res);
    } finally {
      setProbing(false);
    }
  };

  const sortedMonitorsLeftToRight = useMemo(
    () => [...monitors].sort((a, b) => a.left - b.left),
    [monitors]
  );

  if (loadingDevices) {
    return <StateBox kind="loading" title="جارٍ التحقق من الكمبيوتر المقترن..." />;
  }

  if (desktops.length === 0) {
    return (
      <StateBox
        kind="permission"
        title="لم يتم إقران كمبيوتر بعد"
        reason="امسح رمز QR من تطبيق جسر على الكمبيوتر للتحكم بشاشتيه."
        actionLabel="ربط الكمبيوتر"
        onAction={() => navigate('/pair')}
      />
    );
  }

  if (phase === 'idle' || phase === 'ended' || phase === 'failed') {
    return (
      <div className="col">
        <div className="card col">
          <div className="row-between">
            <h2 className="card-title" style={{ margin: 0 }}>الاتصال بالكمبيوتر</h2>
            {currentDesktop && (
              <span className={`badge ${currentDesktop.online ? 'badge-success' : 'badge-muted'}`}>
                {currentDesktop.online ? 'متاح للاتصال' : 'غير متصل'}
              </span>
            )}
          </div>

          {desktops.length > 1 && (
            <div className="field">
              <label htmlFor="desktop-select">اختر الكمبيوتر</label>
              <select
                id="desktop-select"
                className="select"
                value={selectedDesktopId}
                onChange={(e) => setSelectedDesktopId(e.target.value)}
              >
                {desktops.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.name} ({d.online ? 'متاح للاتصال' : 'غير متصل'})
                  </option>
                ))}
              </select>
            </div>
          )}

          {phase === 'failed' && (
            <StateBox
              kind="error"
              title="تعذّر بدء الجلسة"
              reason={phaseReason}
              actionLabel="إعادة المحاولة"
              onAction={() => currentDesktop && void startSession(currentDesktop)}
            />
          )}

          {phase === 'ended' && phaseReason && (
            <StateBox
              kind="offline"
              title="انتهت الجلسة"
              reason={phaseReason}
              actionLabel="إعادة الاتصال"
              onAction={() => currentDesktop && void startSession(currentDesktop)}
            />
          )}

          {currentDesktop && !currentDesktop.online && (
            <StateBox
              kind="offline"
              title="الكمبيوتر غير متصل حاليًا"
              reason="تأكد من تشغيل برنامج جسر على Windows واتصاله بالإنترنت."
            />
          )}

          {currentDesktop && (
            <button
              type="button"
              className="btn btn-primary btn-block"
              disabled={!currentDesktop.online}
              onClick={() => void startSession(currentDesktop)}
            >
              <Monitor size={20} />
              <span>بدء مشاهدة سطح المكتب</span>
            </button>
          )}

          <label className="row" style={{ gap: 8, cursor: 'pointer', fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={autoReconnectOnWake}
              onChange={(e) => {
                const next = e.target.checked;
                setAutoReconnectOnWake(next);
                try {
                  localStorage.setItem('jisr_auto_reconnect_wake', next ? '1' : '0');
                } catch {
                  // ignore
                }
              }}
            />
            <span>إعادة الاتصال التلقائي فورًا عند فتح الجوال أو العودة للتطبيق</span>
          </label>
        </div>

        {currentDesktop && (
          <QuickRemotePanel desktopId={currentDesktop.deviceId} online={currentDesktop.online} />
        )}
      </div>
    );
  }

  if (phase === 'requesting' || phase === 'waiting_approval' || phase === 'connecting') {
    return (
      <div className="col">
        <StateBox
          kind="loading"
          title={
            phase === 'waiting_approval'
              ? 'بانتظار الموافقة على الكمبيوتر...'
              : phase === 'connecting'
                ? 'جارٍ إنشاء البث المباشر المشفر...'
                : 'جارٍ إرسال طلب الجلسة...'
          }
          reason={
            phase === 'waiting_approval'
              ? 'وافق على الإشعار الظاهر على شاشة الكمبيوتر. يمكنك تفعيل «السماح بالدخول أثناء غيابي» من إعدادات الكمبيوتر لتخطي هذه الخطوة.'
              : undefined
          }
          actionLabel="إلغاء"
          onAction={() => rtcSessionManager.stopByUser()}
        />
      </div>
    );
  }

  const displayedMonitors =
    viewMode === 'single'
      ? sortedMonitorsLeftToRight.filter((m) => m.id === (selectedMonitorId || monitors[0]?.id))
      : focusMonitorId
        ? sortedMonitorsLeftToRight.filter((m) => m.id === focusMonitorId)
        : sortedMonitorsLeftToRight;

  return (
    <div className={`desktop-workspace ${fullscreenActive ? 'fullscreen-active' : ''}`}>
      {/* Fullscreen Collapsible Floating Mini-Toolbar (sleek single-row pill pinned at top edge) */}
      {fullscreenActive && (
        <div
          className={`fs-floating-toolbar ${fsToolbarCollapsed ? 'is-collapsed' : ''}`}
          data-testid="fs-floating-toolbar"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="fs-pill-btn"
            data-testid="fs-collapse-toggle"
            onClick={() => setFsToolbarCollapsed((c) => !c)}
          >
            {fsToolbarCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            <span>{fsToolbarCollapsed ? 'أدوات البث' : 'طي'}</span>
          </button>

          {!fsToolbarCollapsed && (
            <>
              {monitors.length >= 2 &&
                sortedMonitorsLeftToRight.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`fs-pill-btn ${
                      (viewMode === 'single' && selectedMonitorId === m.id) || focusMonitorId === m.id
                        ? 'is-primary'
                        : ''
                    }`}
                    onClick={() => {
                      setViewMode('single');
                      setSelectedMonitorId(m.id);
                      setFocusMonitorId(null);
                      setZoomPan({ zoom: 1, panX: 0, panY: 0 });
                    }}
                  >
                    ش{m.windowsNumber}
                  </button>
                ))}

              <button
                type="button"
                className={`fs-pill-btn ${viewOnly ? 'is-primary' : ''}`}
                disabled={controlDenied}
                onClick={() => !controlDenied && setViewOnly((v) => !v)}
              >
                <Eye size={13} />
                <span>{viewOnly ? 'مشاهدة' : 'تحكم'}</span>
              </button>

              <button
                type="button"
                className="fs-pill-btn"
                disabled={viewOnly}
                aria-label="لوحة المفاتيح"
                onClick={() => {
                  setShowKeyBar((v) => !v);
                  hiddenInputRef.current?.focus();
                }}
              >
                <Keyboard size={14} />
              </button>

              {snap.hasPcAudio && (
                <button
                  type="button"
                  className={`fs-pill-btn ${snap.pcAudioMuted ? '' : 'is-primary'}`}
                  aria-pressed={!snap.pcAudioMuted}
                  aria-label={snap.pcAudioMuted ? 'تشغيل صوت الكمبيوتر' : 'كتم صوت الكمبيوتر'}
                  data-testid="fs-pc-audio-btn"
                  onClick={() => rtcSessionManager.setPcAudioMuted(!snap.pcAudioMuted)}
                >
                  {snap.pcAudioMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                </button>
              )}

              <button
                type="button"
                className={`fs-pill-btn ${assistantOpen ? 'is-primary' : ''}`}
                onClick={() => setAssistantOpen((o) => !o)}
              >
                <Sparkles size={13} />
                <span>المساعد</span>
              </button>

              <button
                type="button"
                className="fs-pill-btn is-danger"
                data-testid="fs-exit-btn"
                onClick={() => void toggleFullscreen()}
              >
                <Minimize2 size={13} />
                <span>خروج</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Protected desktop / elevated window warnings */}
      {!fullscreenActive && protectedState?.secureDesktop && (
        <div className="state-box permission">
          <div className="row">
            <ShieldAlert size={20} />
            <strong>شاشة محمية من Windows (موافقة UAC أو شاشة القفل) — يلزم إجراء على الكمبيوتر نفسه</strong>
          </div>
        </div>
      )}
      {!fullscreenActive && !protectedState?.secureDesktop && protectedState?.foregroundElevated && !protectedState?.selfElevated && (
        <div className="state-box offline">
          <div className="row">
            <ShieldAlert size={20} />
            <span>نافذة بصلاحيات المسؤول — شغّل العميل كمسؤول للتحكم بها</span>
          </div>
        </div>
      )}
      {!fullscreenActive && controlDenied && (
        <div className="badge badge-warning">وضع المشاهدة فقط (صلاحية التحكم غير مفعلة لهذا الجوال)</div>
      )}

      {/* Top session & monitor bar */}
      {!fullscreenActive && (
        <div className="card" style={{ padding: 10 }}>
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div className="row" dir="ltr" style={{ gap: 4 }} aria-label="تخطيط الشاشات">
              {sortedMonitorsLeftToRight.map((m) => {
                const isSelected =
                  (viewMode === 'single' && m.id === selectedMonitorId) ||
                  (viewMode === 'dual' && (!focusMonitorId || focusMonitorId === m.id));
                return (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`mini-mon-${m.windowsNumber}`}
                    className={`mini-mon ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      if (viewMode === 'dual') {
                        setFocusMonitorId(m.id);
                      } else {
                        setSelectedMonitorId(m.id);
                      }
                    }}
                  >
                    <span>{m.windowsNumber}</span>
                    <small>{m.friendlyName}</small>
                  </button>
                );
              })}
            </div>

            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {monitors.length >= 2 && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm ${viewMode === 'dual' && !focusMonitorId ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => {
                      setViewMode('dual');
                      setFocusMonitorId(null);
                      setZoomPan({ zoom: 1, panX: 0, panY: 0 });
                    }}
                  >
                    <Minimize2 size={14} />
                    <span>{focusMonitorId ? 'العودة للشاشات المشتركة' : 'الشاشتان معًا'}</span>
                  </button>
                  {sortedMonitorsLeftToRight.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`btn btn-sm ${viewMode === 'single' && selectedMonitorId === m.id ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => {
                        setViewMode('single');
                        setSelectedMonitorId(m.id);
                        setFocusMonitorId(null);
                        setZoomPan({ zoom: 1, panX: 0, panY: 0 });
                      }}
                    >
                      شاشة {m.windowsNumber}
                    </button>
                  ))}
                </>
              )}

              {/* Separate "العودة للتطبيق" (keeps session alive!) vs "إنهاء" (stops session) */}
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                data-testid="return-to-app-btn"
                onClick={() => navigate('/')}
              >
                <Home size={14} />
                <span>العودة للتطبيق</span>
              </button>

              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => rtcSessionManager.stopByUser()}
              >
                <Power size={14} />
                <span>إنهاء</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Split Area: Live Stream Stage + Optional Side/Bottom Computer Assistant */}
      <div className={`desktop-main-split ${assistantOpen ? 'with-assistant' : ''}`}>
        <div className="col" style={{ gap: 10, minInlineSize: 0 }}>
          <div className={`desktop-stage ${viewMode === 'dual' && !focusMonitorId ? 'dual-grid' : ''}`} dir="ltr">
            {displayedMonitors.map((mon) => {
              const isInteractive = Boolean(activeInteractiveMonitorId === mon.id);
              return (
                <div
                  key={mon.id}
                  className={`video-wrap ${isInteractive ? 'interactive' : 'overview'}`}
                  data-testid={`monitor-stage-${mon.windowsNumber}`}
                  onClick={() => {
                    if (viewMode === 'dual' && !focusMonitorId) {
                      setFocusMonitorId(mon.id);
                    }
                  }}
                >
                  <div className="video-label" dir="rtl">
                    شاشة {mon.windowsNumber} · <bdi>{mon.friendlyName}</bdi>
                    {viewMode === 'dual' && !focusMonitorId && (
                      <span className="tap-hint">
                        <Maximize2 size={12} /> المس للتكبير والتحكم
                      </span>
                    )}
                  </div>

                  <video
                    ref={(el) => {
                      if (el) {
                        videoRefs.current.set(mon.id, el);
                        const st = streams.get(mon.id);
                        if (st && el.srcObject !== st) {
                          el.srcObject = st;
                          void el.play().catch(() => {});
                        }
                      } else {
                        videoRefs.current.delete(mon.id);
                      }
                    }}
                    autoPlay
                    playsInline
                    muted
                    onLoadedMetadata={(e) => void e.currentTarget.play().catch(() => {})}
                    data-testid={`video-mon-${mon.windowsNumber}`}
                    className="desktop-video"
                    style={
                      isInteractive
                        ? {
                            transform: `translate(${zoomPan.panX}px, ${zoomPan.panY}px) scale(${zoomPan.zoom})`,
                            transformOrigin: 'center center',
                          }
                        : undefined
                    }
                  />

                  {isInteractive && cursorDot.visible && (
                    <div
                      className="local-cursor-dot"
                      style={{ left: cursorDot.x, top: cursorDot.y }}
                    />
                  )}
                </div>
              );
            })}

            {phase === 'reconnecting' && (
              <div className="reconnect-overlay" dir="rtl">
                <RefreshCw size={22} />
                <strong>انقطع الاتصال — جارٍ إعادة المحاولة...</strong>
              </div>
            )}
          </div>

          {/* Control toolbar */}
          {!fullscreenActive && (
            <div className="card" style={{ padding: 10 }}>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <button
                  type="button"
                  aria-pressed={viewOnly}
                  className={`btn btn-sm ${viewOnly ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => !controlDenied && setViewOnly((v) => !v)}
                  disabled={controlDenied}
                >
                  <Eye size={15} />
                  <span>مشاهدة فقط</span>
                </button>

                {snap.hasPcAudio && (
                  <button
                    type="button"
                    aria-pressed={!snap.pcAudioMuted}
                    className={`btn btn-sm ${snap.pcAudioMuted ? 'btn-secondary' : 'btn-primary'}`}
                    data-testid="pc-audio-btn"
                    onClick={() => rtcSessionManager.setPcAudioMuted(!snap.pcAudioMuted)}
                  >
                    {snap.pcAudioMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
                    <span>{snap.pcAudioMuted ? 'الصوت مكتوم' : 'صوت الكمبيوتر'}</span>
                  </button>
                )}

                <button
                  type="button"
                  className={`btn btn-sm ${assistantOpen ? 'btn-primary' : 'btn-secondary'}`}
                  data-testid="computer-assistant-toggle"
                  onClick={() => setAssistantOpen((o) => !o)}
                >
                  <Sparkles size={15} />
                  <span>مساعد الكمبيوتر</span>
                </button>

                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="fullscreen-toggle-btn"
                  onClick={() => void toggleFullscreen()}
                >
                  <Maximize2 size={15} />
                  <span>ملء الشاشة</span>
                </button>

                <button
                  type="button"
                  className={`btn btn-sm ${quality === 'clarity' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setQuality((q) => (q === 'responsive' ? 'clarity' : 'responsive'))}
                >
                  <span>{quality === 'clarity' ? 'القراءة الواضحة' : 'استجابة سريعة'}</span>
                </button>

                <button
                  type="button"
                  className={`btn btn-sm ${nextRightClick ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={viewOnly}
                  onClick={() => setNextRightClick((v) => !v)}
                >
                  <MousePointerClick size={15} />
                  <span>نقرة يمين</span>
                </button>

                <button
                  type="button"
                  className={`btn btn-sm ${panMode ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setPanMode((v) => !v)}
                >
                  <Hand size={15} />
                  <span>تحريك العرض</span>
                </button>

                {zoomPan.zoom > 1.05 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => setZoomPan({ zoom: 1, panX: 0, panY: 0 })}
                  >
                    <ZoomOut size={15} />
                    <span>إعادة التكبير</span>
                  </button>
                )}

                <button
                  type="button"
                  className={`btn btn-sm ${showKeyBar ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={viewOnly}
                  onClick={() => {
                    setShowKeyBar((v) => !v);
                    hiddenInputRef.current?.focus();
                  }}
                >
                  <Keyboard size={15} />
                  <span>لوحة المفاتيح</span>
                </button>

                <button
                  type="button"
                  className={`btn btn-sm ${showStats ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setShowStats((v) => !v)}
                >
                  <Activity size={15} />
                  <span>الإحصاءات</span>
                </button>
              </div>

              {showKeyBar && !viewOnly && (
                <div className="keybar" dir="ltr">
                  {(['ctrl', 'alt', 'shift'] as const).map((mod) => (
                    <button
                      key={mod}
                      type="button"
                      className={`btn btn-sm ${stickyMods[mod] ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setStickyMods((s) => ({ ...s, [mod]: !s[mod] }))}
                    >
                      {mod.toUpperCase()}
                    </button>
                  ))}
                  {SPECIAL_KEYS.map((k) => (
                    <button
                      key={k.label}
                      type="button"
                      className="btn btn-sm btn-secondary"
                      onClick={() => sendVkTap(k.vk)}
                    >
                      {k.label}
                    </button>
                  ))}
                  <button type="button" className="btn btn-sm btn-secondary" aria-label="Left" onClick={() => sendVkTap(0x25)}>
                    <ArrowLeft size={14} />
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" aria-label="Up" onClick={() => sendVkTap(0x26)}>
                    <ArrowUp size={14} />
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" aria-label="Down" onClick={() => sendVkTap(0x28)}>
                    <ArrowDown size={14} />
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" aria-label="Right" onClick={() => sendVkTap(0x27)}>
                    <ArrowRight size={14} />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* In-Stream Computer AI Assistant (Side panel on >= 900px, Collapsible Drawer on mobile) */}
        {assistantOpen && (
          <aside
            className="computer-assistant-drawer"
            data-testid="computer-assistant-drawer"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <div className="row-between">
              <div className="row" style={{ gap: 6 }}>
                <Sparkles size={17} color="var(--primary)" />
                <strong>مساعد الكمبيوتر المباشر</strong>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="collapse-computer-assistant"
                onClick={() => setAssistantOpen(false)}
              >
                طي المساعد
              </button>
            </div>

            <AssistantChatPanel
              inDesktopStream
              desktopId={currentDesktop?.deviceId}
              desktopName={currentDesktop?.name}
              viewOnly={viewOnly}
              onEnableControlMode={() => {
                if (!controlDenied) setViewOnly(false);
              }}
            />
          </aside>
        )}
      </div>

      {/* Hidden input for mobile virtual keyboard / IME / Arabic text (placed outside assistant drawer) */}
      <input
        ref={hiddenInputRef}
        type="text"
        data-testid="remote-keyboard-input"
        aria-label="إدخال النص للكمبيوتر"
        className="sr-keyboard-input"
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={handleCompositionEnd}
        onChange={handleHiddenInput}
        onKeyDown={handleHiddenKeyDown}
      />

      {/* Optional stats panel + latency probe */}
      {!fullscreenActive && showStats && (
        <div className="card col" style={{ gap: 8 }} data-testid="stats-panel">
          <div className="row-between">
            <strong>إحصاءات البث والاتصال</strong>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={probing}
              onClick={() => void handleRunProbe()}
            >
              {probing ? 'جارٍ القياس (30 عينة)...' : 'قياس زمن الاستجابة الفعلي'}
            </button>
          </div>
          {stats && (
            <div className="col" style={{ gap: 6, fontSize: '0.86rem' }}>
              <div>نوع المسار: <strong>{stats.connectionLabel}</strong></div>
              <div className="ltr-inline">
                WebRTC RTT: {stats.rttMs ?? '—'} ms · DataChannel Ping: {stats.dcPingMs ?? '—'} ms · Loss: {stats.packetLossPct}%
              </div>
              {stats.streams.map((s) => (
                <div
                  key={s.monitorId}
                  className="col"
                  style={{ gap: 2, padding: '6px 8px', background: 'var(--surface-alt)', borderRadius: 8 }}
                  data-testid={`stat-stream-${s.monitorId}`}
                  data-frames-decoded={s.framesDecoded}
                  data-fps={s.fps}
                >
                  <div className="ltr-inline">
                    {s.monitorId}: {s.width}×{s.height} @ {s.fps} fps (frames={s.framesDecoded}) · {s.bitrateKbps} kbps · {s.codec} ({s.encoderImplementation}
                    {s.powerEfficientEncoder ? ' · HW' : ''})
                  </div>
                  <div className="muted" style={{ fontSize: '0.8rem' }}>
                    تقدير زمن المسار (مبني على المكونات المقاسة): ≈ <bdi dir="ltr">{s.estimatedLatencyMs} ms</bdi>
                    {' '}(<bdi dir="ltr">encode {s.encodeMs} ms · jitter {s.jitterBufferMs} ms · decode {s.decodeMs} ms{s.processingMs !== null ? ` · proc ${s.processingMs} ms` : ''}</bdi>)
                  </div>
                </div>
              ))}
            </div>
          )}
          {probeResult && probeResult.ok && (
            <div className="badge badge-success" dir="ltr" data-testid="probe-result">
              Latency Probe (n={probeResult.samplesMs.length}): median {probeResult.medianMs} ms · p95 {probeResult.p95Ms} ms (min {probeResult.minMs}, max {probeResult.maxMs})
            </div>
          )}
          {probeResult && !probeResult.ok && (
            <div className="state-box offline" data-testid="probe-result">
              <span>{probeResult.reason}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
