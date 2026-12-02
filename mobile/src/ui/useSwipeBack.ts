import { useEffect, useRef, useState } from 'react';
import { hapticTap } from './routes';

export interface SwipeBackVisualState {
  active: boolean;
  offsetX: number; // negative px (sliding toward left edge in RTL)
  progress: number; // 0..1
  settling: 'none' | 'cancel' | 'complete';
}

const EDGE_THRESHOLD_PX = 38;
const LOCK_DX_PX = 10;
const TRIGGER_DISTANCE_PX = 88;
const TRIGGER_VELOCITY = 0.45; // px/ms

/**
 * Native-feeling interactive RTL edge swipe-back gesture for sub-pages.
 * In RTL Arabic iOS:
 * - Sub-pages push in from the left edge.
 * - Swiping from the right edge toward the left pulls the current sub-page off to the left
 *   with live finger tracking, then snaps back or pops via `onBack()`.
 */
export function useSwipeBack(enabled: boolean, onBack: () => void): SwipeBackVisualState {
  const [visual, setVisual] = useState<SwipeBackVisualState>({
    active: false,
    offsetX: 0,
    progress: 0,
    settling: 'none',
  });

  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  const gestureRef = useRef<{
    tracking: boolean;
    locked: boolean;
    startX: number;
    startY: number;
    startTime: number;
    lastX: number;
    lastTime: number;
    velocity: number;
  }>({
    tracking: false,
    locked: false,
    startX: 0,
    startY: 0,
    startTime: 0,
    lastX: 0,
    lastTime: 0,
    velocity: 0,
  });

  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) {
      setVisual({ active: false, offsetX: 0, progress: 0, settling: 'none' });
      return;
    }

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [data-no-swipe-back="true"]')) return;

      const touch = e.touches[0];
      const vw = window.innerWidth || 390;
      // Right edge in RTL
      if (vw - touch.clientX > EDGE_THRESHOLD_PX) return;

      clearTimer();
      gestureRef.current = {
        tracking: true,
        locked: false,
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: performance.now(),
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (!g.tracking || e.touches.length !== 1) return;

      const touch = e.touches[0];
      const dx = touch.clientX - g.startX; // negative when swiping left from right edge
      const dy = touch.clientY - g.startY;

      if (!g.locked) {
        if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) {
          g.tracking = false;
          return;
        }
        if (dx < -LOCK_DX_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
          g.locked = true;
          hapticTap(5);
        } else {
          return;
        }
      }

      if (e.cancelable) {
        e.preventDefault();
      }

      const now = performance.now();
      const dt = Math.max(1, now - g.lastTime);
      g.velocity = (g.lastX - touch.clientX) / dt; // positive when moving leftward
      g.lastX = touch.clientX;
      g.lastTime = now;

      const vw = Math.max(320, window.innerWidth || 390);
      const clampedOffset = Math.min(0, Math.max(-vw, dx));
      const progress = Math.min(1, Math.abs(clampedOffset) / (vw * 0.65));

      setVisual({
        active: true,
        offsetX: clampedOffset,
        progress,
        settling: 'none',
      });
    };

    const finishGesture = () => {
      const g = gestureRef.current;
      if (!g.tracking) return;
      const wasLocked = g.locked;
      g.tracking = false;
      g.locked = false;

      if (!wasLocked) return;

      const vw = Math.max(320, window.innerWidth || 390);
      const distance = Math.max(0, g.startX - g.lastX);
      const shouldPop =
        distance >= Math.min(TRIGGER_DISTANCE_PX, vw * 0.28) ||
        (distance > 36 && g.velocity >= TRIGGER_VELOCITY);

      if (shouldPop) {
        hapticTap(10);
        setVisual({
          active: true,
          offsetX: -Math.min(vw * 0.42, 180),
          progress: 1,
          settling: 'complete',
        });
        clearTimer();
        timerRef.current = window.setTimeout(() => {
          setVisual({ active: false, offsetX: 0, progress: 0, settling: 'none' });
          onBackRef.current();
        }, 170);
      } else {
        setVisual({
          active: true,
          offsetX: 0,
          progress: 0,
          settling: 'cancel',
        });
        clearTimer();
        timerRef.current = window.setTimeout(() => {
          setVisual({ active: false, offsetX: 0, progress: 0, settling: 'none' });
        }, 260);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', finishGesture, { passive: true });
    window.addEventListener('touchcancel', finishGesture, { passive: true });

    return () => {
      clearTimer();
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', finishGesture);
      window.removeEventListener('touchcancel', finishGesture);
    };
  }, [enabled]);

  return visual;
}
