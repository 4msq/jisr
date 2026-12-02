import type { ControlDataChannelMessage, MonitorInfo, PairedDeviceDto } from '@jisr/shared';
import { fileTransferEngine } from '../transfer/engine';
import { PhoneRtcSession, type ConnectionStatsSnapshot, type SessionPhase } from './session';

export interface RtcManagerSnapshot {
  desktopId: string | null;
  purpose: 'desktop' | 'files' | null;
  phase: SessionPhase;
  phaseReason: string;
  monitors: MonitorInfo[];
  streams: Map<string, MediaStream>;
  stats: ConnectionStatsSnapshot | null;
  protectedState: {
    secureDesktop: boolean;
    foregroundElevated: boolean;
    selfElevated: boolean;
  } | null;
  controlDenied: boolean;
}

class RtcSessionManager {
  private session: PhoneRtcSession | null = null;
  private listeners = new Set<() => void>();
  private snap: RtcManagerSnapshot = {
    desktopId: null,
    purpose: null,
    phase: 'idle',
    phaseReason: '',
    monitors: [],
    streams: new Map(),
    stats: null,
    protectedState: null,
    controlDenied: false,
  };

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  getSnapshot(): RtcManagerSnapshot {
    return this.snap;
  }

  getSession(): PhoneRtcSession | null {
    return this.session;
  }

  async start(desktop: PairedDeviceDto, purpose: 'desktop' | 'files') {
    if (purpose === 'desktop' && !desktop.permissions.view) {
      this.snap = {
        ...this.snap,
        desktopId: desktop.deviceId,
        purpose,
        phase: 'failed',
        phaseReason: 'صلاحية المشاهدة غير مفعلة لهذا الجوال في إعدادات الكمبيوتر.',
      };
      this.notify();
      return;
    }
    if (purpose === 'files' && !desktop.permissions.files) {
      this.snap = {
        ...this.snap,
        desktopId: desktop.deviceId,
        purpose,
        phase: 'failed',
        phaseReason: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال في إعدادات الكمبيوتر.',
      };
      this.notify();
      return;
    }
    this.session?.dispose();
    this.snap = {
      desktopId: desktop.deviceId,
      purpose,
      phase: 'requesting',
      phaseReason: '',
      monitors: [],
      streams: new Map(),
      stats: null,
      protectedState: null,
      controlDenied: !desktop.permissions.control,
    };
    this.notify();

    const sess = new PhoneRtcSession(desktop.deviceId, desktop.publicKey, purpose, {
      onPhaseChange: (phase, reason) => {
        this.snap = {
          ...this.snap,
          phase,
          phaseReason: reason ?? (phase === 'connected' ? '' : this.snap.phaseReason),
        };
        if (phase === 'ended' || phase === 'failed') {
          this.session = null;
        }
        this.notify();
      },
      onMonitors: (monitors) => {
        this.snap = { ...this.snap, monitors };
        this.notify();
      },
      onStreams: (streams) => {
        this.snap = { ...this.snap, streams: new Map(streams) };
        this.notify();
      },
      onProtectedState: (st: Extract<ControlDataChannelMessage, { t: 'protected' }>) => {
        this.snap = { ...this.snap, protectedState: st };
        this.notify();
      },
      onPermissionDenied: () => {
        this.snap = { ...this.snap, controlDenied: true };
        this.notify();
      },
      onStats: (stats) => {
        this.snap = { ...this.snap, stats };
        if (stats.dcPingMs !== null) {
          fileTransferEngine.notePingRtt(stats.dcPingMs);
        }
        this.notify();
      },
      onFilesChannel: (dc) => {
        fileTransferEngine.attachChannel(dc);
      },
    });

    this.session = sess;
    await sess.start();
  }

  stopByUser() {
    if (this.session) {
      this.session.stopByUser();
      this.session = null;
    } else {
      this.snap = { ...this.snap, phase: 'ended', phaseReason: 'تم إنهاء الجلسة' };
      this.notify();
    }
  }
}

export const rtcSessionManager = new RtcSessionManager();
