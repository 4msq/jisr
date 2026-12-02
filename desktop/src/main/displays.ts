import { desktopCapturer, screen } from 'electron';
import type { MonitorInfo } from '@jisr/shared';
import type { InputBridge, NativeMonitor } from './inputBridge.js';

export interface MatchedMonitor extends MonitorInfo {
  electronDisplayId: number;
  capturerSourceId: string | null;
}

export async function discoverMonitors(inputBridge: InputBridge): Promise<MatchedMonitor[]> {
  let nativeMonitors: NativeMonitor[] = [];
  try {
    nativeMonitors = await inputBridge.getMonitors();
  } catch {
    nativeMonitors = [];
  }

  const electronDisplays = screen.getAllDisplays();
  let sources: Electron.DesktopCapturerSource[] = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    });
  } catch {
    sources = [];
  }

  const result: MatchedMonitor[] = [];

  if (nativeMonitors.length > 0) {
    for (const nm of nativeMonitors) {
      // Match Electron display by physical bounds using dipToScreenRect
      let bestDisplay = electronDisplays[0];
      let bestScore = Number.POSITIVE_INFINITY;

      for (const ed of electronDisplays) {
        const phys = screen.dipToScreenRect(null, ed.bounds);
        const score =
          Math.abs(phys.x - nm.left) +
          Math.abs(phys.y - nm.top) +
          Math.abs(phys.width - nm.width) +
          Math.abs(phys.height - nm.height);
        if (score < bestScore) {
          bestScore = score;
          bestDisplay = ed;
        }
      }

      const displayIdStr = bestDisplay ? String(bestDisplay.id) : '';
      const matchedSource =
        sources.find((s) => s.display_id === displayIdStr) ??
        sources[nm.windowsNumber - 1] ??
        null;

      result.push({
        id: nm.deviceName,
        displayId: displayIdStr,
        windowsNumber: nm.windowsNumber,
        friendlyName: nm.friendlyName,
        isPrimary: nm.isPrimary,
        left: nm.left,
        top: nm.top,
        right: nm.right,
        bottom: nm.bottom,
        width: nm.width,
        height: nm.height,
        dpi: nm.dpi,
        scale: nm.scale,
        orientation: nm.orientation,
        electronDisplayId: bestDisplay ? bestDisplay.id : 0,
        capturerSourceId: matchedSource ? matchedSource.id : null,
      });
    }
  } else {
    // Fallback to Electron displays if InputHelper failed
    electronDisplays.forEach((ed, idx) => {
      const phys = screen.dipToScreenRect(null, ed.bounds);
      const displayIdStr = String(ed.id);
      const matchedSource = sources.find((s) => s.display_id === displayIdStr) ?? sources[idx] ?? null;
      result.push({
        id: `\\\\.\\DISPLAY${idx + 1}`,
        displayId: displayIdStr,
        windowsNumber: idx + 1,
        friendlyName: ed.label || `شاشة ${idx + 1}`,
        isPrimary: ed.bounds.x === 0 && ed.bounds.y === 0,
        left: phys.x,
        top: phys.y,
        right: phys.x + phys.width,
        bottom: phys.y + phys.height,
        width: phys.width,
        height: phys.height,
        dpi: Math.round(96 * ed.scaleFactor),
        scale: ed.scaleFactor,
        orientation: ed.rotation,
        electronDisplayId: ed.id,
        capturerSourceId: matchedSource ? matchedSource.id : null,
      });
    });
  }

  return result.sort((a, b) => a.windowsNumber - b.windowsNumber);
}
