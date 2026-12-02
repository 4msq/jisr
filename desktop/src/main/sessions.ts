import { BrowserWindow, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractDtlsFingerprint,
  normalizedToPhysical,
  type ControlDataChannelMessage,
  type InputDataChannelMessage,
  type WsServerMessage,
} from '@jisr/shared';
import type { DesktopStateStore } from './state.js';
import type { InputBridge } from './inputBridge.js';
import { discoverMonitors, type MatchedMonitor } from './displays.js';
import type { ServerClient } from './serverClient.js';

export interface ActiveSessionInfo {
  sessionId: string;
  phoneId: string;
  phoneName: string;
  purpose: 'desktop' | 'files';
}

export class SessionManager {
  private rtcWin: BrowserWindow | null = null;
  private probeWin: BrowserWindow | null = null;
  private activeSession: ActiveSessionInfo | null = null;
  private currentMonitors: MatchedMonitor[] = [];
  private statePollTimer: NodeJS.Timeout | null = null;
  private lastProtectedKey = '';

  constructor(
    private store: DesktopStateStore,
    private inputBridge: InputBridge,
    private serverClient: ServerClient,
    private getRendererUrl: (page: 'app' | 'rtc-host' | 'indicator' | 'test-target') => string,
    private onSessionEndedExternal: (reason: string) => void
  ) {}

  getActiveSession(): ActiveSessionInfo | null {
    return this.activeSession;
  }

  sendToRtcHost(cmd: string, payload: unknown) {
    if (this.rtcWin && !this.rtcWin.isDestroyed()) {
      this.rtcWin.webContents.send('jisr:rtc', cmd, payload);
    }
  }

  async refreshMonitors(): Promise<MatchedMonitor[]> {
    const mons = (await discoverMonitors(this.inputBridge)).slice(0, 2);
    this.currentMonitors = mons;
    if (this.activeSession && this.activeSession.purpose === 'desktop' && this.rtcWin && !this.rtcWin.isDestroyed()) {
      this.rtcWin.webContents.send('jisr:rtc', 'control_send', {
        t: 'monitors',
        items: mons,
      } satisfies ControlDataChannelMessage);
    }
    return mons;
  }

  private rtcWinReadyPromise: Promise<BrowserWindow> | null = null;

  prewarmRtcHost() {
    void this.ensureRtcHostWindow().catch(() => {});
  }

  private ensureRtcHostWindow(): Promise<BrowserWindow> {
    if (this.rtcWin && !this.rtcWin.isDestroyed() && !this.rtcWin.webContents.isLoading()) {
      return Promise.resolve(this.rtcWin);
    }
    if (this.rtcWinReadyPromise && this.rtcWin && !this.rtcWin.isDestroyed()) {
      return this.rtcWinReadyPromise;
    }
    const p = new Promise<BrowserWindow>((resolve) => {
      const win = new BrowserWindow({
        show: false,
        width: 400,
        height: 300,
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      this.rtcWin = win;
      win.on('closed', () => {
        if (this.rtcWin === win) {
          this.rtcWin = null;
          this.rtcWinReadyPromise = null;
        }
      });
      win.webContents.once('did-finish-load', () => resolve(win));
      void win.loadURL(this.getRendererUrl('rtc-host'));
    });
    this.rtcWinReadyPromise = p;
    return p;
  }

  async startSession(info: ActiveSessionInfo): Promise<void> {
    await this.stopSession(false, 'استبدال بجلسة جديدة');
    this.activeSession = info;
    this.lastProtectedKey = '';

    const icePromise = Promise.race([
      this.serverClient.getIceServers().then((res) => (res.iceServers?.length ? res.iceServers : null)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]).catch(() => null);

    const [resolvedIce, monitors, rtcWin] = await Promise.all([
      icePromise,
      discoverMonitors(this.inputBridge).then((m) => m.slice(0, 2)),
      this.ensureRtcHostWindow(),
    ]);

    const iceServers: unknown[] = resolvedIce ?? [{ urls: 'stun:stun.l.google.com:19302' }];
    this.currentMonitors = monitors;

    if (!this.activeSession || this.activeSession.sessionId !== info.sessionId) {
      return;
    }

    rtcWin.webContents.send('jisr:rtc', 'start', {
      sessionId: info.sessionId,
      phoneId: info.phoneId,
      purpose: info.purpose,
      iceServers,
      monitors: this.currentMonitors,
    });

    if (info.purpose === 'desktop') {
      this.statePollTimer = setInterval(async () => {
        if (!this.activeSession || !this.rtcWin || this.rtcWin.isDestroyed()) return;
        try {
          const st = await this.inputBridge.desktopState();
          const key = `${st.secureDesktop}|${st.foregroundElevated}|${st.desktopName}`;
          if (key !== this.lastProtectedKey) {
            this.lastProtectedKey = key;
            this.rtcWin.webContents.send('jisr:rtc', 'control_send', {
              t: 'protected',
              secureDesktop: st.secureDesktop,
              foregroundElevated: st.foregroundElevated,
              selfElevated: st.selfElevated,
              desktopName: st.desktopName,
            } satisfies ControlDataChannelMessage);
          }
        } catch {
          // ignore
        }
      }, 1000);
    }
  }

  async stopSession(notifyPeer = true, reason = 'انتهت الجلسة'): Promise<void> {
    if (this.statePollTimer) {
      clearInterval(this.statePollTimer);
      this.statePollTimer = null;
    }
    this.hideProbe();
    const prev = this.activeSession;
    this.activeSession = null;

    if (this.rtcWin && !this.rtcWin.isDestroyed()) {
      this.rtcWin.webContents.send('jisr:rtc', 'stop', { reason });
    }
    if (notifyPeer && prev) {
      this.serverClient.sendWs({ type: 'session.end', sessionId: prev.sessionId, reason });
    }
  }

  handleSignalingMessage(msg: WsServerMessage) {
    if (!this.activeSession || !this.rtcWin || this.rtcWin.isDestroyed()) return;
    if (msg.type === 'rtc.answer' && msg.sessionId === this.activeSession.sessionId) {
      const fp = extractDtlsFingerprint(msg.sdp);
      const valid = this.store.verifyPhoneSignature(
        msg.fromDeviceId,
        `${msg.sessionId}|${fp}`,
        msg.fpSig
      );
      if (!valid) {
        void this.stopSession(true, 'فشل التحقق من توقيع بصمة التشفير');
        this.onSessionEndedExternal('فشل التحقق من توقيع بصمة التشفير');
        return;
      }
      this.rtcWin.webContents.send('jisr:rtc', 'answer', { sdp: msg.sdp });
    } else if (msg.type === 'rtc.ice' && msg.sessionId === this.activeSession.sessionId) {
      this.rtcWin.webContents.send('jisr:rtc', 'ice', { candidate: msg.candidate });
    }
  }

  signOfferFingerprint(sessionId: string, sdp: string): string {
    const fp = extractDtlsFingerprint(sdp);
    return this.store.signMessage(`${sessionId}|${fp}`);
  }

  async handleInjectInput(
    msg: InputDataChannelMessage | ControlDataChannelMessage
  ): Promise<{ ok: boolean; denied?: boolean }> {
    if (!this.activeSession) return { ok: false };
    const pairing = this.store.getPairings().find((p) => p.phoneId === this.activeSession!.phoneId);
    if (!pairing || !pairing.permissions.control) {
      return { ok: false, denied: true };
    }

    const resolveMonitorPt = (monitorId: string, u: number, v: number) => {
      const mon =
        this.currentMonitors.find((m) => m.id === monitorId) ?? this.currentMonitors[0];
      if (!mon) return null;
      return normalizedToPhysical(u, v, {
        left: mon.left,
        top: mon.top,
        width: mon.width,
        height: mon.height,
      });
    };

    const tracePath = process.env.JISR_INPUT_TRACE_LOG;
    let pt: { x: number; y: number } | null = null;
    let helperOk = true;
    let helperError: string | undefined;

    try {
      if (msg.t === 'move') {
        pt = resolveMonitorPt(msg.monitorId, msg.u, msg.v);
        if (pt) await this.inputBridge.move(pt.x, pt.y);
      } else if (msg.t === 'button') {
        pt = resolveMonitorPt(msg.monitorId, msg.u, msg.v);
        if (pt) await this.inputBridge.button(pt.x, pt.y, msg.btn, msg.action);
      } else if (msg.t === 'wheel') {
        pt = resolveMonitorPt(msg.monitorId, msg.u, msg.v);
        if (pt) await this.inputBridge.wheel(pt.x, pt.y, msg.dx, msg.dy);
      } else if (msg.t === 'key') {
        await this.inputBridge.key(msg.vk, msg.action);
      } else if (msg.t === 'text') {
        await this.inputBridge.text(msg.s);
      }
    } catch (err) {
      helperOk = false;
      helperError = err instanceof Error ? err.message : String(err);
    }

    if (msg.t === 'move' || msg.t === 'button' || msg.t === 'wheel' || msg.t === 'key' || msg.t === 'text') {
      this.sendToRtcHost('input_activity', { ts: Date.now() });
    }
    if (tracePath && (msg.t === 'move' || msg.t === 'button' || msg.t === 'wheel' || msg.t === 'key' || msg.t === 'text')) {
      try {
        const entry = {
          ts: Date.now(),
          t: msg.t,
          monitorId: 'monitorId' in msg ? msg.monitorId : undefined,
          u: 'u' in msg ? msg.u : undefined,
          v: 'v' in msg ? msg.v : undefined,
          x: pt?.x,
          y: pt?.y,
          btn: 'btn' in msg ? msg.btn : undefined,
          action: 'action' in msg ? msg.action : undefined,
          vk: 'vk' in msg ? msg.vk : undefined,
          s: 's' in msg ? msg.s : undefined,
          helperOk,
          helperError,
        };
        fs.appendFileSync(tracePath, JSON.stringify(entry) + '\n', 'utf8');
      } catch {
        // ignore trace write failure
      }
    }

    return { ok: helperOk };
  }

  showOrFlipProbe(monitorId: string, color: 'black' | 'white') {
    const mon = this.currentMonitors.find((m) => m.id === monitorId) ?? this.currentMonitors[0];
    if (!mon) return;
    const dipPt = screen.screenToDipPoint({ x: mon.left + 20, y: mon.top + 20 });

    if (!this.probeWin || this.probeWin.isDestroyed()) {
      this.probeWin = new BrowserWindow({
        x: dipPt.x,
        y: dipPt.y,
        width: 44,
        height: 44,
        frame: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        backgroundColor: color === 'white' ? '#ffffff' : '#000000',
      });
      this.probeWin.setIgnoreMouseEvents(true);
      void this.probeWin.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(
          '<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:#000"></body></html>'
        )}`
      );
    } else {
      this.probeWin.setPosition(dipPt.x, dipPt.y);
      void this.probeWin.webContents.executeJavaScript(
        `document.body.style.background='${color === 'white' ? '#ffffff' : '#000000'}'`
      );
    }
  }

  hideProbe() {
    if (this.probeWin && !this.probeWin.isDestroyed()) {
      this.probeWin.close();
      this.probeWin = null;
    }
  }

  dispose() {
    void this.stopSession(false);
    if (this.rtcWin && !this.rtcWin.isDestroyed()) {
      this.rtcWin.close();
      this.rtcWin = null;
    }
  }
}
