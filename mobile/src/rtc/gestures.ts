import { touchToNormalized } from '@jisr/shared';
import type { PhoneRtcSession } from './session';

export interface GestureOptions {
  monitorId: string;
  getZoomPan: () => { zoom: number; panX: number; panY: number };
  setZoomPan: (next: { zoom: number; panX: number; panY: number }) => void;
  isViewOnly: () => boolean;
  isPanMode: () => boolean;
  consumeNextRightClick: () => boolean;
  onLocalCursor: (pos: { x: number; y: number; visible: boolean }) => void;
  onUserInput?: () => void;
}

export function attachGestureSurface(
  videoEl: HTMLVideoElement,
  session: PhoneRtcSession,
  opts: GestureOptions
): () => void {
  const activePointers = new Map<number, { x: number; y: number }>();
  let primaryId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startU = 0;
  let startV = 0;
  let movedFar = false;
  let draggingRemote = false;
  let rightClickedByHold = false;
  let dragHoldTimer: number | null = null;
  let rightHoldTimer: number | null = null;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let prevTwoMidY = 0;
  let prevTwoMidX = 0;
  let prevPanX = 0;
  let prevPanY = 0;

  const clearHoldTimers = () => {
    if (dragHoldTimer !== null) {
      clearTimeout(dragHoldTimer);
      dragHoldTimer = null;
    }
    if (rightHoldTimer !== null) {
      clearTimeout(rightHoldTimer);
      rightHoldTimer = null;
    }
  };

  const mapPoint = (clientX: number, clientY: number) => {
    const rect = videoEl.getBoundingClientRect();
    const { zoom, panX, panY } = opts.getZoomPan();
    const vw = videoEl.videoWidth || 1920;
    const vh = videoEl.videoHeight || 1080;
    return touchToNormalized(clientX, clientY, rect, vw, vh, zoom, panX, panY);
  };

  const onPointerDown = (e: PointerEvent) => {
    e.preventDefault();
    try {
      videoEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore on synthetic pointer events
    }
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 2) {
      clearHoldTimers();
      if (draggingRemote && !opts.isViewOnly()) {
        session.sendControl({ t: 'button', monitorId: opts.monitorId, u: startU, v: startV, btn: 'left', action: 'up' });
        draggingRemote = false;
      }
      const pts = Array.from(activePointers.values());
      pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom = opts.getZoomPan().zoom;
      prevTwoMidX = (pts[0].x + pts[1].x) / 2;
      prevTwoMidY = (pts[0].y + pts[1].y) / 2;
      return;
    }

    if (activePointers.size > 2) return;

    primaryId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    prevPanX = e.clientX;
    prevPanY = e.clientY;
    movedFar = false;
    draggingRemote = false;
    rightClickedByHold = false;

    const norm = mapPoint(e.clientX, e.clientY);
    startU = norm.u;
    startV = norm.v;

    const rect = videoEl.getBoundingClientRect();
    opts.onLocalCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top, visible: true });

    if (opts.isViewOnly() || opts.isPanMode()) return;

    // Move remote cursor immediately on pointerdown (also works for mouse hover if mouse)
    session.sendInputMove({ t: 'move', monitorId: opts.monitorId, u: norm.u, v: norm.v });
    opts.onUserInput?.();

    // Touch-specific hold timers for drag-and-drop (350ms) & right-click (600ms)
    if (e.pointerType !== 'mouse') {
      dragHoldTimer = window.setTimeout(() => {
        if (!movedFar && activePointers.size === 1 && !opts.isViewOnly()) {
          draggingRemote = true;
          session.sendControl({
            t: 'button',
            monitorId: opts.monitorId,
            u: startU,
            v: startV,
            btn: 'left',
            action: 'down',
          });
        }
      }, 350);

      rightHoldTimer = window.setTimeout(() => {
        if (!movedFar && activePointers.size === 1 && !opts.isViewOnly()) {
          if (draggingRemote) {
            session.sendControl({
              t: 'button',
              monitorId: opts.monitorId,
              u: startU,
              v: startV,
              btn: 'left',
              action: 'up',
            });
            draggingRemote = false;
          }
          rightClickedByHold = true;
          session.sendControl({
            t: 'button',
            monitorId: opts.monitorId,
            u: startU,
            v: startV,
            btn: 'right',
            action: 'down',
          });
          session.sendControl({
            t: 'button',
            monitorId: opts.monitorId,
            u: startU,
            v: startV,
            btn: 'right',
            action: 'up',
          });
        }
      }, 600);
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const cur = opts.getZoomPan();

      if (pinchStartDist > 20 && Math.abs(dist - pinchStartDist) > 12) {
        const nextZoom = Math.max(1, Math.min(4, pinchStartZoom * (dist / pinchStartDist)));
        opts.setZoomPan({ ...cur, zoom: nextZoom });
      } else if (!opts.isViewOnly()) {
        // Two-finger scroll
        const dy = (midY - prevTwoMidY) / 35;
        const dx = (midX - prevTwoMidX) / 35;
        if (Math.abs(dy) > 0.05 || Math.abs(dx) > 0.05) {
          const norm = mapPoint(midX, midY);
          session.sendControl({ t: 'wheel', monitorId: opts.monitorId, u: norm.u, v: norm.v, dx, dy });
          opts.onUserInput?.();
        }
      }
      prevTwoMidX = midX;
      prevTwoMidY = midY;
      return;
    }

    const rect = videoEl.getBoundingClientRect();
    opts.onLocalCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top, visible: true });

    if (opts.isPanMode() && activePointers.size === 1 && e.pointerId === primaryId) {
      const cur = opts.getZoomPan();
      opts.setZoomPan({
        ...cur,
        panX: cur.panX + (e.clientX - prevPanX),
        panY: cur.panY + (e.clientY - prevPanY),
      });
      prevPanX = e.clientX;
      prevPanY = e.clientY;
      return;
    }

    if (opts.isViewOnly()) return;

    if (e.pointerId === primaryId && Math.hypot(e.clientX - startX, e.clientY - startY) > 8) {
      movedFar = true;
      if (!draggingRemote && rightHoldTimer !== null) {
        clearTimeout(rightHoldTimer);
        rightHoldTimer = null;
      }
    }

    const norm = mapPoint(e.clientX, e.clientY);
    session.sendInputMove({ t: 'move', monitorId: opts.monitorId, u: norm.u, v: norm.v });
    opts.onUserInput?.();
  };

  const onPointerUp = (e: PointerEvent) => {
    clearHoldTimers();
    const wasPrimary = e.pointerId === primaryId;
    activePointers.delete(e.pointerId);

    if (!wasPrimary || opts.isViewOnly() || opts.isPanMode()) return;
    primaryId = null;

    const norm = mapPoint(e.clientX, e.clientY);

    if (draggingRemote) {
      session.sendControl({ t: 'button', monitorId: opts.monitorId, u: norm.u, v: norm.v, btn: 'left', action: 'up' });
      draggingRemote = false;
      return;
    }

    if (rightClickedByHold) {
      return;
    }

    if (!movedFar) {
      const btn: 'left' | 'right' =
        e.button === 2 || opts.consumeNextRightClick() ? 'right' : 'left';
      session.sendControl({ t: 'button', monitorId: opts.monitorId, u: norm.u, v: norm.v, btn, action: 'down' });
      session.sendControl({ t: 'button', monitorId: opts.monitorId, u: norm.u, v: norm.v, btn, action: 'up' });

      // Double-tap sends a second click
      const now = performance.now();
      if (btn === 'left' && now - lastTapTime < 280 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 24) {
        session.sendControl({ t: 'button', monitorId: opts.monitorId, u: norm.u, v: norm.v, btn: 'left', action: 'down' });
        session.sendControl({ t: 'button', monitorId: opts.monitorId, u: norm.u, v: norm.v, btn: 'left', action: 'up' });
        lastTapTime = 0;
      } else {
        lastTapTime = now;
        lastTapX = e.clientX;
        lastTapY = e.clientY;
      }
      opts.onUserInput?.();
    }
  };

  const onWheel = (e: WheelEvent) => {
    if (opts.isViewOnly()) return;
    e.preventDefault();
    const norm = mapPoint(e.clientX, e.clientY);
    const dy = e.deltaY > 0 ? -1 : 1;
    session.sendControl({ t: 'wheel', monitorId: opts.monitorId, u: norm.u, v: norm.v, dx: 0, dy });
    opts.onUserInput?.();
  };

  const onContextMenu = (e: MouseEvent) => e.preventDefault();

  videoEl.addEventListener('pointerdown', onPointerDown);
  videoEl.addEventListener('pointermove', onPointerMove);
  videoEl.addEventListener('pointerup', onPointerUp);
  videoEl.addEventListener('pointercancel', onPointerUp);
  videoEl.addEventListener('wheel', onWheel, { passive: false });
  videoEl.addEventListener('contextmenu', onContextMenu);

  return () => {
    clearHoldTimers();
    videoEl.removeEventListener('pointerdown', onPointerDown);
    videoEl.removeEventListener('pointermove', onPointerMove);
    videoEl.removeEventListener('pointerup', onPointerUp);
    videoEl.removeEventListener('pointercancel', onPointerUp);
    videoEl.removeEventListener('wheel', onWheel);
    videoEl.removeEventListener('contextmenu', onContextMenu);
  };
}
