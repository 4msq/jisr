import { BrowserWindow, screen } from 'electron';

export interface OverlayHighlightOpts {
  x: number;
  y: number;
  width?: number;
  height?: number;
  coordSpace?: 'screenshot' | 'normalized' | 'physical';
  anchor?: 'center' | 'topleft';
  label?: string;
  color?: string;
  durationMs?: number;
}

export interface OverlayIslandOpts {
  label: string;
  status?: 'running' | 'done' | 'error';
  durationMs?: number;
}

export interface DisplayMetrics {
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

/**
 * Pure, deterministic coordinate converter: maps screenshot (1280x720), normalized (0..1),
 * or physical Windows UIA pixels (accounting for DPI scaleFactor & display offset)
 * into local DIP coordinates inside the target display's overlay window.
 */
export function computeOverlayDipRect(
  opts: OverlayHighlightOpts,
  display: DisplayMetrics
): { left: number; top: number; width: number; height: number } {
  const { width: dipW, height: dipH } = display.bounds;
  const scale = display.scaleFactor || 1;
  const coordSpace = opts.coordSpace || 'screenshot';
  const anchor = opts.anchor || (coordSpace === 'physical' ? 'topleft' : 'center');

  let x = opts.x;
  let y = opts.y;
  let w = opts.width ?? (coordSpace === 'normalized' ? 0.1 : 120);
  let h = opts.height ?? (coordSpace === 'normalized' ? 0.06 : 46);

  if (coordSpace === 'physical') {
    // Windows UIA BoundingRectangle is in physical screen pixels -> convert to DIPs relative to display origin
    x = x / scale - display.bounds.x;
    y = y / scale - display.bounds.y;
    w = w / scale;
    h = h / scale;
  } else if (coordSpace === 'normalized') {
    x = x * dipW;
    y = y * dipH;
    w = w <= 1 ? w * dipW : w;
    h = h <= 1 ? h * dipH : h;
  } else {
    // Standard 1280x720 screenshot space -> map linearly to display DIP bounds
    const sx = dipW / 1280;
    const sy = dipH / 720;
    x = x * sx;
    y = y * sy;
    w = w * sx;
    h = h * sy;
  }

  // Slight padding around exact UIA boxes so the neon frame hugs the button cleanly without covering text
  const pad = coordSpace === 'physical' ? 6 : 0;
  const finalW = Math.max(28, Math.min(dipW - 8, w + pad * 2));
  const finalH = Math.max(24, Math.min(dipH - 8, h + pad * 2));

  const rawLeft = anchor === 'topleft' ? x - pad : x - finalW / 2;
  const rawTop = anchor === 'topleft' ? y - pad : y - finalH / 2;

  const left = Math.max(4, Math.min(dipW - finalW - 4, rawLeft));
  const top = Math.max(4, Math.min(dipH - finalH - 4, rawTop));

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(finalW),
    height: Math.round(finalH),
  };
}

const OVERLAY_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100vw; height: 100vh; overflow: hidden;
    background: transparent !important;
    font-family: "Segoe UI", system-ui, sans-serif;
    pointer-events: none; user-select: none;
  }
  #island {
    position: fixed; top: 14px; left: 50%; transform: translateX(-50%) translateY(-80px);
    display: inline-flex; align-items: center; gap: 10px;
    padding: 9px 18px; border-radius: 999px;
    background: rgba(12, 16, 26, 0.9);
    border: 1px solid rgba(100, 210, 255, 0.5);
    box-shadow: 0 10px 34px rgba(0,0,0,0.48), 0 0 18px rgba(10,132,255,0.3);
    color: #f4f8ff; font-size: 13.5px; font-weight: 600;
    transition: transform 0.28s cubic-bezier(.22,1,.36,1), opacity 0.25s ease;
    opacity: 0; max-width: 72vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  #island.visible { transform: translateX(-50%) translateY(0); opacity: 1; }
  .dot {
    width: 10px; height: 10px; border-radius: 999px; background: #0a84ff;
    box-shadow: 0 0 10px #64d2ff; animation: pulse 1.2s infinite ease-in-out; flex-shrink: 0;
  }
  #island.done .dot { background: #34c759; box-shadow: 0 0 10px #34c759; animation: none; }
  #island.error .dot { background: #ff453a; box-shadow: 0 0 10px #ff453a; animation: none; }
  @keyframes pulse { 0%,100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.45); opacity: 0.65; } }

  .hl-box {
    position: fixed; border-radius: 10px;
    border: 2px solid #00e5ff;
    background: rgba(0, 229, 255, 0.08);
    box-shadow: 0 0 0 1.5px rgba(0,0,0,0.6), 0 0 20px rgba(0, 229, 255, 0.75);
    animation: glow 1.1s infinite ease-in-out;
  }
  .hl-box::before, .hl-box::after {
    content: ''; position: absolute; width: 12px; height: 12px;
    border-color: #ffffff; border-style: solid; pointer-events: none;
  }
  .hl-box::before { top: -3px; left: -3px; border-width: 2.5px 0 0 2.5px; border-top-left-radius: 6px; }
  .hl-box::after { bottom: -3px; right: -3px; border-width: 0 2.5px 2.5px 0; border-bottom-right-radius: 6px; }
  @keyframes glow {
    0%,100% { box-shadow: 0 0 0 1.5px rgba(0,0,0,0.6), 0 0 14px rgba(0, 229, 255, 0.72); }
    50% { box-shadow: 0 0 0 2px rgba(0,0,0,0.6), 0 0 28px rgba(0, 229, 255, 1); }
  }
  .hl-tag {
    position: absolute;
    padding: 5px 12px; border-radius: 999px;
    background: rgba(10, 14, 24, 0.94); color: #ffffff;
    border: 1.5px solid rgba(0, 229, 255, 0.9);
    font-size: 12.5px; font-weight: 700; white-space: nowrap;
    box-shadow: 0 6px 20px rgba(0,0,0,0.65);
    display: inline-flex; align-items: center; gap: 6px;
  }
  .hl-tag.above { bottom: calc(100% + 10px); animation: bobUp 1s infinite ease-in-out; }
  .hl-tag.below { top: calc(100% + 10px); animation: bobDown 1s infinite ease-in-out; }
  .hl-tag.align-left { left: 0; }
  .hl-tag.align-right { right: 0; }
  .hl-tag.align-center { left: 50%; transform: translateX(-50%); }
  @keyframes bobUp { 0%,100% { margin-bottom: 0; } 50% { margin-bottom: 5px; } }
  @keyframes bobDown { 0%,100% { margin-top: 0; } 50% { margin-top: 5px; } }
</style>
</head>
<body>
  <div id="island"><span class="dot"></span><span id="island-text"></span></div>
  <div id="highlights"></div>
  <script>
    let islandTimer = null;
    window.__jisrOverlay = {
      island(label, status, durationMs) {
        const el = document.getElementById('island');
        const txt = document.getElementById('island-text');
        el.className = 'visible ' + (status || 'running');
        txt.textContent = label || '';
        if (islandTimer) clearTimeout(islandTimer);
        if (durationMs && durationMs > 0) {
          islandTimer = setTimeout(() => { el.className = ''; }, durationMs);
        }
      },
      highlight(x, y, w, h, label, color, durationMs) {
        const wrap = document.getElementById('highlights');
        wrap.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'hl-box';
        box.style.left = Math.round(x) + 'px';
        box.style.top = Math.round(y) + 'px';
        box.style.width = Math.max(28, Math.round(w)) + 'px';
        box.style.height = Math.max(24, Math.round(h)) + 'px';
        if (color) box.style.borderColor = color;
        if (label) {
          const tag = document.createElement('div');
          const placeBelow = y < 68;
          const alignCls = x < 140 ? 'align-left' : (x + w > window.innerWidth - 140 ? 'align-right' : 'align-center');
          tag.className = 'hl-tag ' + (placeBelow ? 'below ' : 'above ') + alignCls;
          tag.textContent = (placeBelow ? '▲ ' : '▼ ') + label;
          box.appendChild(tag);
        }
        wrap.appendChild(box);
        setTimeout(() => { box.remove(); }, Math.max(1800, durationMs || 8000));
      },
      clear() {
        document.getElementById('highlights').innerHTML = '';
        document.getElementById('island').className = '';
      }
    };
  </script>
</body>
</html>`;

export class JarvisScreenOverlay {
  private win: BrowserWindow | null = null;
  private readyPromise: Promise<void> | null = null;
  private activeDisplayId: number | null = null;

  private async ensureWindowForDisplay(display: Electron.Display): Promise<BrowserWindow> {
    const { x, y, width, height } = display.bounds;

    if (this.win && !this.win.isDestroyed()) {
      if (this.readyPromise) await this.readyPromise;
      if (this.activeDisplayId !== display.id) {
        this.activeDisplayId = display.id;
        this.win.setBounds({ x, y, width, height });
      }
      return this.win;
    }

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    this.win = win;
    this.activeDisplayId = display.id;
    this.readyPromise = new Promise<void>((resolve) => {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) win.showInactive();
        resolve();
      });
    });

    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`;
    await win.loadURL(dataUrl);
    await this.readyPromise;
    return win;
  }

  async showHighlight(opts: OverlayHighlightOpts) {
    // Pick the exact display containing the physical point (multi-monitor & DPI safe!)
    let targetDisplay = screen.getPrimaryDisplay();
    if (opts.coordSpace === 'physical') {
      try {
        const dipPt = screen.screenToDipPoint({ x: Math.round(opts.x), y: Math.round(opts.y) });
        targetDisplay = screen.getDisplayNearestPoint(dipPt);
      } catch {
        targetDisplay = screen.getPrimaryDisplay();
      }
    }

    const win = await this.ensureWindowForDisplay(targetDisplay);
    const rect = computeOverlayDipRect(opts, {
      bounds: targetDisplay.bounds,
      scaleFactor: targetDisplay.scaleFactor,
    });

    await win.webContents.executeJavaScript(
      `window.__jisrOverlay?.highlight(${rect.left}, ${rect.top}, ${rect.width}, ${rect.height}, ${JSON.stringify(opts.label || '')}, ${JSON.stringify(opts.color || '#00e5ff')}, ${Number(opts.durationMs || 8000)})`
    );
    return { ok: true, data: { ...rect, scaleFactor: targetDisplay.scaleFactor, label: opts.label || '' } };
  }

  async showIsland(opts: OverlayIslandOpts) {
    const win = await this.ensureWindowForDisplay(screen.getPrimaryDisplay());
    const durationMs = opts.durationMs ?? (opts.status === 'running' ? 0 : 4500);
    await win.webContents.executeJavaScript(
      `window.__jisrOverlay?.island(${JSON.stringify(opts.label)}, ${JSON.stringify(opts.status || 'running')}, ${Number(durationMs)})`
    );
    return { ok: true, data: { label: opts.label, status: opts.status || 'running' } };
  }

  async clear() {
    if (!this.win || this.win.isDestroyed()) return { ok: true };
    await this.win.webContents.executeJavaScript(`window.__jisrOverlay?.clear()`).catch(() => {});
    return { ok: true };
  }

  dispose() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}
