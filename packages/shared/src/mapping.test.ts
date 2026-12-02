import { describe, it, expect } from 'vitest';
import { normalizedToPhysical, touchToNormalized } from './mapping.js';

describe('Coordinate mapping', () => {
  it('maps secondary monitor at negative x (-1920, 0, 1920x1080)', () => {
    const monitor2 = { left: -1920, top: 0, width: 1920, height: 1080 };
    expect(normalizedToPhysical(0, 0, monitor2)).toEqual({ x: -1920, y: 0 });
    expect(normalizedToPhysical(0.5, 0.5, monitor2)).toEqual({ x: -960, y: 540 });
    expect(normalizedToPhysical(1, 1, monitor2)).toEqual({ x: -1, y: 1079 });
  });

  it('maps portrait monitor (1080x1920)', () => {
    const portrait = { left: 1920, top: 0, width: 1080, height: 1920 };
    expect(normalizedToPhysical(0.5, 0.25, portrait)).toEqual({ x: 2460, y: 480 });
  });

  it('handles 150% DPI scaled physical rect transparently', () => {
    // 2560x1440 at 150% scale still has physical rect 2560x1440 in Win32 InputHelper
    const scaled = { left: 0, top: 0, width: 2560, height: 1440 };
    expect(normalizedToPhysical(0.5, 0.5, scaled)).toEqual({ x: 1280, y: 720 });
  });

  it('handles letterboxing inside a square mobile container', () => {
    // Container 400x400, video 1920x1080 (16:9) => contentHeight = 225, contentTop = 87.5
    const rect = { left: 0, top: 0, width: 400, height: 400 };
    const topBar = touchToNormalized(200, 20, rect, 1920, 1080);
    expect(topBar.inside).toBe(false);
    expect(topBar.v).toBe(0);

    const center = touchToNormalized(200, 200, rect, 1920, 1080);
    expect(center.inside).toBe(true);
    expect(center.u).toBeCloseTo(0.5, 3);
    expect(center.v).toBeCloseTo(0.5, 3);
  });

  it('handles zoom and pan and clamps out-of-bounds', () => {
    const rect = { left: 0, top: 0, width: 400, height: 225 };
    // Zoom 2x, panX = -100 (shifted left by 100px => viewing right half)
    const pt = touchToNormalized(200, 112.5, rect, 1920, 1080, 2, -100, 0);
    expect(pt.u).toBeCloseTo(0.625, 3);
    expect(pt.v).toBeCloseTo(0.5, 3);

    const clamped = touchToNormalized(9999, -500, rect, 1920, 1080);
    expect(clamped.u).toBe(1);
    expect(clamped.v).toBe(0);
    expect(clamped.inside).toBe(false);
  });
});
