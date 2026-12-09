import { Menu, Tray, nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

function makeFallbackCircleIcon(r: number, g: number, b: number) {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const rad = 6.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= rad) {
        buf[idx] = b;
        buf[idx + 1] = g;
        buf[idx + 2] = r;
        buf[idx + 3] = 255;
      }
    }
  }

  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function loadTrayIcon(filename: string, fallbackRgb: [number, number, number]) {
  const assetPath = path.resolve(__dirname, '../../assets', filename);
  if (fs.existsSync(assetPath)) {
    const img = nativeImage.createFromPath(assetPath);
    if (!img.isEmpty()) {
      return img.resize({ width: 16, height: 16 });
    }
  }
  return makeFallbackCircleIcon(fallbackRgb[0], fallbackRgb[1], fallbackRgb[2]);
}

export function createAppTray(opts: {
  onShow: () => void;
  onWakeVoice?: () => void;
  onToggleWakeWord?: (enabled: boolean) => void;
  onToggleJarvisHud?: () => void;
  onStopSession: () => void;
  onCheckUpdates?: () => void;
  onInstallUpdate?: () => void;
  onQuit: () => void;
}) {
  const idleImg = loadTrayIcon('tray-idle.png', [10, 132, 255]);
  const activeImg = loadTrayIcon('tray-active.png', [48, 209, 88]);

  const tray = new Tray(idleImg);
  let activeSessionPhone: string | null = null;
  let voicePhase = 'idle';
  let wakeEnabled = true;
  let updateStatus: { phase: string; message: string } | null = null;

  const rebuildMenu = () => {
    const isBusy = Boolean(activeSessionPhone) || voicePhase !== 'idle';
    tray.setImage(isBusy ? activeImg : idleImg);
    const tip = activeSessionPhone
      ? `جسر — جلسة نشطة من ${activeSessionPhone}`
      : voicePhase !== 'idle'
        ? 'جسر — المتحدث الذكي نشط بالخلفية'
        : wakeEnabled
          ? 'جسر — يعمل في الخلفية (نادِ «جسر» في أي وقت)'
          : 'جسر — يعمل في الخلفية';
    tray.setToolTip(tip);

    const menu = Menu.buildFromTemplate([
      { label: 'فتح نافذة جسر', click: opts.onShow },
      ...(opts.onWakeVoice
        ? [{ label: 'تحدث مع جسر الآن (Ctrl+Shift+Space)', click: opts.onWakeVoice }]
        : []),
      ...(opts.onToggleJarvisHud
        ? [{ label: 'إظهار / إخفاء لوحة جسر (Ctrl+Shift+J)', click: opts.onToggleJarvisHud }]
        : []),
      ...(opts.onToggleWakeWord
        ? [
            {
              label: 'الاستماع الدائم لنداء «جسر» بالخلفية',
              type: 'checkbox' as const,
              checked: wakeEnabled,
              click: () => opts.onToggleWakeWord?.(!wakeEnabled),
            },
          ]
        : []),
      ...(activeSessionPhone
        ? [
            { type: 'separator' as const },
            { label: `إيقاف الجلسة النشطة (${activeSessionPhone})`, click: opts.onStopSession },
          ]
        : []),
      ...(updateStatus?.phase === 'downloading'
        ? [{ label: updateStatus.message || 'جارٍ تحميل تحديث…', enabled: false }]
        : updateStatus?.phase === 'downloaded'
          ? [
              {
                label: 'التحديث جاهز — أعد التشغيل الآن',
                click: () => opts.onInstallUpdate?.(),
              },
            ]
          : opts.onCheckUpdates
            ? [{ label: 'التحقق من التحديثات', click: opts.onCheckUpdates }]
            : []),
      { type: 'separator' },
      { label: 'إنهاء جسر بالكامل', click: opts.onQuit },
    ]);
    tray.setContextMenu(menu);
  };

  rebuildMenu();
  tray.on('double-click', opts.onShow);

  return {
    tray,
    setActiveSession: (phoneName: string | null) => {
      activeSessionPhone = phoneName;
      rebuildMenu();
    },
    setVoiceStatus: (phase: string, wake: boolean) => {
      voicePhase = phase;
      wakeEnabled = wake;
      rebuildMenu();
    },
    setUpdateStatus: (st: { phase: string; message: string }) => {
      updateStatus = st;
      rebuildMenu();
    },
  };
}
