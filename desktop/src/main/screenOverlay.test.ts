import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  screen: {
    getPrimaryDisplay: vi.fn(),
    screenToDipPoint: vi.fn(),
    getDisplayNearestPoint: vi.fn(),
  },
}));

import { computeOverlayDipRect } from './screenOverlay.js';

describe('JarvisScreenOverlay DPI & Multi-Monitor Coordinate Precision', () => {
  it('converts physical UIA BoundingRectangle accurately at 150% Windows DPI scaling', () => {
    const rect = computeOverlayDipRect(
      { x: 900, y: 300, width: 150, height: 60, coordSpace: 'physical', anchor: 'topleft' },
      { bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1.5 }
    );
    // 900/1.5 = 600 (minus 6px pad = 594), 300/1.5 = 200 (minus 6px pad = 194)
    // 150/1.5 = 100 (+12px pad = 112), 60/1.5 = 40 (+12px pad = 52)
    expect(rect).toEqual({ left: 594, top: 194, width: 112, height: 52 });
  });

  it('handles secondary monitor offset accurately for physical UIA rectangles', () => {
    const rect = computeOverlayDipRect(
      { x: 2100, y: 120, width: 100, height: 40, coordSpace: 'physical', anchor: 'topleft' },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
    );
    // 2100 - 1920 = 180 (minus 6px pad = 174), 120 - 6 = 114
    expect(rect).toEqual({ left: 174, top: 114, width: 112, height: 52 });
  });

  it('scales 1280x720 screenshot center coordinates cleanly to 1920x1080 display', () => {
    const rect = computeOverlayDipRect(
      { x: 640, y: 360, width: 120, height: 40, coordSpace: 'screenshot', anchor: 'center' },
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
    );
    // Center of 1920x1080 is (960, 540); scaled box is 180x60 -> left=870, top=510
    expect(rect).toEqual({ left: 870, top: 510, width: 180, height: 60 });
  });

  it('clamps boxes near screen edges so they never clip off-screen', () => {
    const rect = computeOverlayDipRect(
      { x: 0, y: 0, width: 80, height: 30, coordSpace: 'physical', anchor: 'topleft' },
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
    );
    expect(rect.left).toBeGreaterThanOrEqual(4);
    expect(rect.top).toBeGreaterThanOrEqual(4);
  });
});
