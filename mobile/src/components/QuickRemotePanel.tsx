import React, { useEffect, useRef, useState } from 'react';
import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  Keyboard,
  MousePointerClick,
  Play,
  RefreshCw,
  Send,
  SkipBack,
  SkipForward,
  Sun,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { phoneWs } from '../lib/api';

interface OpenWindowItem {
  title: string;
  process: string;
  handle?: number;
}

export const QuickRemotePanel: React.FC<{ desktopId: string; online: boolean }> = ({ desktopId, online }) => {
  const [windows, setWindows] = useState<OpenWindowItem[]>([]);
  const [loadingWins, setLoadingWins] = useState(false);
  const [activeWinTitle, setActiveWinTitle] = useState<string>('');
  const [kbText, setKbText] = useState('');
  const [brightness, setBrightness] = useState(70);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  // Smooth touchpad pointer tracking
  const lastPosRef = useRef<{ x: number; y: number } | null>(null);
  const movedRef = useRef(false);
  const lastSendAtRef = useRef(0);
  const pendingDeltaRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const padRef = useRef<HTMLDivElement | null>(null);

  const flashNote = (msg: string) => {
    setStatusNote(msg);
    window.setTimeout(() => setStatusNote(null), 1800);
  };

  const refreshWindows = async () => {
    if (!online) return;
    setLoadingWins(true);
    try {
      const res = await phoneWs.sendPcCommand(desktopId, { kind: 'window_list' }, 6000);
      if (res.ok && res.data && Array.isArray(res.data.windows)) {
        const list = (res.data.windows as Array<{ title?: string; process?: string; handle?: number }>)
          .filter((w) => w.title && w.title.trim())
          .slice(0, 12)
          .map((w) => ({
            title: String(w.title || '').trim(),
            process: String(w.process || '').trim(),
            handle: w.handle,
          }));
        setWindows(list);
      }
    } finally {
      setLoadingWins(false);
    }
  };

  useEffect(() => {
    if (online) {
      void refreshWindows();
    }
  }, [desktopId, online]);

  const sendKeys = async (keys: string[]) => {
    if (!online) return;
    await phoneWs.sendPcCommand(desktopId, { kind: 'key_combo', keys });
  };

  const handleSendText = async (pressEnter: boolean) => {
    if (!online || !kbText.trim()) return;
    const text = kbText;
    setKbText('');
    const res = await phoneWs.sendPcCommand(desktopId, {
      kind: 'type_text',
      text,
      pressEnter,
      ...(activeWinTitle ? { targetWindow: activeWinTitle } : {}),
    });
    if (res.ok) flashNote('تم الإرسال للكمبيوتر ✓');
  };

  const handleFocusWindow = async (w: OpenWindowItem) => {
    if (!online) return;
    setActiveWinTitle(w.title);
    const res = await phoneWs.sendPcCommand(desktopId, {
      kind: 'window_focus',
      titleContains: w.title,
    });
    if (res.ok) flashNote(`تم التبديل إلى: ${w.title.slice(0, 28)}`);
  };

  const flushTouchpadDelta = () => {
    const { dx, dy } = pendingDeltaRef.current;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    pendingDeltaRef.current = { dx: 0, dy: 0 };
    const pad = padRef.current;
    const w = pad?.clientWidth || 300;
    const h = pad?.clientHeight || 160;
    // Normalized relative cursor nudge mapped smoothly to screen coordinates
    const nx = Math.max(0.02, Math.min(0.98, 0.5 + dx / (w * 0.9)));
    const ny = Math.max(0.02, Math.min(0.98, 0.5 + dy / (h * 0.9)));
    void phoneWs.sendPcCommand(
      desktopId,
      { kind: 'mouse_action', action: 'move', x: nx, y: ny, coordSpace: 'normalized' },
      2500
    );
  };

  const handlePadPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!online) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    lastPosRef.current = { x: e.clientX, y: e.clientY };
    movedRef.current = false;
  };

  const handlePadPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!online || !lastPosRef.current) return;
    const dx = e.clientX - lastPosRef.current.x;
    const dy = e.clientY - lastPosRef.current.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedRef.current = true;
    pendingDeltaRef.current.dx += dx;
    pendingDeltaRef.current.dy += dy;
    lastPosRef.current = { x: e.clientX, y: e.clientY };
    const now = Date.now();
    if (now - lastSendAtRef.current >= 90) {
      lastSendAtRef.current = now;
      const rect = e.currentTarget.getBoundingClientRect();
      const nx = Math.max(0.01, Math.min(0.99, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const ny = Math.max(0.01, Math.min(0.99, (e.clientY - rect.top) / Math.max(1, rect.height)));
      pendingDeltaRef.current = { dx: 0, dy: 0 };
      void phoneWs.sendPcCommand(
        desktopId,
        { kind: 'mouse_action', action: 'move', x: nx, y: ny, coordSpace: 'normalized' },
        2500
      );
    }
  };

  const handlePadPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!online) return;
    const wasTap = !movedRef.current;
    lastPosRef.current = null;
    if (wasTap) {
      const rect = e.currentTarget.getBoundingClientRect();
      const nx = Math.max(0.01, Math.min(0.99, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const ny = Math.max(0.01, Math.min(0.99, (e.clientY - rect.top) / Math.max(1, rect.height)));
      void phoneWs.sendPcCommand(desktopId, {
        kind: 'mouse_action',
        action: 'click',
        x: nx,
        y: ny,
        coordSpace: 'normalized',
      });
    } else {
      flushTouchpadDelta();
    }
  };

  return (
    <div className="card col" style={{ gap: 12 }}>
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          <MousePointerClick size={18} color="var(--primary)" />
          <h3 className="card-title" style={{ margin: 0 }}>
            وضع «الريموت السريع»
          </h3>
        </div>
        {statusNote && <span className="badge badge-success">{statusNote}</span>}
      </div>

      {/* 1. Smooth Touchpad */}
      <div className="col" style={{ gap: 6 }}>
        <div
          ref={padRef}
          onPointerDown={handlePadPointerDown}
          onPointerMove={handlePadPointerMove}
          onPointerUp={handlePadPointerUp}
          style={{
            height: 148,
            borderRadius: 16,
            background: 'linear-gradient(145deg, rgba(10,132,255,0.12), rgba(255,255,255,0.04))',
            border: '1px dashed var(--border)',
            touchAction: 'none',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            userSelect: 'none',
            opacity: online ? 1 : 0.5,
            cursor: online ? 'crosshair' : 'not-allowed',
          }}
        >
          <span style={{ fontWeight: 600, fontSize: '0.88rem' }}>تراك باد الماوس</span>
          <span className="muted" style={{ fontSize: '0.75rem' }}>
            اسحب لتحريك المؤشر · اضغط للنقر الفوري
          </span>
        </div>

        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ flex: 1 }}
            disabled={!online}
            onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'mouse_action', action: 'click' })}
          >
            نقر يسار
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ flex: 1 }}
            disabled={!online}
            onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'mouse_action', action: 'right_click' })}
          >
            نقر يمين
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!online}
            aria-label="تمرير لأعلى"
            onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'mouse_action', action: 'scroll', delta: 360 })}
          >
            <ChevronUp size={16} />
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!online}
            aria-label="تمرير لأسفل"
            onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'mouse_action', action: 'scroll', delta: -360 })}
          >
            <ChevronDown size={16} />
          </button>
        </div>
      </div>

      {/* 2. Live Keyboard Bar */}
      <div className="col" style={{ gap: 6 }}>
        <div className="row" style={{ gap: 6 }}>
          <Keyboard size={15} color="var(--muted)" />
          <input
            className="input"
            style={{ flex: 1 }}
            disabled={!online}
            placeholder="اكتب أي نص لإرساله مباشرة للكمبيوتر..."
            value={kbText}
            onChange={(e) => setKbText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSendText(true);
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!online || !kbText.trim()}
            onClick={() => void handleSendText(false)}
            aria-label="إرسال النص"
          >
            <Send size={14} />
          </button>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Enter'])}>
            Enter
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Backspace'])}>
            ⌫
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Escape'])}>
            Esc
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Control', 'c'])}>
            نسخ
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Control', 'v'])}>
            لصق
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void sendKeys(['Control', 'z'])}>
            تراجع
          </button>
        </div>
      </div>

      {/* 3. Volume, Media & Brightness */}
      <div className="col" style={{ gap: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
        <div className="row" style={{ gap: 6, justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: 4 }}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'prev' })}>
              <SkipBack size={14} />
            </button>
            <button type="button" className="btn btn-primary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'play_pause' })}>
              <Play size={14} />
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'next' })}>
              <SkipForward size={14} />
            </button>
          </div>
          <div className="row" style={{ gap: 4 }}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'vol_down' })}>
              <Volume1 size={15} />
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'vol_mute' })}>
              <VolumeX size={15} />
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!online} onClick={() => void phoneWs.sendPcCommand(desktopId, { kind: 'media', action: 'vol_up' })}>
              <Volume2 size={15} />
            </button>
          </div>
        </div>

        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <Sun size={16} color="var(--muted)" />
          <input
            type="range"
            min={10}
            max={100}
            step={5}
            disabled={!online}
            value={brightness}
            onChange={(e) => setBrightness(Number(e.target.value))}
            onMouseUp={() =>
              void phoneWs.sendPcCommand(desktopId, {
                kind: 'system_quick_toggle',
                action: 'set_brightness',
                value: brightness,
              })
            }
            onTouchEnd={() =>
              void phoneWs.sendPcCommand(desktopId, {
                kind: 'system_quick_toggle',
                action: 'set_brightness',
                value: brightness,
              })
            }
            style={{ flex: 1 }}
          />
          <span className="muted" style={{ fontSize: '0.78rem', minWidth: 34, textAlign: 'end' }}>
            {brightness}%
          </span>
        </div>
      </div>

      {/* 4. Open Windows Switcher */}
      <div className="col" style={{ gap: 6, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
        <div className="row-between">
          <div className="row" style={{ gap: 6 }}>
            <AppWindow size={15} color="var(--primary)" />
            <strong style={{ fontSize: '0.84rem' }}>النوافذ المفتوحة (اضغط للتحكم فورًا)</strong>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!online || loadingWins}
            onClick={() => void refreshWindows()}
          >
            <RefreshCw size={13} className={loadingWins ? 'spin' : ''} />
          </button>
        </div>

        {windows.length > 0 ? (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {windows.map((w, idx) => (
              <button
                key={`${w.handle ?? idx}-${w.title}`}
                type="button"
                className={`btn btn-sm ${activeWinTitle === w.title ? 'btn-primary' : 'btn-secondary'}`}
                style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                onClick={() => void handleFocusWindow(w)}
              >
                {w.title.slice(0, 32)}
              </button>
            ))}
          </div>
        ) : (
          <div className="muted" style={{ fontSize: '0.78rem' }}>
            {online ? 'اضغط تحديث لعرض النوافذ المفتوحة على الكمبيوتر.' : 'الكمبيوتر غير متصل حاليًا.'}
          </div>
        )}
      </div>
    </div>
  );
};
