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
  /** The PC is sending its system sound. */
  hasPcAudio: boolean;
  pcAudioMuted: boolean;
}

class RtcSessionManager {
  private session: PhoneRtcSession | null = null;
  private listeners = new Set<() => void>();
  private audioEl: HTMLAudioElement | null = null;
  // Remembered across sessions so a muted phone stays muted next time.
  private audioMutedPref = false;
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
    hasPcAudio: false,
    pcAudioMuted: false,
  };

  private setSnap(patch: Partial<RtcManagerSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.notify();
  }

  private stopPcAudio() {
    if (this.audioEl) {
      this.audioEl.pause();
      this.audioEl.srcObject = null;
      this.audioEl = null;
    }
  }

  private playPcAudio(track: MediaStreamTrack) {
    this.stopPcAudio();
    const el = new Audio();
    el.autoplay = true;
    el.srcObject = new MediaStream([track]);
    el.muted = this.audioMutedPref;
    this.audioEl = el;
    track.addEventListener('ended', () => {
      if (this.audioEl === el) {
        this.stopPcAudio();
        this.setSnap({ hasPcAudio: false });
      }
    });
    this.setSnap({ hasPcAudio: true, pcAudioMuted: el.muted });
    el.play().catch(() => {
      // Autoplay blocked (iOS without a recent tap): show as muted; tapping unmute starts it.
      if (this.audioEl === el) {
        el.muted = true;
        this.setSnap({ pcAudioMuted: true });
      }
    });
  }

  /** Must be called from a tap so iOS allows playback when unmuting. */
  setPcAudioMuted(muted: boolean) {
    this.audioMutedPref = muted;
    const el = this.audioEl;
    if (!el) return;
    el.muted = muted;
    this.setSnap({ pcAudioMuted: muted });
    if (!muted) {
      el.play().catch(() => {
        if (this.audioEl === el) {
          el.muted = true;
          this.setSnap({ pcAudioMuted: true });
        }
      });
    }
  }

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

  /** `pcAudio: false` keeps the PC's sound silent (the voice assistant call shows the screen only). */
  async start(desktop: PairedDeviceDto, purpose: 'desktop' | 'files', opts: { pcAudio?: boolean } = {}) {
    const pcAudio = opts.pcAudio !== false;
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
    this.stopPcAudio();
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
      hasPcAudio: false,
      pcAudioMuted: this.audioMutedPref,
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
          this.stopPcAudio();
          this.snap = { ...this.snap, hasPcAudio: false };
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
      onAudioTrack: (track) => {
        if (this.session === sess && pcAudio) this.playPcAudio(track);
      },
    });

    this.session = sess;
    await sess.start();
  }

  stopByUser() {
    this.stopPcAudio();
    this.snap = { ...this.snap, hasPcAudio: false };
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
