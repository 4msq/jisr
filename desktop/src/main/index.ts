import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Notification, powerMonitor, screen, session, shell } from 'electron';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import type { DownloadCatalogItem, FileControlMessage } from '@jisr/shared';
import { DesktopStateStore, type SharedFolderConfig } from './state.js';
import { InputBridge } from './inputBridge.js';
import { discoverMonitors, type MatchedMonitor } from './displays.js';
import { ServerClient, type PairingSessionInfo } from './serverClient.js';
import { createAppTray } from './tray.js';
import { SessionManager } from './sessions.js';
import { hashFileSha256, PcFileService } from './files.js';
import { executeLocalPcCommand, inferMimeType, PREVIEW_DIR } from './pcCommands.js';
import { warmPsWorker } from './psWorker.js';
import { DesktopProWatcher } from './monitorWatcher.js';
import { JarvisOverlayHud } from './jarvisHud.js';
import { computeAnchoredWindowCoords } from './jarvisHud.js';
import { JarvisScreenOverlay } from './screenOverlay.js';
import { EmbeddedServerManager } from './embeddedServer.js';
import { AppUpdaterController } from './updater.js';
import {
  TailscaleMonitor,
  installTailscaleOfficial,
  startTailscaleLogin,
  type TailscaleStatus,
} from './tailscale.js';
import {
  connectLocalAiToJisrServer,
  detectLocalAiStatus,
  installAndConnectGemma4,
} from './localAi.js';
import { makeKeepBothFilename, type DesktopTheme, type PcQuickCommand } from '@jisr/shared';

app.commandLine.appendSwitch('enable-features', 'MediaFoundationVideoEncoding,PlatformHEVCEncoderSupport');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let mainWin: BrowserWindow | null = null;
let indicatorWin: BrowserWindow | null = null;
let voiceHudWin: BrowserWindow | null = null;
let testTargetWin: BrowserWindow | null = null;
let notifiedBackgroundHide = false;
let store: DesktopStateStore;
let inputBridge: InputBridge;
let serverClient: ServerClient;
let sessionManager: SessionManager;
let fileService: PcFileService;
let proWatcher: DesktopProWatcher | null = null;
let jarvisHud: JarvisOverlayHud | null = null;
let screenOverlay: JarvisScreenOverlay | null = null;
let trayCtrl: ReturnType<typeof createAppTray> | null = null;
let embeddedServer: EmbeddedServerManager | null = null;
let updaterCtrl: AppUpdaterController | null = null;
let tailscaleMonitor: TailscaleMonitor | null = null;
let lastSyncedTailscaleUrl: string | null = null;
let isQuitting = false;

let currentPairing: (PairingSessionInfo & { qrDataUrl?: string }) | null = null;
let pairingPollTimer: NodeJS.Timeout | null = null;
const pendingSessionRequests = new Map<
  string,
  { sessionId: string; phoneId: string; phoneName: string; purpose: 'desktop' | 'files' }
>();
const pendingPushOffersByPhone = new Map<string, Array<Extract<FileControlMessage, { t: 'offer' }>>>();

const isTestTargetMode = process.argv.includes('--test-target');
const isBackgroundStart = process.argv.includes('--background') || process.argv.includes('--hidden');
const hasCustomDataDir = process.argv.some((a) => a.startsWith('--jisr-data-dir='));

// Enforce a single desktop instance during normal usage so double-clicking the Desktop shortcut
// focuses the existing window instead of spawning a duplicate WS client with stale pairings.
let hasSingleInstanceLock = true;
if (!isTestTargetMode && !hasCustomDataDir && !process.env.JISR_CLOSE_EXITS) {
  hasSingleInstanceLock = app.requestSingleInstanceLock();
  if (!hasSingleInstanceLock) {
    // Exit code 42 signals supervisors that another Jisr instance is already running (do not respawn).
    app.exit(42);
  } else {
    app.on('second-instance', (_event, argv) => {
      // Background/autostart launches must NEVER steal focus or pop the window back up!
      if (Array.isArray(argv) && (argv.includes('--background') || argv.includes('--hidden'))) {
        return;
      }
      if (mainWin && !mainWin.isDestroyed()) {
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.show();
        mainWin.focus();
      } else if (app.isReady()) {
        createMainWindow();
      }
    });
  }
}

function getRendererUrl(page: 'app' | 'rtc-host' | 'indicator' | 'test-target'): string {
  const viteUrl = process.env.JISR_VITE_URL;
  if (viteUrl) {
    return `${viteUrl}/${page}/index.html`;
  }
  return `file://${path.resolve(__dirname, `../renderer/${page}/index.html`)}`;
}

function emitToApp(event: string, payload: unknown) {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('jisr:event', event, payload);
  }
}

function resolveDesktopIconPath(): string {
  const atomIco = path.resolve(__dirname, '../../assets/jisr-atom.ico');
  if (fs.existsSync(atomIco)) return atomIco;
  const proIco = path.resolve(__dirname, '../../assets/jisr-pro.ico');
  if (fs.existsSync(proIco)) return proIco;
  return path.resolve(__dirname, '../../assets/jisr.ico');
}

function createMainWindow() {
  const icoPath = resolveDesktopIconPath();
  mainWin = new BrowserWindow({
    width: 1080,
    height: 780,
    show: false,
    title: 'جسر — عميل الكمبيوتر',
    ...(fs.existsSync(icoPath) ? { icon: icoPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWin.once('ready-to-show', () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (!isBackgroundStart) {
      mainWin.show();
      mainWin.focus();
    }
  });

  void mainWin.loadURL(getRendererUrl('app'));
  mainWin.on('hide', () => updateVoiceHud(lastVoiceHudState));
  mainWin.on('minimize', () => updateVoiceHud(lastVoiceHudState));
  mainWin.on('show', () => updateVoiceHud(lastVoiceHudState));
  mainWin.on('restore', () => updateVoiceHud(lastVoiceHudState));
  mainWin.on('close', (e) => {
    if (!isQuitting && !process.env.JISR_CLOSE_EXITS) {
      e.preventDefault();
      mainWin?.hide();
      if (!notifiedBackgroundHide) {
        notifiedBackgroundHide = true;
        try {
          if (Notification.isSupported()) {
            new Notification({
              title: 'جسر يعمل في الخلفية',
              body: 'نادِ «جسر» بصوتك في أي وقت أو اضغط Ctrl+Shift+Space، ويمكنك فتحه من أيقونة شريط المهام.',
            }).show();
          }
        } catch {
          // ignore
        }
      }
    }
  });
}

let lastVoiceHudState: { phase: string; activeTool?: string | null; caption?: string; wakeEnabled: boolean } = {
  phase: 'idle',
  wakeEnabled: true,
};
let voiceHudReady = false;

function positionVoiceHudTopRight(win: BrowserWindow): 'start' | 'center' | 'end' {
  const [w, h] = win.getSize();
  const placement = store ? store.getHudLayout().voicePill : { position: 'top-right' as const, monitor: 1 };
  const { x, y, align } = computeAnchoredWindowCoords(w, h, placement);
  win.setPosition(x, y, false);
  if (typeof placement.opacity === 'number') {
    win.setOpacity(Math.max(0.25, Math.min(1, placement.opacity)));
  }
  return align;
}

function updateVoiceHud(st: { phase: string; activeTool?: string | null; caption?: string; wakeEnabled: boolean }) {
  lastVoiceHudState = { ...st };
  trayCtrl?.setVoiceStatus(st.phase, st.wakeEnabled);
  const pillCfg = store ? store.getHudLayout().voicePill : { position: 'top-right' as const, forceVisible: false, hiddenByUser: false };
  const mainVisible = Boolean(mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized());
  const isStandby = st.phase === 'idle';
  const shouldShow =
    !pillCfg.hiddenByUser &&
    (Boolean(pillCfg.forceVisible) || (!mainVisible && (!isStandby || st.wakeEnabled)));

  if (!shouldShow) {
    if (voiceHudWin && !voiceHudWin.isDestroyed()) {
      voiceHudWin.hide();
    }
    return;
  }

  const mode = isStandby
    ? 'standby'
    : st.phase === 'tool'
      ? 'tool'
      : st.phase === 'speaking'
        ? 'speaking'
        : st.phase === 'connecting'
          ? 'connecting'
          : 'listening';

  const label = isStandby
    ? 'نادِ: يا جسر'
    : st.phase === 'tool'
      ? `جسر ينفّذ: ${st.activeTool || 'أمر على الكمبيوتر'}`
      : st.phase === 'speaking'
        ? 'جسر يتحدث…'
        : st.phase === 'connecting'
          ? 'جارٍ إيقاظ جسر…'
          : 'جسر معك الآن…';
  const sub = isStandby ? '' : (st.caption || '').replace(/[<>]/g, '').slice(0, 68);

  const pushDomState = () => {
    if (!voiceHudWin || voiceHudWin.isDestroyed() || !voiceHudReady) return;
    const align = positionVoiceHudTopRight(voiceHudWin);
    void voiceHudWin.webContents.executeJavaScript(
      `window.__setHud && window.__setHud(${JSON.stringify({ mode, label, sub, align })});`
    );
    if (!voiceHudWin.isVisible()) voiceHudWin.showInactive();
  };

  if (!voiceHudWin || voiceHudWin.isDestroyed()) {
    voiceHudReady = false;
    const width = 336;
    const height = 74;
    const { x, y } = computeAnchoredWindowCoords(width, height, pillCfg);
    voiceHudWin = new BrowserWindow({
      x,
      y,
      width,
      height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    voiceHudWin.setIgnoreMouseEvents(true);
    voiceHudWin.setAlwaysOnTop(true, 'screen-saver');
    const html = `<!doctype html><html lang="ar" dir="ltr"><head><meta charset="utf-8"/><style>
      *{box-sizing:border-box;margin:0;padding:0;font-family:"Segoe UI","IBM Plex Sans Arabic",sans-serif;}
      html,body{width:100%;height:100%;background:transparent;display:flex;align-items:flex-start;justify-content:flex-end;padding:4px;overflow:hidden;}
      .pill{
        direction:rtl;
        display:inline-flex;align-items:center;gap:10px;
        border-radius:999px;
        background:linear-gradient(155deg,rgba(13,21,38,0.86),rgba(7,12,24,0.92));
        border:1px solid rgba(110,210,255,0.34);
        box-shadow:0 10px 28px rgba(0,0,0,0.44),0 0 18px rgba(56,189,248,0.16),inset 0 1px 0 rgba(255,255,255,0.20);
        color:#f2f8ff;
        transition:all 220ms cubic-bezier(0.22,1,0.36,1);
        max-width:324px;
      }
      .pill[data-mode="standby"]{
        height:36px;padding:0 12px 0 13px;gap:8px;
        background:linear-gradient(155deg,rgba(11,18,34,0.78),rgba(7,12,24,0.84));
        border-color:rgba(100,210,255,0.26);
        box-shadow:0 8px 20px rgba(0,0,0,0.34),inset 0 1px 0 rgba(255,255,255,0.16);
      }
      .pill[data-mode="listening"],.pill[data-mode="connecting"]{
        min-height:48px;padding:8px 13px 8px 14px;
        border-color:rgba(100,210,255,0.52);
        box-shadow:0 12px 30px rgba(0,0,0,0.48),0 0 22px rgba(10,132,255,0.28),inset 0 1px 0 rgba(255,255,255,0.24);
      }
      .pill[data-mode="speaking"]{
        min-height:48px;padding:8px 13px 8px 14px;
        border-color:rgba(129,140,248,0.62);
        box-shadow:0 12px 30px rgba(0,0,0,0.48),0 0 24px rgba(99,102,241,0.34),inset 0 1px 0 rgba(255,255,255,0.25);
      }
      .pill[data-mode="tool"]{
        min-height:48px;padding:8px 13px 8px 14px;
        border-color:rgba(251,191,36,0.56);
        box-shadow:0 12px 30px rgba(0,0,0,0.48),0 0 22px rgba(245,158,11,0.26),inset 0 1px 0 rgba(255,255,255,0.22);
      }
      .atom-wrap{
        position:relative;width:22px;height:22px;flex-shrink:0;display:grid;place-items:center;
      }
      .pill:not([data-mode="standby"]) .atom-wrap{width:26px;height:26px;}
      .atom-ring{
        position:absolute;inset:-3px;border-radius:999px;
        border:1.5px solid rgba(100,210,255,0.45);
        animation:breath 2.4s ease-in-out infinite;
      }
      .pill[data-mode="speaking"] .atom-ring{border-color:rgba(165,180,252,0.72);animation-duration:1.1s;}
      .pill[data-mode="tool"] .atom-ring{border-color:rgba(251,191,36,0.72);animation-duration:1.1s;}
      .atom-svg{width:100%;height:100%;filter:drop-shadow(0 0 6px rgba(100,210,255,0.75));}
      .pill[data-mode="tool"] .atom-svg{filter:drop-shadow(0 0 7px rgba(251,191,36,0.85));}
      @keyframes breath{0%,100%{transform:scale(0.92);opacity:0.45}50%{transform:scale(1.16);opacity:0.95}}
      .txt{display:flex;flex-direction:column;gap:1px;min-width:0;}
      #lbl{font-size:12px;font-weight:700;letter-spacing:0.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px;}
      .pill:not([data-mode="standby"]) #lbl{font-size:12.5px;}
      #sub{font-size:10.5px;color:rgba(216,234,255,0.78);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px;display:none;}
      #sub.has-sub{display:block;}
      .dot{width:7px;height:7px;border-radius:999px;flex-shrink:0;background:#34d399;box-shadow:0 0 9px rgba(52,211,153,0.9);animation:dotPulse 2s ease-in-out infinite;}
      .pill:not([data-mode="standby"]) .dot{display:none;}
      @keyframes dotPulse{0%,100%{opacity:0.55;transform:scale(0.88)}50%{opacity:1;transform:scale(1.12)}}
      .eq{display:none;align-items:center;gap:2.5px;height:16px;flex-shrink:0;padding-inline-start:2px;}
      .pill:not([data-mode="standby"]) .eq{display:flex;}
      .eq span{width:2.6px;border-radius:999px;background:linear-gradient(180deg,#a5f3fc,#38bdf8);animation:eqBar 0.9s ease-in-out infinite;}
      .pill[data-mode="speaking"] .eq span{background:linear-gradient(180deg,#e0e7ff,#818cf8);animation-duration:0.55s;}
      .pill[data-mode="tool"] .eq span{background:linear-gradient(180deg,#fef08a,#f59e0b);animation-duration:0.65s;}
      .eq span:nth-child(1){height:6px;animation-delay:0s;}
      .eq span:nth-child(2){height:14px;animation-delay:0.15s;}
      .eq span:nth-child(3){height:10px;animation-delay:0.3s;}
      .eq span:nth-child(4){height:7px;animation-delay:0.45s;}
      @keyframes eqBar{0%,100%{transform:scaleY(0.45);opacity:0.7}50%{transform:scaleY(1.1);opacity:1}}
    </style></head><body>
      <div id="pill" class="pill" data-mode="standby">
        <div class="atom-wrap">
          <div class="atom-ring"></div>
          <svg class="atom-svg" viewBox="0 0 64 64" fill="none">
            <ellipse cx="32" cy="32" rx="23" ry="9.5" stroke="#7dd3fc" stroke-width="3.2" transform="rotate(30 32 32)"/>
            <ellipse cx="32" cy="32" rx="23" ry="9.5" stroke="#7dd3fc" stroke-width="3.2" transform="rotate(90 32 32)"/>
            <ellipse cx="32" cy="32" rx="23" ry="9.5" stroke="#7dd3fc" stroke-width="3.2" transform="rotate(150 32 32)"/>
            <circle cx="32" cy="32" r="5" fill="#e0f7ff"/>
          </svg>
        </div>
        <div class="txt"><div id="lbl"></div><div id="sub"></div></div>
        <div class="dot"></div>
        <div class="eq"><span></span><span></span><span></span><span></span></div>
      </div>
      <script>
        window.__setHud = function(s){
          var p = document.getElementById('pill');
          var l = document.getElementById('lbl');
          var sub = document.getElementById('sub');
          if (s.align === 'start') document.body.style.justifyContent = 'flex-start';
          else if (s.align === 'center') document.body.style.justifyContent = 'center';
          else document.body.style.justifyContent = 'flex-end';
          if (p) p.setAttribute('data-mode', s.mode || 'standby');
          if (l) l.textContent = s.label || '';
          if (sub) {
            sub.textContent = s.sub || '';
            sub.className = s.sub ? 'has-sub' : '';
          }
        };
      </script>
    </body></html>`;
    void voiceHudWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    voiceHudWin.webContents.once('did-finish-load', () => {
      voiceHudReady = true;
      pushDomState();
    });
  } else {
    pushDomState();
  }
}

function showIndicatorWindow(phoneName: string) {
  if (indicatorWin && !indicatorWin.isDestroyed()) {
    indicatorWin.webContents.send('jisr:event', 'indicator:update', { phoneName });
    indicatorWin.showInactive();
    return;
  }
  indicatorWin = new BrowserWindow({
    width: 340,
    height: 46,
    x: 20,
    y: 16,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  void indicatorWin.loadURL(getRendererUrl('indicator') + `?phone=${encodeURIComponent(phoneName)}`);
}

function hideIndicatorWindow() {
  if (indicatorWin && !indicatorWin.isDestroyed()) {
    indicatorWin.close();
    indicatorWin = null;
  }
}

async function activateSession(reqInfo: {
  sessionId: string;
  phoneId: string;
  phoneName: string;
  purpose: 'desktop' | 'files';
}) {
  serverClient.sendWs({ type: 'session.accept', sessionId: reqInfo.sessionId });
  if (reqInfo.purpose === 'desktop') {
    trayCtrl?.setActiveSession(reqInfo.phoneName);
    showIndicatorWindow(reqInfo.phoneName);
  }
  await sessionManager.startSession(reqInfo);
  emitToApp('session:started', reqInfo);
  emitToApp('state:refresh', await buildAppState());
}

async function stopActiveSession(reason = 'أوقف المستخدم الجلسة من الكمبيوتر') {
  const cur = sessionManager.getActiveSession();
  if (!cur) return;
  await sessionManager.stopSession(true, reason);
  trayCtrl?.setActiveSession(null);
  hideIndicatorWindow();
  emitToApp('session:ended', { sessionId: cur.sessionId, reason });
  emitToApp('state:refresh', await buildAppState());
}

function startPairingPollTimer() {
  if (pairingPollTimer) {
    clearInterval(pairingPollTimer);
    pairingPollTimer = null;
  }
  pairingPollTimer = setInterval(async () => {
    if (!currentPairing) return;
    try {
      const st = await serverClient.getPairingSessionStatus(currentPairing.pairingId);
      if (st.status && st.status !== currentPairing.status) {
        currentPairing = { ...currentPairing, ...st };
        emitToApp('pairing:update', currentPairing);
        if (st.status === 'approved' || st.status === 'rejected' || st.status === 'expired') {
          if (pairingPollTimer) {
            clearInterval(pairingPollTimer);
            pairingPollTimer = null;
          }
          if (st.status === 'approved') {
            await serverClient.syncDevicesFromServer();
            void syncDesktopDownloadsCatalog().catch(() => {});
            emitToApp('state:refresh', await buildAppState());
          }
        }
      }
    } catch {
      // ignore transient error
    }
  }, 1200);
}

async function openNewPairing(): Promise<PairingSessionInfo & { qrDataUrl: string }> {
  const sess = await serverClient.createPairingSession();
  const qrDataUrl = await QRCode.toDataURL(sess.qrUrl, { width: 220, margin: 1 });
  currentPairing = { ...sess, qrDataUrl };
  startPairingPollTimer();

  return currentPairing as PairingSessionInfo & { qrDataUrl: string };
}

function getStartupShortcutPath(): string {
  return path.join(
    os.homedir(),
    'AppData',
    'Roaming',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'جسر.lnk'
  );
}

function isAutoLaunchEnabled(): boolean {
  try {
    if (app.isPackaged) {
      return Boolean(app.getLoginItemSettings().openAtLogin);
    }
    return fs.existsSync(getStartupShortcutPath());
  } catch {
    return false;
  }
}

async function setAutoLaunchEnabled(enabled: boolean): Promise<void> {
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: ['--background'],
      });
    } catch {
      // ignore
    }
    return;
  }
  const lnk = getStartupShortcutPath();
  if (!enabled) {
    try {
      if (fs.existsSync(lnk)) fs.unlinkSync(lnk);
    } catch {
      // ignore
    }
    return;
  }
  const vbsPath = path.resolve(__dirname, '../../../scripts/launch-jisr-background.vbs');
  const icoPath = resolveDesktopIconPath();
  const repoDir = path.resolve(__dirname, '../../..');
  await new Promise<void>((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$wsh = New-Object -ComObject WScript.Shell; $sc = $wsh.CreateShortcut('${lnk.replace(/'/g, "''")}'); $sc.TargetPath = 'wscript.exe'; $sc.Arguments = '"${vbsPath}"'; $sc.WorkingDirectory = '${repoDir.replace(/'/g, "''")}'; $sc.IconLocation = '${icoPath.replace(/'/g, "''")},0'; $sc.Save()`,
      ],
      { windowsHide: true },
      () => resolve()
    );
  });
}

async function buildAppState() {
  let monitors: MatchedMonitor[] = [];
  try {
    monitors = await discoverMonitors(inputBridge);
  } catch {
    monitors = [];
  }
  let publicUrl = process.env.JISR_PUBLIC_URL || store.getServerUrl();
  let lanUrl = process.env.JISR_LAN_URL || '';
  let tailscaleUrl = process.env.JISR_TAILSCALE_URL || '';
  try {
    const r = await fetch(`${store.getServerUrl()}/api/health`);
    if (r.ok) {
      const h = (await r.json()) as {
        publicUrl?: string;
        lanUrl?: string | null;
        tailscaleUrl?: string | null;
      };
      if (h.publicUrl) publicUrl = h.publicUrl;
      if (h.lanUrl) lanUrl = h.lanUrl;
      if (h.tailscaleUrl) tailscaleUrl = h.tailscaleUrl;
    }
  } catch {
    // fallback to configured serverUrl
  }
  const winDl = store.getWinDownloadsConfig();
  return {
    serverUrl: store.getServerUrl(),
    publicUrl,
    lanUrl: lanUrl || undefined,
    tailscaleUrl: tailscaleUrl || undefined,
    autoLaunch: isAutoLaunchEnabled(),
    theme: store.getTheme(),
    assistantFullControl: store.getAssistantFullControl(),
    firstRunConsentAccepted: store.isFirstRunConsentAccepted(),
    winDownloadsEnabled: winDl.enabled,
    winDownloadsDir: winDl.dir,
    isTestMode: Boolean(process.env.JISR_CLOSE_EXITS),
    desktopId: store.getData().desktopId,
    desktopName: store.getData().desktopName,
    wsConnected: serverClient.isConnected(),
    pairings: store.getPairings(),
    sharedFolders: store.getSharedFolders(),
    monitors,
    currentPairing,
    activeSession: sessionManager?.getActiveSession() ?? null,
    pendingRequests: Array.from(pendingSessionRequests.values()),
  };
}

const fileHashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

function getAllowedPcDirs(): string[] {
  const dirs = store.getSharedFolders().map((f) => f.path);
  const winDl = store.getWinDownloadsConfig();
  if (winDl.enabled && winDl.dir) {
    dirs.push(winDl.dir);
  }
  return dirs;
}

function getPrimaryReceiveDir(): string {
  const recv = store.getSharedFolders().find((f) => f.allowReceive) ?? store.getSharedFolders()[0];
  return recv?.path || path.join(os.homedir(), 'Downloads', 'من الجوال');
}

async function syncDesktopDownloadsCatalog(extraVerifiedItem?: {
  savedPath: string;
  savedName: string;
  sha256: string;
}): Promise<void> {
  if (store.getPairings().length === 0) return;

  const itemsToUpsert: Array<{
    name: string;
    mime: string;
    size: number;
    sha256: string | null;
    source: 'transfer' | 'win_downloads';
    localRef: string;
    completedAt: string;
  }> = [];

  if (extraVerifiedItem && fs.existsSync(extraVerifiedItem.savedPath)) {
    const st = fs.statSync(extraVerifiedItem.savedPath);
    itemsToUpsert.push({
      name: extraVerifiedItem.savedName,
      mime: inferMimeType(extraVerifiedItem.savedName),
      size: st.size,
      sha256: extraVerifiedItem.sha256,
      source: 'transfer',
      localRef: extraVerifiedItem.savedPath,
      completedAt: new Date().toISOString(),
    });
  }

  const scanFolder = async (dirPath: string, source: 'transfer' | 'win_downloads', limit: number) => {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    let entries: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];
    try {
      for (const d of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (!d.isFile()) continue;
        if (d.name.startsWith('.') || /\.(part|crdownload|tmp|partial)$/i.test(d.name)) continue;
        const full = path.join(dirPath, d.name);
        const st = fs.statSync(full);
        entries.push({ name: d.name, fullPath: full, size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
      return;
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    entries = entries.slice(0, limit);

    for (const ent of entries) {
      if (extraVerifiedItem && ent.fullPath === extraVerifiedItem.savedPath) continue;
      let sha256: string | null = null;
      // Compute SHA-256 eagerly for files <= 64 MB so cross-device dedup matches immediately
      if (ent.size <= 64 * 1024 * 1024) {
        const cached = fileHashCache.get(ent.fullPath);
        if (cached && cached.size === ent.size && cached.mtimeMs === ent.mtimeMs) {
          sha256 = cached.sha256;
        } else {
          try {
            sha256 = await hashFileSha256(ent.fullPath);
            fileHashCache.set(ent.fullPath, { size: ent.size, mtimeMs: ent.mtimeMs, sha256 });
          } catch {
            sha256 = null;
          }
        }
      }
      itemsToUpsert.push({
        name: ent.name,
        mime: inferMimeType(ent.name),
        size: ent.size,
        sha256,
        source,
        localRef: ent.fullPath,
        completedAt: new Date(ent.mtimeMs).toISOString(),
      });
    }
  };

  for (const sf of store.getSharedFolders()) {
    await scanFolder(sf.path, 'transfer', 40);
  }
  const winDl = store.getWinDownloadsConfig();
  if (winDl.enabled) {
    await scanFolder(winDl.dir, 'win_downloads', 60);
  }

  if (itemsToUpsert.length > 0) {
    await serverClient.authFetch('/api/downloads/upsert', {
      method: 'POST',
      body: JSON.stringify({ items: itemsToUpsert.slice(0, 150) }),
    });
  }
}

function queuePushFiles(phoneId: string, filePaths: string[]) {
  const offers: Array<Extract<FileControlMessage, { t: 'offer' }>> = [];
  const metaList: Array<{ name: string; size: number; mime: string }> = [];

  for (const fp of filePaths) {
    if (!fs.existsSync(fp)) continue;
    const tid = crypto.randomUUID();
    const offer = fileService.preparePushFile(fp, tid);
    offers.push(offer);
    metaList.push({ name: offer.name, size: offer.size, mime: offer.mime });
  }
  if (offers.length === 0) return { queued: 0 };

  const cur = sessionManager.getActiveSession();
  if (cur && cur.phoneId === phoneId) {
    sessionManager.sendToRtcHost('files_send_offers', offers);
  } else {
    const existing = pendingPushOffersByPhone.get(phoneId) ?? [];
    pendingPushOffersByPhone.set(phoneId, [...existing, ...offers]);
    serverClient.sendWs({ type: 'file.incoming', phoneId, files: metaList });
  }
  return { queued: offers.length };
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  // After the lock check: a second launch must not delete the running app's open previews.
  fs.rmSync(PREVIEW_DIR, { recursive: true, force: true }); // drop preview copies left from last run
  warmPsWorker.warmUp();
  try {
    session.defaultSession.setPermissionRequestHandler((wc, _permission, callback) => {
      const url = wc?.getURL?.() || '';
      const isTrustedLocal =
        url.startsWith('file://') ||
        url.startsWith('http://127.0.0.1') ||
        url.startsWith('http://localhost');
      callback(isTrustedLocal);
    });
  } catch {
    // ignore
  }
  const customUserDataArg = process.argv.find((a) => a.startsWith('--jisr-data-dir='));
  const customDir = customUserDataArg ? customUserDataArg.slice('--jisr-data-dir='.length) : undefined;
  if (customDir) {
    app.setPath('userData', customDir);
  }

  store = new DesktopStateStore(customDir);
  inputBridge = new InputBridge(InputBridge.resolveExePath());

  const configuredServer = store.getServerUrl();
  const isLocalConfiguredServer =
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(configuredServer);

  if (!isTestTargetMode && process.env.JISR_EXTERNAL_SERVER !== '1' && isLocalConfiguredServer) {
    embeddedServer = new EmbeddedServerManager({
      httpPort: 3456,
      httpsPort: 3457,
      customDataDir: customDir,
    });
    await embeddedServer.ensureRunning().catch(() => false);
  }

  if (app.isPackaged && !customDir) {
    try {
      const loginSettings = app.getLoginItemSettings();
      if (!loginSettings.openAtLogin) {
        app.setLoginItemSettings({ openAtLogin: true, args: ['--background'] });
      }
    } catch {
      // ignore
    }
  }

  if (isTestTargetMode) {
    const monIdxArg = process.argv.find((a) => a.startsWith('--monitor='));
    const targetWinNum = monIdxArg ? Number(monIdxArg.slice('--monitor='.length)) : 2;
    const monitors = await discoverMonitors(inputBridge);
    const targetMon = monitors.find((m) => m.windowsNumber === targetWinNum) ?? monitors[0];
    const electronDisplay =
      require('electron').screen.getAllDisplays().find((d: Electron.Display) => String(d.id) === targetMon.displayId) ??
      require('electron').screen.getPrimaryDisplay();

    testTargetWin = new BrowserWindow({
      x: electronDisplay.bounds.x + 120,
      y: electronDisplay.bounds.y + 120,
      width: 680,
      height: 500,
      frame: false,
      alwaysOnTop: true,
      title: `هدف اختبار جسر - شاشة ${targetMon.windowsNumber}`,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const logFile = process.env.JISR_TEST_TARGET_LOG;
    ipcMain.on('jisr:testTargetEvent', (_e, ev) => {
      if (logFile) {
        fs.appendFileSync(logFile, JSON.stringify({ ts: Date.now(), ...ev }) + '\n', 'utf8');
      }
    });
    void testTargetWin.loadURL(getRendererUrl('test-target'));
    return;
  }

  serverClient = new ServerClient(store);
  sessionManager = new SessionManager(store, inputBridge, serverClient, getRendererUrl, (reason) => {
    trayCtrl?.setActiveSession(null);
    hideIndicatorWindow();
    emitToApp('session:ended', { reason });
    void buildAppState().then((st) => emitToApp('state:refresh', st));
  });
  fileService = new PcFileService(
    () => store.getSharedFolders(),
    () => {
      const cur = sessionManager.getActiveSession();
      if (!cur) return false;
      const p = store.getPairings().find((x) => x.phoneId === cur.phoneId);
      return Boolean(p?.permissions.files);
    },
    app.getPath('userData')
  );

  trayCtrl = createAppTray({
    onShow: () => {
      mainWin?.show();
      mainWin?.focus();
    },
    onWakeVoice: () => {
      emitToApp('voice:wake', { source: 'tray' });
    },
    onToggleWakeWord: (enabled) => {
      emitToApp('voice:toggleWake', { enabled });
    },
    onToggleJarvisHud: () => {
      jarvisHud?.toggle();
    },
    onStopSession: () => void stopActiveSession(),
    onCheckUpdates: () => {
      void updaterCtrl?.checkNow();
    },
    onInstallUpdate: () => {
      isQuitting = true;
      updaterCtrl?.quitAndInstall();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });

  updaterCtrl = new AppUpdaterController((st) => {
    trayCtrl?.setUpdateStatus({ phase: st.phase, message: st.message });
    emitToApp('updater:status', st);
  });
  updaterCtrl.start();

  tailscaleMonitor = new TailscaleMonitor((ts: TailscaleStatus) => {
    emitToApp('tailscale:status', ts);
    const nextUrl = ts.phase === 'connected' ? ts.tailscaleUrl : null;
    if (nextUrl !== lastSyncedTailscaleUrl) {
      lastSyncedTailscaleUrl = nextUrl;
      void fetch(`${store.getServerUrl()}/api/network/tailscale`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tailscaleUrl: nextUrl }),
      })
        .then(() => buildAppState())
        .then((st) => emitToApp('state:refresh', st))
        .catch(() => {});
    }
  }, 3457);
  tailscaleMonitor.start();

  try {
    globalShortcut.register('CommandOrControl+Alt+Shift+X', () => {
      void stopActiveSession('تم الإيقاف باختصار لوحة المفاتيح');
    });
    globalShortcut.register('CommandOrControl+Shift+Space', () => {
      emitToApp('voice:wake', { source: 'hotkey' });
    });
    globalShortcut.register('CommandOrControl+Shift+J', () => {
      jarvisHud?.toggle();
    });
  } catch {
    // ignore shortcut conflict
  }

  // Dynamically detect monitor plug/unplug/arrangement changes during active sessions
  const onDisplayChanged = () => {
    void sessionManager.refreshMonitors().then(() => {
      void buildAppState().then((st) => emitToApp('state:refresh', st));
    });
  };
  screen.on('display-added', onDisplayChanged);
  screen.on('display-removed', onDisplayChanged);
  screen.on('display-metrics-changed', onDisplayChanged);

  // Immediately restore WebSocket connection & background wake-word mic after Windows sleep/unlock
  powerMonitor.on('resume', () => {
    serverClient.reconnectNow();
    emitToApp('power:resume', {});
  });
  powerMonitor.on('unlock-screen', () => {
    serverClient.reconnectNow();
    emitToApp('power:resume', {});
  });

  serverClient.onStatus((connected) => {
    emitToApp('ws:status', { connected });
    if (connected) {
      void syncDesktopDownloadsCatalog().catch(() => {});
    }
  });

  serverClient.onMessage((msg) => {
    if (msg.type === 'pairing.revoked') {
      const cur = sessionManager.getActiveSession();
      if (cur) {
        void stopActiveSession('تم إلغاء الاقتران');
      }
      void buildAppState().then((st) => emitToApp('state:refresh', st));
    } else if (msg.type === 'pairing.updated') {
      void buildAppState().then((st) => emitToApp('state:refresh', st));
    } else if (msg.type === 'pairing.direct_request') {
      currentPairing = {
        pairingId: msg.pairingId,
        secret: '',
        expiresAt: msg.expiresAt,
        qrUrl: '',
        status: 'claimed',
        phoneId: msg.phoneId,
        phoneName: msg.phoneName,
        sas: msg.sas,
      };
      startPairingPollTimer();
      if (!mainWin || mainWin.isDestroyed()) {
        createMainWindow();
      }
      if (mainWin && !mainWin.isDestroyed()) {
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.show();
        mainWin.focus();
      }
      try {
        if (Notification.isSupported()) {
          const notif = new Notification({
            title: 'جسر — طلب ربط مباشر',
            body: `طلب ربط مباشر من ${msg.phoneName} — الرمز: ${msg.sas}`,
          });
          notif.on('click', () => {
            if (mainWin && !mainWin.isDestroyed()) {
              if (mainWin.isMinimized()) mainWin.restore();
              mainWin.show();
              mainWin.focus();
            }
          });
          notif.show();
        }
      } catch {
        // ignore notification errors
      }
      emitToApp('pairing:update', currentPairing);
    } else if (msg.type === 'pairings.changed') {
      void serverClient
        .syncDevicesFromServer()
        .then(() => buildAppState())
        .then((st) => emitToApp('state:refresh', st))
        .catch(() => {});
    } else if (msg.type === 'session.request') {
      void (async () => {
        let pairing = store.getPairings().find((p) => p.phoneId === msg.phoneId);
        if (!pairing) {
          // Sync latest pairings from server before ever rejecting as unpaired locally
          try {
            await serverClient.syncDevicesFromServer();
            pairing = store.getPairings().find((p) => p.phoneId === msg.phoneId);
            if (pairing) {
              void buildAppState().then((st) => emitToApp('state:refresh', st));
            }
          } catch {
            // ignore sync failure and fall through to rejection
          }
        }
        if (!pairing) {
          serverClient.sendWs({ type: 'session.reject', sessionId: msg.sessionId, reason: 'الجهاز غير مقترن محليًا' });
          return;
        }
        if (Math.abs(Date.now() - msg.ts) > 60_000) {
          serverClient.sendWs({ type: 'session.reject', sessionId: msg.sessionId, reason: 'انتهت صلاحية توقيت الطلب' });
          return;
        }
        const sigPayload = `${msg.sessionId}|${store.getData().desktopId}|${msg.purpose}|${msg.ts}`;
        if (!store.verifyPhoneSignature(msg.phoneId, sigPayload, msg.sig)) {
          serverClient.sendWs({ type: 'session.reject', sessionId: msg.sessionId, reason: 'توقيع الجوال غير صالح' });
          return;
        }
        if (msg.purpose === 'desktop' && !pairing.permissions.view) {
          serverClient.sendWs({ type: 'session.reject', sessionId: msg.sessionId, reason: 'صلاحية المشاهدة غير مفعلة لهذا الجوال' });
          return;
        }
        if (msg.purpose === 'files' && !pairing.permissions.files) {
          serverClient.sendWs({ type: 'session.reject', sessionId: msg.sessionId, reason: 'صلاحية الملفات غير مفعلة لهذا الجوال' });
          return;
        }

        const reqInfo = {
          sessionId: msg.sessionId,
          phoneId: msg.phoneId,
          phoneName: msg.phoneName,
          purpose: msg.purpose,
        };
        // Automatically accept unattended OR files-only session when phone has pending pushed files
        const hasPendingPush = msg.purpose === 'files' && (pendingPushOffersByPhone.get(msg.phoneId)?.length ?? 0) > 0;
        if (pairing.permissions.unattended || hasPendingPush) {
          void activateSession(reqInfo);
        } else {
          pendingSessionRequests.set(msg.sessionId, reqInfo);
          mainWin?.show();
          emitToApp('session:incoming', reqInfo);
          void buildAppState().then((st) => emitToApp('state:refresh', st));
        }
      })();
    } else if (msg.type === 'session.ended') {
      void sessionManager.stopSession(false, msg.reason);
      trayCtrl?.setActiveSession(null);
      hideIndicatorWindow();
      emitToApp('session:ended', msg);
      void buildAppState().then((st) => emitToApp('state:refresh', st));
    } else if (msg.type === 'rtc.answer' || msg.type === 'rtc.ice') {
      sessionManager.handleSignalingMessage(msg);
    } else if (msg.type === 'downloads.changed') {
      emitToApp('downloads:changed', msg);
    } else if (msg.type === 'tasks.changed') {
      emitToApp('tasks:changed', msg);
    } else if (msg.type === 'clipboard.updated') {
      if (msg.entry?.sourceKind === 'phone' && typeof msg.entry.text === 'string') {
        proWatcher?.applyRemoteClipboard(msg.entry.text);
      }
    } else if (msg.type === 'guard.updated') {
      if (msg.settings) {
        proWatcher?.setGuardState(Boolean(msg.settings.armed), msg.settings.captureOnActivity);
        jarvisHud?.setGuardArmed(Boolean(msg.settings.armed));
      }
    } else if (msg.type === 'pc.command') {
      const isLocalDesktopSelf = Boolean(store.getData().desktopId && msg.phoneId === store.getData().desktopId);
      const pairing = store.getPairings().find((p) => p.phoneId === msg.phoneId);
      const isFilesCmd =
        msg.cmd.kind === 'stat_file' ||
        msg.cmd.kind === 'read_file_slice' ||
        msg.cmd.kind === 'write_file_chunk' ||
        msg.cmd.kind === 'search_file_content' ||
        msg.cmd.kind === 'sync_downloads' ||
        msg.cmd.kind === 'check_command';
      const isViewCmd = msg.cmd.kind === 'sys_info' || msg.cmd.kind === 'screenshot';
      const allowed =
        isLocalDesktopSelf ||
        (Boolean(pairing) &&
          (isFilesCmd
            ? pairing!.permissions.files
            : isViewCmd
              ? pairing!.permissions.view
              : pairing!.permissions.control));

      if (!allowed) {
        serverClient.sendWs({
          type: 'pc.command.result',
          reqId: msg.reqId,
          phoneId: msg.phoneId,
          ok: false,
          error: 'الصلاحية المحلية غير مفعلة لهذا الإجراء على الكمبيوتر',
        });
        return;
      }
      if (msg.cmd.kind === 'clipboard_set' && typeof msg.cmd.text === 'string') {
        proWatcher?.applyRemoteClipboard(msg.cmd.text);
      }
      void executeLocalPcCommand(msg.cmd, {
        inputBridge,
        getAllowedDirs: getAllowedPcDirs,
        getPrimaryReceiveDir,
        isFullAssistantControlEnabled: () => store.getAssistantFullControl(),
        onSyncDownloads: () => syncDesktopDownloadsCatalog(),
        onPreviewReady: (info) => emitToApp('phone:previewReady', info),
        onToggleJarvisHud: (visible) => (jarvisHud ? jarvisHud.toggle(visible) : false),
        onSetGuardState: (armed, captureOnActivity) => {
          proWatcher?.setGuardState(armed, captureOnActivity);
          jarvisHud?.setGuardArmed(armed);
        },
        onControlJisrApp: async (ctrl: Extract<PcQuickCommand, { kind: 'control_jisr_app' }>) => {
          return handleControlJisrApp(ctrl);
        },
        screenOverlay: screenOverlay ?? undefined,
      }).then((res) => {
        serverClient.sendWs({
          type: 'pc.command.result',
          reqId: msg.reqId,
          phoneId: msg.phoneId,
          ok: res.ok,
          data: res.data,
          error: res.error,
        });
      });
    }
  });

  ipcMain.handle('jisr:getState', () => buildAppState());
  ipcMain.handle('jisr:captureScreenFrame', async () => {
    try {
      const { desktopCapturer } = await import('electron');
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 960, height: 540 },
      });
      const primary = sources[0];
      if (!primary) return { ok: false, error: 'لم يتم العثور على شاشة' };
      const jpeg = primary.thumbnail.toJPEG(62);
      return { ok: true, mimeType: 'image/jpeg', data: jpeg.toString('base64') };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذّر التقاط الشاشة' };
    }
  });
  ipcMain.handle('jisr:setAutoLaunch', async (_e, enabled: boolean) => {
    await setAutoLaunchEnabled(Boolean(enabled));
    return buildAppState();
  });
  ipcMain.handle('jisr:setTheme', async (_e, theme: DesktopTheme) => {
    store.setTheme(isDesktopTheme(theme) ? theme : 'dark');
    return buildAppState();
  });
  ipcMain.handle('jisr:setAssistantFullControl', async (_e, enabled: boolean) => {
    store.setAssistantFullControl(Boolean(enabled));
    const st = await buildAppState();
    emitToApp('state:refresh', st);
    return st;
  });
  ipcMain.handle('jisr:acceptFirstRunConsent', async (_e, assistantFullControl: boolean) => {
    store.acceptFirstRunConsent(Boolean(assistantFullControl));
    const st = await buildAppState();
    emitToApp('state:refresh', st);
    return st;
  });
  ipcMain.handle('jisr:getAiStatus', async () => {
    return serverClient.authFetch('/api/ai/status');
  });
  ipcMain.handle('jisr:setAiKey', async (_e, apiKey: string) => {
    return serverClient.authFetch('/api/ai/key', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    });
  });
  ipcMain.handle('jisr:confirmAssistantAction', async (_e, token: string, approve: boolean) => {
    return serverClient.authFetch('/api/assistant/confirm', {
      method: 'POST',
      body: JSON.stringify({ token, approve }),
    });
  });
  ipcMain.handle('jisr:getLiveVoiceConfig', async () => {
    const { token, desktopId } = await serverClient.ensureRegistered();
    const base = store.getServerUrl();
    return {
      wsUrl: base.replace(/^http/i, 'ws') + '/ws/live',
      serverBase: base,
      token,
      desktopId,
    };
  });
  ipcMain.on('jisr:reportVoiceState', (_e, st: { phase: string; activeTool?: string | null; caption?: string; wakeEnabled: boolean }) => {
    if (st && typeof st.phase === 'string') {
      updateVoiceHud(st);
    }
  });
  ipcMain.handle('jisr:setWinDownloadsConfig', async (_e, enabled: boolean, customDir?: string | null) => {
    store.setWinDownloadsConfig(Boolean(enabled), customDir);
    await syncDesktopDownloadsCatalog().catch(() => {});
    const st = await buildAppState();
    emitToApp('state:refresh', st);
    return st;
  });
  ipcMain.handle('jisr:getDownloads', async () => {
    if (store.getPairings().length === 0) {
      return { items: [], syncedAt: null, offline: false };
    }
    try {
      await syncDesktopDownloadsCatalog().catch(() => {});
      const data = await serverClient.authFetch<{ items: DownloadCatalogItem[]; syncedAt: string }>('/api/downloads');
      store.setCachedDownloads(data.items, data.syncedAt);
      return { items: data.items, syncedAt: data.syncedAt, offline: false };
    } catch {
      const cached = store.getCachedDownloads();
      return { items: cached.items, syncedAt: cached.syncedAt, offline: true };
    }
  });
  ipcMain.handle('jisr:syncDownloadsNow', async () => {
    await syncDesktopDownloadsCatalog();
    const data = await serverClient.authFetch<{ items: DownloadCatalogItem[]; syncedAt: string }>('/api/downloads');
    store.setCachedDownloads(data.items, data.syncedAt);
    return { items: data.items, syncedAt: data.syncedAt, offline: false };
  });
  // Ask the phone holding a catalog file to send it here (to Downloads, or as a temp preview copy).
  ipcMain.handle('jisr:pullPhoneFile', async (_e, downloadId: string, preview: boolean) => {
    try {
      await serverClient.authFetch(`/api/downloads/${encodeURIComponent(String(downloadId))}/pull-to-pc`, {
        method: 'POST',
        body: JSON.stringify({ preview: Boolean(preview) }),
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'تعذّر طلب الملف من الجوال' };
    }
  });
  ipcMain.handle('jisr:readPreviewFile', async (_e, filePath: string) => {
    const real = resolvePreviewPath(filePath);
    if (!real) throw new Error('ملف المعاينة غير موجود');
    return fs.promises.readFile(real);
  });
  ipcMain.handle('jisr:savePreviewFile', async (_e, filePath: string) => {
    const real = resolvePreviewPath(filePath);
    if (!real) return { ok: false, error: 'ملف المعاينة غير موجود' };
    const destDir = getPrimaryReceiveDir();
    fs.mkdirSync(destDir, { recursive: true });
    const savedName = makeKeepBothFilename(path.basename(real), (c) => fs.existsSync(path.join(destDir, c)));
    const savedPath = path.join(destDir, savedName);
    await fs.promises.copyFile(real, savedPath);
    await fs.promises.unlink(real).catch(() => {});
    const sha256 = await hashFileSha256(savedPath);
    await syncDesktopDownloadsCatalog({ savedPath, savedName, sha256 }).catch(() => {});
    return { ok: true, savedPath };
  });
  ipcMain.handle('jisr:discardPreviewFile', async (_e, filePath: string) => {
    const real = resolvePreviewPath(filePath);
    if (real) await fs.promises.unlink(real).catch(() => {});
    return { ok: true };
  });
  ipcMain.handle('jisr:openLocalFile', async (_e, filePath: string) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('الملف غير موجود على هذا الكمبيوتر');
    }
    if (process.env.JISR_SKIP_SHELL_OPEN !== '1') {
      await shell.openPath(filePath);
    }
    return { ok: true };
  });
  ipcMain.handle('jisr:getTasks', async () => {
    if (store.getPairings().length === 0) return { tasks: [] };
    const res = await serverClient.authFetch<{ tasks: unknown[] }>('/api/tasks');
    return { tasks: Array.isArray(res.tasks) ? res.tasks : [] };
  });
  ipcMain.handle(
    'jisr:createQuickTask',
    async (_e, input: { title: string; date: string; startTime?: string | null }) => {
      const nowIso = new Date().toISOString();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
      const task = {
        id: crypto.randomUUID(),
        accountId: '',
        title: input.title.trim(),
        notes: '',
        kind: input.startTime ? 'appointment' : 'flexible',
        date: input.date,
        startTime: input.startTime || null,
        tz,
        durationMin: 30,
        priority: 1,
        status: 'todo',
        rrule: null,
        seriesId: null,
        originalDate: null,
        exdates: [],
        reminder: { type: 'none', offsetMin: 15 },
        version: 1,
        seq: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      await serverClient.authFetch('/api/sync', {
        method: 'POST',
        body: JSON.stringify({
          since: 0,
          mutations: [{ mutationId: crypto.randomUUID(), op: 'upsert', task }],
        }),
      });
      return { ok: true };
    }
  );
  ipcMain.handle('jisr:getAssistantMessages', async () => {
    if (store.getPairings().length === 0) return { messages: [] };
    return serverClient.authFetch('/api/assistant/messages');
  });
  ipcMain.handle('jisr:sendAssistantMessage', async (_e, text: string) => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
    return serverClient.authFetch('/api/assistant/message', {
      method: 'POST',
      body: JSON.stringify({ text, tz, now: new Date().toISOString() }),
    });
  });
  ipcMain.handle('jisr:getUpdateStatus', () => updaterCtrl?.getState() ?? { version: app.getVersion(), phase: 'idle', message: '' });
  ipcMain.handle('jisr:checkForUpdates', () => updaterCtrl?.checkNow());
  ipcMain.handle('jisr:installUpdateNow', () => {
    isQuitting = true;
    return updaterCtrl?.quitAndInstall() ?? false;
  });

  ipcMain.handle('jisr:getTailscaleStatus', () => tailscaleMonitor?.getStatus() ?? null);
  ipcMain.handle('jisr:refreshTailscale', () => tailscaleMonitor?.refresh() ?? null);
  ipcMain.handle('jisr:installTailscale', async () => {
    const confirm = await dialog.showMessageBox(mainWin!, {
      type: 'question',
      buttons: ['تثبيت الآن', 'إلغاء'],
      defaultId: 0,
      cancelId: 1,
      title: 'تثبيت Tailscale الرسمي',
      message: 'سيتم تنزيل مثبّت Tailscale الرسمي من pkgs.tailscale.com وتشغيله بصلاحيات المسؤول (UAC). هل تريد المتابعة؟',
    });
    if (confirm.response !== 0) {
      return { ok: false, canceled: true };
    }
    tailscaleMonitor?.setTransient('installing', 'جارٍ تنزيل وتثبيت Tailscale الرسمي…');
    const res = await installTailscaleOfficial((msg) => {
      tailscaleMonitor?.setTransient('installing', msg);
    });
    const refreshed = await tailscaleMonitor?.refresh();
    return { ...res, status: refreshed };
  });
  ipcMain.handle('jisr:loginTailscale', async () => {
    tailscaleMonitor?.setTransient('logging_in', 'تم فتح صفحة تسجيل الدخول في المتصفح — أكمل الدخول ثم انتظر الاتصال…');
    const res = await startTailscaleLogin();
    setTimeout(() => void tailscaleMonitor?.refresh(), 4000);
    return res;
  });

  ipcMain.handle('jisr:getLocalAiStatus', async (_e, model?: string) => {
    return detectLocalAiStatus(store.getServerUrl(), model || 'gemma4:e2b');
  });
  ipcMain.handle('jisr:installLocalGemma4', async (_e, model?: string) => {
    const targetModel = (model || 'gemma4:e2b').trim();
    const cur = await detectLocalAiStatus(store.getServerUrl(), targetModel);
    if (!cur.ollamaInstalled || !cur.models.includes(targetModel)) {
      const confirm = await dialog.showMessageBox(mainWin!, {
        type: 'question',
        buttons: ['تثبيت وربط الآن', 'إلغاء'],
        defaultId: 0,
        cancelId: 1,
        title: 'تثبيت وربط Gemma 4 محليًا',
        message: `سيتم تثبيت محرك Ollama (إن لم يكن مثبّتًا) وتحميل نموذج ${targetModel} محليًا (~4.6 GB) وربطه مباشرة بتطبيق جسر. هل تريد المتابعة؟`,
      });
      if (confirm.response !== 0) {
        return { ...cur, canceled: true };
      }
    }
    return installAndConnectGemma4(store.getServerUrl(), targetModel, (st) => {
      emitToApp('localAi:status', st);
    });
  });
  ipcMain.handle('jisr:connectLocalGemma4', async (_e, provider: 'ollama' | 'gemini', model?: string) => {
    const targetModel = (model || 'gemma4:e2b').trim();
    const res = await connectLocalAiToJisrServer(store.getServerUrl(), provider, targetModel);
    const st = await detectLocalAiStatus(store.getServerUrl(), targetModel);
    emitToApp('localAi:status', st);
    return { ...res, status: st };
  });

  ipcMain.handle('jisr:setServerUrl', async (_e, url: string) => {
    store.setServerUrl(url);
    return buildAppState();
  });
  ipcMain.handle('jisr:createPairing', () => openNewPairing());
  ipcMain.handle('jisr:decidePairing', async (_e, pairingId: string, approve: boolean, perms) => {
    const res = await serverClient.decidePairing(pairingId, approve, perms);
    currentPairing = null;
    if (pairingPollTimer) {
      clearInterval(pairingPollTimer);
      pairingPollTimer = null;
    }
    emitToApp('state:refresh', await buildAppState());
    return res;
  });
  ipcMain.handle('jisr:updatePermissions', async (_e, pairingId: string, perms) => {
    const res = await serverClient.updatePairingPermissions(pairingId, perms);
    emitToApp('state:refresh', await buildAppState());
    return res;
  });
  ipcMain.handle('jisr:revokePairing', async (_e, pairingId: string) => {
    const cur = sessionManager.getActiveSession();
    if (cur) {
      const p = store.getPairings().find((x) => x.pairingId === pairingId);
      if (p && cur.phoneId === p.phoneId) {
        await stopActiveSession('تم إلغاء اقتران هذا الجوال');
      }
    }
    await serverClient.revokePairing(pairingId);
    emitToApp('state:refresh', await buildAppState());
    return { ok: true };
  });
  ipcMain.handle('jisr:stopActiveSession', async () => {
    await stopActiveSession();
    return { ok: true };
  });
  ipcMain.handle('jisr:respondSessionRequest', async (_e, sessionId: string, accept: boolean) => {
    const reqInfo = pendingSessionRequests.get(sessionId);
    pendingSessionRequests.delete(sessionId);
    if (!accept) {
      serverClient.sendWs({ type: 'session.reject', sessionId, reason: 'رفض المستخدم الطلب على الكمبيوتر' });
      emitToApp('state:refresh', await buildAppState());
      return { ok: true };
    }
    if (reqInfo) {
      await activateSession(reqInfo);
    }
    return { ok: true };
  });

  // Shared folders & PC -> Phone push
  ipcMain.handle('jisr:pickAndAddFolder', async () => {
    const res = await dialog.showOpenDialog(mainWin!, { properties: ['openDirectory'] });
    if (res.canceled || res.filePaths.length === 0) return buildAppState();
    const dir = res.filePaths[0];
    const current = store.getSharedFolders();
    current.push({
      id: crypto.randomUUID(),
      label: path.basename(dir) || dir,
      path: dir,
      allowReceive: true,
      allowBrowse: true,
    });
    store.setSharedFolders(current);
    const next = await buildAppState();
    emitToApp('state:refresh', next);
    return next;
  });
  ipcMain.handle('jisr:updateSharedFolders', async (_e, folders: SharedFolderConfig[]) => {
    store.setSharedFolders(folders);
    const next = await buildAppState();
    emitToApp('state:refresh', next);
    return next;
  });
  ipcMain.handle('jisr:pickAndSendFiles', async (_e, phoneId: string) => {
    const res = await dialog.showOpenDialog(mainWin!, { properties: ['openFile', 'multiSelections'] });
    if (res.canceled || res.filePaths.length === 0) return { queued: 0 };
    return queuePushFiles(phoneId, res.filePaths);
  });
  ipcMain.handle('jisr:pushFilesToPhone', (_e, phoneId: string, filePaths: string[]) => {
    return queuePushFiles(phoneId, filePaths);
  });

  // RTC Host IPC handlers
  ipcMain.handle('jisr:rtcSendOffer', (_e, sessionId: string, targetDeviceId: string, sdp: string) => {
    const fpSig = sessionManager.signOfferFingerprint(sessionId, sdp);
    serverClient.sendWs({ type: 'rtc.offer', sessionId, targetDeviceId, sdp, fpSig });
  });
  ipcMain.handle('jisr:rtcSendIce', (_e, sessionId: string, targetDeviceId: string, candidate: unknown) => {
    serverClient.sendWs({ type: 'rtc.ice', sessionId, targetDeviceId, candidate });
  });
  ipcMain.handle('jisr:rtcReportError', async (_e, sessionId: string, reason: string) => {
    const cur = sessionManager.getActiveSession();
    if (cur && cur.sessionId === sessionId) {
      await stopActiveSession(reason || 'تعذر بدء بث شاشة الكمبيوتر');
    }
  });
  ipcMain.handle('jisr:rtcInjectInput', (_e, msg) => sessionManager.handleInjectInput(msg));
  ipcMain.handle('jisr:rtcProbeFlip', (_e, monitorId: string, color: 'black' | 'white') => {
    sessionManager.showOrFlipProbe(monitorId, color);
  });
  ipcMain.handle('jisr:rtcProbeStop', () => {
    sessionManager.hideProbe();
  });

  // File DataChannel IPC handlers
  ipcMain.handle('jisr:filesHandleControl', async (_e, msg: FileControlMessage) => {
    if (msg.t === 'roots_req') {
      return fileService.getRootsMessage(msg.reqId);
    }
    if (msg.t === 'list_req') {
      return fileService.listFolder(msg.reqId, msg.folderId, msg.relPath);
    }
    if (msg.t === 'download_req') {
      const prep = fileService.prepareDownloadFromBrowse(msg.folderId, msg.relPath, msg.transferId);
      if (!prep.ok) {
        return { t: 'reject', transferId: msg.transferId, reason: prep.error } satisfies FileControlMessage;
      }
      return prep.offer;
    }
    if (msg.t === 'offer') {
      return fileService.handleIncomingOffer(msg);
    }
    if (msg.t === 'conflict_choice') {
      return fileService.handleConflictChoice(msg.transferId, msg.choice);
    }
    if (msg.t === 'complete') {
      const verifiedMsg = await fileService.finalizeReceive(msg.transferId, msg.sha256);
      if (verifiedMsg.t === 'verified' && verifiedMsg.savedPath) {
        void syncDesktopDownloadsCatalog({
          savedPath: verifiedMsg.savedPath,
          savedName: verifiedMsg.savedName,
          sha256: msg.sha256,
        }).catch(() => {});
      }
      return verifiedMsg;
    }
    if (msg.t === 'cancel') {
      fileService.cancelReceive(msg.transferId);
      fileService.finishSend(msg.transferId);
      return null;
    }
    return null;
  });
  ipcMain.handle('jisr:filesWriteChunk', (_e, transferId: string, offset: number, data: Uint8Array) => {
    return fileService.writeReceiveChunk(transferId, offset, data);
  });
  ipcMain.handle('jisr:filesReadChunk', (_e, transferId: string, offset: number, length: number) => {
    return fileService.readSendChunk(transferId, offset, length);
  });
  ipcMain.handle('jisr:filesGetSendSha256', (_e, transferId: string) => {
    return fileService.getSendSha256(transferId);
  });
  ipcMain.handle('jisr:filesFinishSend', (_e, transferId: string) => {
    fileService.finishSend(transferId);
  });
  ipcMain.handle('jisr:filesChannelReady', () => {
    const cur = sessionManager.getActiveSession();
    if (!cur) return [];
    const offers = pendingPushOffersByPhone.get(cur.phoneId) ?? [];
    pendingPushOffersByPhone.delete(cur.phoneId);
    return offers;
  });

  createMainWindow();
  screen.on('display-metrics-changed', () => {
    if (voiceHudWin && !voiceHudWin.isDestroyed()) {
      positionVoiceHudTopRight(voiceHudWin);
    }
    jarvisHud?.reposition();
  });
  if (isBackgroundStart) {
    setTimeout(() => updateVoiceHud(lastVoiceHudState), 800);
  }
  await serverClient.connectWs();
  proWatcher = new DesktopProWatcher(
    serverClient,
    () => getAllowedPcDirs(),
    () => store.getPairings().length > 0
  );
  screenOverlay = new JarvisScreenOverlay();
  proWatcher.start();
  jarvisHud = new JarvisOverlayHud(
    serverClient,
    (slug) => {
      void serverClient
        .authFetch(`/api/scenes/${encodeURIComponent(slug)}/run`, {
          method: 'POST',
          body: '{}',
        })
        .catch(() => {});
    },
    store.getHudLayout().jarvisHud,
    (patch) => {
      store.updateHudPlacement('jarvisHud', patch);
    }
  );
  setTimeout(() => sessionManager?.prewarmRtcHost(), 1500);
});

/** Only files directly inside the temp preview folder may be read, saved or discarded through IPC. */
function resolvePreviewPath(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath) return null;
  const resolved = path.resolve(filePath);
  if (path.dirname(resolved) !== path.resolve(PREVIEW_DIR) || !fs.existsSync(resolved)) return null;
  return resolved;
}

function isDesktopTheme(t: unknown): t is DesktopTheme {
  return t === 'dark' || t === 'light' || t === 'najdi' || t === 'gazelle';
}

async function handleControlJisrApp(
  cmd: Extract<PcQuickCommand, { kind: 'control_jisr_app' }>
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  // 1. Reset all HUD positions & opacity back to default top-right
  if (cmd.action === 'reset_layout') {
    const layout = store.resetHudLayout();
    jarvisHud?.applyPlacement(layout.jarvisHud);
    updateVoiceHud(lastVoiceHudState);
    return { ok: true, data: { action: 'reset_layout', layout } };
  }

  // 2. App-level settings (theme, wake word)
  if (cmd.action === 'set_theme' && isDesktopTheme(cmd.theme)) {
    store.setTheme(cmd.theme);
    emitToApp('state:refresh', await buildAppState());
    return { ok: true, data: { theme: cmd.theme } };
  }
  if (cmd.action === 'set_wake_word' && typeof cmd.wakeEnabled === 'boolean') {
    emitToApp('voice:toggleWake', { enabled: cmd.wakeEnabled });
    return { ok: true, data: { wakeEnabled: cmd.wakeEnabled } };
  }

  // 3. Floating Voice Pill ("النقطة العائمة / شارة الاستماع")
  if (cmd.target === 'voice_pill') {
    if (cmd.action === 'hide') {
      store.updateHudPlacement('voicePill', { hiddenByUser: true, forceVisible: false });
      updateVoiceHud(lastVoiceHudState);
      return { ok: true, data: { target: 'voice_pill', visible: false } };
    }
    if (cmd.action === 'show' || cmd.action === 'toggle') {
      const cur = store.getHudLayout().voicePill;
      const nextShow = cmd.action === 'show' ? true : Boolean(cur.hiddenByUser || !voiceHudWin?.isVisible());
      store.updateHudPlacement('voicePill', { hiddenByUser: !nextShow, forceVisible: nextShow });
      updateVoiceHud(lastVoiceHudState);
      return { ok: true, data: { target: 'voice_pill', visible: nextShow } };
    }
    if (cmd.action === 'set_opacity' && typeof cmd.opacity === 'number') {
      const op = Math.max(0.25, Math.min(1, cmd.opacity > 1 ? cmd.opacity / 100 : cmd.opacity));
      const layout = store.updateHudPlacement('voicePill', { opacity: op });
      updateVoiceHud(lastVoiceHudState);
      return { ok: true, data: { target: 'voice_pill', opacity: layout.voicePill.opacity } };
    }
    if (cmd.action === 'move') {
      const hasXY = typeof cmd.x === 'number' && typeof cmd.y === 'number';
      const layout = store.updateHudPlacement('voicePill', {
        ...(cmd.position ? { position: cmd.position } : {}),
        x: hasXY ? cmd.x! : null,
        y: hasXY ? cmd.y! : null,
        ...(typeof cmd.monitor === 'number' ? { monitor: cmd.monitor } : {}),
        hiddenByUser: false,
        forceVisible: true,
      });
      updateVoiceHud(lastVoiceHudState);
      return { ok: true, data: { target: 'voice_pill', placement: layout.voicePill } };
    }
  }

  // 4. Transparent Jisr Overlay HUD ("لوحة جسر")
  if (cmd.target === 'jarvis_hud') {
    if (cmd.action === 'hide') {
      jarvisHud?.hide();
      return { ok: true, data: { target: 'jarvis_hud', visible: false } };
    }
    if (cmd.action === 'show') {
      jarvisHud?.show();
      return { ok: true, data: { target: 'jarvis_hud', visible: true } };
    }
    if (cmd.action === 'toggle') {
      const visible = jarvisHud ? jarvisHud.toggle() : false;
      return { ok: true, data: { target: 'jarvis_hud', visible } };
    }
    if (cmd.action === 'set_opacity' && typeof cmd.opacity === 'number') {
      const op = Math.max(0.25, Math.min(1, cmd.opacity > 1 ? cmd.opacity / 100 : cmd.opacity));
      const layout = store.updateHudPlacement('jarvisHud', { opacity: op });
      jarvisHud?.applyPlacement(layout.jarvisHud);
      return { ok: true, data: { target: 'jarvis_hud', opacity: op } };
    }
    if (cmd.action === 'set_always_on_top' && typeof cmd.alwaysOnTop === 'boolean') {
      const layout = store.updateHudPlacement('jarvisHud', { alwaysOnTop: cmd.alwaysOnTop });
      jarvisHud?.applyPlacement(layout.jarvisHud);
      return { ok: true, data: { target: 'jarvis_hud', alwaysOnTop: cmd.alwaysOnTop } };
    }
    if (cmd.action === 'set_hud_title' && typeof cmd.title === 'string' && cmd.title.trim()) {
      const cleanTitle = cmd.title.trim().slice(0, 40);
      const layout = store.updateHudPlacement('jarvisHud', { title: cleanTitle });
      jarvisHud?.applyPlacement(layout.jarvisHud);
      jarvisHud?.show();
      return { ok: true, data: { target: 'jarvis_hud', title: cleanTitle } };
    }
    if (cmd.action === 'set_hud_buttons' && Array.isArray(cmd.buttons) && cmd.buttons.length > 0) {
      const aliasMap: Record<string, string> = {
        شغل: 'work',
        'وضع الشغل': 'work',
        عمل: 'work',
        لعب: 'gaming',
        'وضع اللعب': 'gaming',
        حماية: 'away',
        'حماية وقفل': 'away',
        خروج: 'away',
        'وضع الخروج': 'away',
        نوم: 'sleep',
        'وضع النوم': 'sleep',
      };
      const normalized = Array.from(
        new Set(
          cmd.buttons
            .map((b) => {
              const raw = String(b).trim();
              return aliasMap[raw] || aliasMap[raw.toLowerCase()] || raw.toLowerCase();
            })
            .filter(Boolean)
        )
      ).slice(0, 6);
      const layout = store.updateHudPlacement('jarvisHud', { buttons: normalized });
      jarvisHud?.applyPlacement(layout.jarvisHud);
      jarvisHud?.show();
      return { ok: true, data: { target: 'jarvis_hud', buttons: normalized } };
    }
    if (cmd.action === 'move') {
      const hasXY = typeof cmd.x === 'number' && typeof cmd.y === 'number';
      const layout = store.updateHudPlacement('jarvisHud', {
        ...(cmd.position ? { position: cmd.position } : {}),
        x: hasXY ? cmd.x! : null,
        y: hasXY ? cmd.y! : null,
        ...(typeof cmd.monitor === 'number' ? { monitor: cmd.monitor } : {}),
      });
      jarvisHud?.applyPlacement(layout.jarvisHud);
      jarvisHud?.show();
      return { ok: true, data: { target: 'jarvis_hud', placement: layout.jarvisHud } };
    }
  }

  // 5. Main Jisr Desktop Window ("نافذة تطبيق جسر")
  if (cmd.target === 'main_window') {
    if (!mainWin || mainWin.isDestroyed()) createMainWindow();
    if (!mainWin) return { ok: false, error: 'تعذّر فتح نافذة جسر' };
    if (cmd.action === 'show' || cmd.action === 'focus') {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
      return { ok: true, data: { target: 'main_window', visible: true } };
    }
    if (cmd.action === 'hide') {
      mainWin.hide();
      return { ok: true, data: { target: 'main_window', visible: false } };
    }
    if (cmd.action === 'minimize') {
      mainWin.minimize();
      return { ok: true, data: { target: 'main_window', minimized: true } };
    }
    if (cmd.action === 'maximize') {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.maximize();
      return { ok: true, data: { target: 'main_window', maximized: true } };
    }
    if (cmd.action === 'set_always_on_top' && typeof cmd.alwaysOnTop === 'boolean') {
      mainWin.setAlwaysOnTop(cmd.alwaysOnTop);
      return { ok: true, data: { target: 'main_window', alwaysOnTop: cmd.alwaysOnTop } };
    }
    if (cmd.action === 'move') {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      const [w, h] = mainWin.getSize();
      const { x, y } = computeAnchoredWindowCoords(w, h, {
        position: cmd.position || 'center',
        x: typeof cmd.x === 'number' ? cmd.x : null,
        y: typeof cmd.y === 'number' ? cmd.y : null,
        monitor: cmd.monitor || 1,
      });
      mainWin.setPosition(x, y, true);
      return { ok: true, data: { target: 'main_window', x, y, monitor: cmd.monitor || 1 } };
    }
  }

  return { ok: false, error: `إجراء غير مدعوم (${cmd.target}/${cmd.action})` };
}

app.on('before-quit', () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  proWatcher?.stop();
  warmPsWorker.dispose();
  proWatcher = null;
  jarvisHud?.dispose();
  jarvisHud = null;
  screenOverlay?.dispose();
  screenOverlay = null;
  if (voiceHudWin && !voiceHudWin.isDestroyed()) {
    voiceHudWin.close();
    voiceHudWin = null;
  }
  fileService?.dispose();
  sessionManager?.dispose();
  updaterCtrl?.dispose();
  updaterCtrl = null;
  tailscaleMonitor?.dispose();
  tailscaleMonitor = null;
  serverClient?.dispose();
  inputBridge?.dispose();
  embeddedServer?.stop();
  embeddedServer = null;
});
