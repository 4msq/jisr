import {
  extractDtlsFingerprint,
  type ControlDataChannelMessage,
  type InputDataChannelMessage,
  type MonitorInfo,
  type QualityMode,
  type ViewMode,
  type ViewStateMessage,
  type WsServerMessage,
} from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';
import { signWithPhoneKey, verifyWithDevicePublicKey } from '../lib/keys';

export interface StreamTrackEntry {
  mid: string;
  monitorId: string;
  stream: MediaStream;
  track: MediaStreamTrack;
}

export interface ConnectionStatsSnapshot {
  connectionType: 'host' | 'srflx' | 'relay' | 'unknown';
  connectionLabel: string;
  rttMs: number | null;
  dcPingMs: number | null;
  packetLossPct: number;
  streams: Array<{
    monitorId: string;
    fps: number;
    framesDecoded: number;
    width: number;
    height: number;
    bitrateKbps: number;
    codec: string;
    encoderImplementation: string;
    powerEfficientEncoder: boolean;
    encodeMs: number;
    jitterBufferMs: number;
    decodeMs: number;
    processingMs: number | null;
    estimatedLatencyMs: number;
  }>;
}

export type SessionPhase =
  | 'idle'
  | 'requesting'
  | 'waiting_approval'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'failed';

export interface SessionCallbacks {
  onPhaseChange: (phase: SessionPhase, reason?: string) => void;
  onMonitors: (monitors: MonitorInfo[]) => void;
  onStreams: (streams: Map<string, MediaStream>) => void;
  onProtectedState: (st: Extract<ControlDataChannelMessage, { t: 'protected' }>) => void;
  onPermissionDenied: (action: string) => void;
  onStats: (stats: ConnectionStatsSnapshot) => void;
  onProbeControl?: (msg: Extract<ControlDataChannelMessage, { t: 'probe' }>) => void;
  onFilesChannel?: (dc: RTCDataChannel) => void;
  onAudioTrack?: (track: MediaStreamTrack) => void;
}

export class PhoneRtcSession {
  private pc: RTCPeerConnection | null = null;
  private initPcPromise: Promise<RTCPeerConnection> | null = null;
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private inputDc: RTCDataChannel | null = null;
  private controlDc: RTCDataChannel | null = null;
  private filesDc: RTCDataChannel | null = null;
  private sessionId = '';
  private unsubWs: (() => void) | null = null;
  private approvalTimer: number | null = null;
  private connectingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private statsTimer: number | null = null;
  private offerReceived = false;
  private reachedConnected = false;

  private rawTransceivers: Array<{ mid: string; stream: MediaStream; track: MediaStreamTrack }> = [];
  private midToMonitor = new Map<string, string>();
  private monitors: MonitorInfo[] = [];
  private encoderStats = new Map<string, { codec: string; encoderImplementation: string; powerEfficientEncoder: boolean; encodeTimeMs?: number }>();

  private lastStatsTime = 0;
  private prevBytesByTrack = new Map<string, number>();
  private prevFramesByTrack = new Map<string, number>();
  private lastDcPingMs: number | null = null;
  private pingSeq = 1;
  private pendingPings = new Map<number, number>();
  private probeWaiters: Array<(ts: number) => void> = [];

  constructor(
    private desktopId: string,
    private desktopPublicKey: string,
    private purpose: 'desktop' | 'files',
    private cb: SessionCallbacks
  ) {}

  getSessionId() {
    return this.sessionId;
  }

  getFilesDataChannel() {
    return this.filesDc;
  }

  async start() {
    this.dispose();
    this.sessionId = crypto.randomUUID();
    this.cb.onPhaseChange('requesting');

    // If WebSocket is still connecting (e.g. right after waking phone or opening Home Screen app), wait briefly
    if (!phoneWs.isConnected()) {
      phoneWs.ensureAliveNow();
      for (let i = 0; i < 35 && !phoneWs.isConnected(); i++) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    if (!phoneWs.isConnected()) {
      this.cb.onPhaseChange(
        'failed',
        'تعذر الاتصال بالخادم — تأكد أن الجوال على نفس شبكة Wi-Fi وأن شهادة جسر مفعلة في إعدادات الثقة.'
      );
      return;
    }

    const ts = Date.now();
    const sigPayload = `${this.sessionId}|${this.desktopId}|${this.purpose}|${ts}`;
    let sig: string;
    try {
      sig = await signWithPhoneKey(sigPayload);
    } catch {
      this.cb.onPhaseChange(
        'failed',
        'تعذر توقيع الجلسة — تأكد من فتح التطبيق عبر رابط HTTPS موثوق.'
      );
      return;
    }

    this.unsubWs = phoneWs.onMessage((msg) => void this.handleWsMessage(msg));

    const sent = phoneWs.send({
      type: 'session.request',
      sessionId: this.sessionId,
      desktopId: this.desktopId,
      purpose: this.purpose,
      ts,
      sig,
    });

    if (!sent) {
      this.cb.onPhaseChange('failed', 'انقطع الاتصال بالخادم — تحقق من الشبكة وحاول مجددًا');
      return;
    }

    this.cb.onPhaseChange('waiting_approval');
    this.approvalTimer = window.setTimeout(() => {
      this.cb.onPhaseChange(
        'failed',
        'انتهت مهلة انتظار الموافقة على الكمبيوتر (60 ثانية). يمكنك تفعيل «السماح بالدخول أثناء غيابي» من إعدادات الكمبيوتر.'
      );
      this.dispose();
    }, 60_000);
  }

  private startConnectingWatchdog() {
    if (this.connectingTimer) {
      clearTimeout(this.connectingTimer);
      this.connectingTimer = null;
    }
    this.connectingTimer = window.setTimeout(() => {
      this.connectingTimer = null;
      if (this.reachedConnected) return;
      const reason = !this.offerReceived
        ? 'لم يُرسل الكمبيوتر بث الشاشة في الوقت المتوقع — أعد تشغيل برنامج جسر على الكمبيوتر ثم أعد المحاولة.'
        : `تعذّر إكمال الاتصال المباشر بالكمبيوتر (حالة الشبكة: ${this.pc?.iceConnectionState ?? 'غير معروف'}) — تأكد أن الجوال والكمبيوتر على نفس شبكة Wi-Fi.`;
      if (this.sessionId) {
        phoneWs.send({ type: 'session.end', sessionId: this.sessionId, reason: 'انتهت مهلة إنشاء البث' });
      }
      this.cb.onPhaseChange('failed', reason);
      this.dispose();
    }, 15_000);
  }

  private markConnected() {
    this.reachedConnected = true;
    if (this.connectingTimer) {
      clearTimeout(this.connectingTimer);
      this.connectingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cb.onPhaseChange('connected');
  }

  private async handleWsMessage(msg: WsServerMessage) {
    if (msg.type === 'session.accepted' && msg.sessionId === this.sessionId) {
      if (this.approvalTimer) {
        clearTimeout(this.approvalTimer);
        this.approvalTimer = null;
      }
      this.cb.onPhaseChange('connecting');
      this.startConnectingWatchdog();
      await this.initPeerConnection();
    } else if (msg.type === 'session.rejected' && msg.sessionId === this.sessionId) {
      this.cb.onPhaseChange('failed', msg.reason || 'تم رفض الطلب على الكمبيوتر');
      this.dispose();
    } else if (msg.type === 'session.ended' && msg.sessionId === this.sessionId) {
      this.cb.onPhaseChange('ended', msg.reason || 'انتهت الجلسة');
      this.dispose();
    } else if (msg.type === 'rtc.offer' && msg.sessionId === this.sessionId) {
      this.offerReceived = true;
      if (this.approvalTimer) {
        clearTimeout(this.approvalTimer);
        this.approvalTimer = null;
      }
      if (!this.connectingTimer && !this.reachedConnected) {
        this.startConnectingWatchdog();
      }
      try {
        const fp = extractDtlsFingerprint(msg.sdp);
        const valid = await verifyWithDevicePublicKey(
          this.desktopPublicKey,
          `${this.sessionId}|${fp}`,
          msg.fpSig
        );
        if (!valid) {
          this.cb.onPhaseChange('failed', 'فشل التحقق من توقيع أمان الجلسة من الكمبيوتر');
          this.dispose();
          return;
        }
        const pc = await this.initPeerConnection();
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        for (const cand of this.pendingIceCandidates.splice(0)) {
          await pc.addIceCandidate(cand).catch(() => {});
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (answer.sdp) {
          const ansFp = extractDtlsFingerprint(answer.sdp);
          const fpSig = await signWithPhoneKey(`${this.sessionId}|${ansFp}`);
          phoneWs.send({
            type: 'rtc.answer',
            sessionId: this.sessionId,
            targetDeviceId: this.desktopId,
            sdp: answer.sdp,
            fpSig,
          });
        }
      } catch (err) {
        const msgText = err instanceof Error ? err.message : String(err);
        this.cb.onPhaseChange('failed', `تعذّر تهيئة بث الشاشة على المتصفح (${msgText})`);
        this.dispose();
      }
    } else if (msg.type === 'rtc.ice' && msg.sessionId === this.sessionId) {
      if (msg.candidate) {
        const cand = msg.candidate as RTCIceCandidateInit;
        if (this.pc && this.pc.remoteDescription) {
          await this.pc.addIceCandidate(cand).catch(() => {});
        } else {
          this.pendingIceCandidates.push(cand);
        }
      }
    }
  }

  private initPeerConnection(): Promise<RTCPeerConnection> {
    if (this.pc) return Promise.resolve(this.pc);
    if (this.initPcPromise) return this.initPcPromise;
    this.initPcPromise = this.createPeerConnection();
    return this.initPcPromise;
  }

  private async createPeerConnection(): Promise<RTCPeerConnection> {
    let iceServers: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
    try {
      const res = await Promise.race([
        apiFetch<{ iceServers: RTCIceServer[] }>('/api/ice'),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1800)),
      ]);
      if (res && res.iceServers?.length) iceServers = res.iceServers;
    } catch {
      // keep default
    }

    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        phoneWs.send({
          type: 'rtc.ice',
          sessionId: this.sessionId,
          targetDeviceId: this.desktopId,
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (ev) => {
      // PC system sound is played separately; only video tracks map to monitors.
      if (ev.track.kind === 'audio') {
        this.cb.onAudioTrack?.(ev.track);
        return;
      }
      const mid = ev.transceiver.mid || String(this.rawTransceivers.length);
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.rawTransceivers.push({ mid, stream, track: ev.track });
      this.rebuildStreamMap();
    };

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      if (dc.label === 'input') {
        this.inputDc = dc;
      } else if (dc.label === 'control') {
        this.controlDc = dc;
        this.wireControlChannel(dc);
      } else if (dc.label === 'files') {
        this.filesDc = dc;
        this.cb.onFilesChannel?.(dc);
      }
    };

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        this.markConnected();
      } else if (st === 'disconnected' || st === 'failed') {
        if (!this.reachedConnected) return;
        this.cb.onPhaseChange('reconnecting', 'انقطع الاتصال — جارٍ إعادة المحاولة...');
        if (!this.reconnectTimer) {
          this.reconnectTimer = window.setTimeout(() => {
            this.cb.onPhaseChange('failed', 'انقطع الاتصال بالكمبيوتر وتعذر استعادته خلال 30 ثانية');
            this.dispose();
          }, 30_000);
        }
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.markConnected();
      }
    };

    return pc;
  }

  private wireControlChannel(dc: RTCDataChannel) {
    dc.onopen = () => {
      this.markConnected();
      this.pingTimer = window.setInterval(() => {
        if (dc.readyState === 'open') {
          const id = this.pingSeq++;
          this.pendingPings.set(id, performance.now());
          this.sendControl({ t: 'ping', id, sentAt: Date.now() });
        }
      }, 1500);
      this.statsTimer = window.setInterval(() => void this.collectStats(), 1500);
    };

    dc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as ControlDataChannelMessage;
        if (msg.t === 'monitors') {
          this.monitors = msg.items;
          this.cb.onMonitors(msg.items);
          this.rebuildStreamMap();
        } else if (msg.t === 'streams') {
          this.midToMonitor.clear();
          for (const item of msg.items) {
            this.midToMonitor.set(item.mid, item.monitorId);
          }
          this.rebuildStreamMap();
        } else if (msg.t === 'pong') {
          const sentPerf = this.pendingPings.get(msg.id);
          if (sentPerf !== undefined) {
            this.pendingPings.delete(msg.id);
            this.lastDcPingMs = Math.round(performance.now() - sentPerf);
          }
        } else if (msg.t === 'protected') {
          this.cb.onProtectedState(msg);
        } else if (msg.t === 'permission_denied') {
          this.cb.onPermissionDenied(msg.action);
        } else if (msg.t === 'encoder_stats') {
          for (const item of msg.items) {
            this.encoderStats.set(item.monitorId, {
              codec: item.codec,
              encoderImplementation: item.encoderImplementation,
              powerEfficientEncoder: item.powerEfficientEncoder,
              encodeTimeMs: item.encodeTimeMs,
            });
          }
        } else if (msg.t === 'probe') {
          this.cb.onProbeControl?.(msg);
          const waiter = this.probeWaiters.shift();
          waiter?.(performance.now());
        }
      } catch {
        // ignore
      }
    };
  }

  private rebuildStreamMap() {
    const map = new Map<string, MediaStream>();
    for (let i = 0; i < this.rawTransceivers.length; i++) {
      const rt = this.rawTransceivers[i];
      const monitorId =
        this.midToMonitor.get(rt.mid) ??
        this.monitors[i]?.id ??
        `track-${i}`;
      map.set(monitorId, rt.stream);
    }
    this.cb.onStreams(map);
  }

  sendInputMove(msg: InputDataChannelMessage) {
    if (this.inputDc && this.inputDc.readyState === 'open') {
      this.inputDc.send(JSON.stringify(msg));
    }
  }

  sendControl(msg: ControlDataChannelMessage) {
    if (this.controlDc && this.controlDc.readyState === 'open') {
      this.controlDc.send(JSON.stringify(msg));
    }
  }

  setViewMode(mode: ViewMode, monitor: string, focus: string | null, quality: QualityMode) {
    this.sendControl({ t: 'view', mode, monitor, focus, quality });
  }

  private async collectStats() {
    if (!this.pc) return;
    const stats = await this.pc.getStats();
    const now = performance.now();
    const dtSec = this.lastStatsTime > 0 ? (now - this.lastStatsTime) / 1000 : 1.5;
    this.lastStatsTime = now;

    const codecs = new Map<string, string>();
    const localCandidates = new Map<string, { candidateType?: string }>();
    let activePair: { currentRoundTripTime?: number; localCandidateId?: string } | null = null;

    stats.forEach((rep) => {
      if (rep.type === 'codec') codecs.set(rep.id, rep.mimeType || '');
      if (rep.type === 'local-candidate') localCandidates.set(rep.id, rep);
      if (rep.type === 'candidate-pair' && (rep.selected || rep.state === 'succeeded')) {
        activePair = rep;
      }
    });

    const cTypeRaw = activePair && (activePair as { localCandidateId?: string }).localCandidateId
      ? localCandidates.get((activePair as { localCandidateId: string }).localCandidateId)?.candidateType
      : undefined;

    const connectionType: ConnectionStatsSnapshot['connectionType'] =
      cTypeRaw === 'host'
        ? 'host'
        : cTypeRaw === 'srflx' || cTypeRaw === 'prflx'
          ? 'srflx'
          : cTypeRaw === 'relay'
            ? 'relay'
            : 'unknown';

    const connectionLabel =
      connectionType === 'host'
        ? 'مباشر (شبكة محلية)'
        : connectionType === 'srflx'
          ? 'مباشر'
          : connectionType === 'relay'
            ? 'عبر وسيط مشفر'
            : 'قيد الفحص';

    const rttSec = activePair ? (activePair as { currentRoundTripTime?: number }).currentRoundTripTime : undefined;
    const rttMs = typeof rttSec === 'number' ? Math.round(rttSec * 1000) : null;

    let totalLost = 0;
    let totalRecv = 0;
    const streamStats: ConnectionStatsSnapshot['streams'] = [];

    let idx = 0;
    stats.forEach((rep) => {
      if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
        const monitorId =
          (rep.mid ? this.midToMonitor.get(rep.mid) : undefined) ??
          this.monitors[idx]?.id ??
          `track-${idx}`;
        idx++;

        const prevBytes = this.prevBytesByTrack.get(rep.id) ?? rep.bytesReceived ?? 0;
        const prevFrames = this.prevFramesByTrack.get(rep.id) ?? rep.framesDecoded ?? 0;
        const curBytes = rep.bytesReceived ?? 0;
        const curFrames = rep.framesDecoded ?? 0;
        this.prevBytesByTrack.set(rep.id, curBytes);
        this.prevFramesByTrack.set(rep.id, curFrames);

        const bitrateKbps = dtSec > 0 ? Math.round(((curBytes - prevBytes) * 8) / (dtSec * 1000)) : 0;
        const fps = dtSec > 0 ? Math.round((curFrames - prevFrames) / dtSec) : 0;
        totalLost += rep.packetsLost ?? 0;
        totalRecv += rep.packetsReceived ?? 0;

        const jbCount = rep.jitterBufferEmittedCount || 0;
        const jitterBufferMs = jbCount > 0 ? Number((((rep.jitterBufferDelay || 0) / jbCount) * 1000).toFixed(1)) : 0;
        const decodeMs = curFrames > 0 ? Number((((rep.totalDecodeTime || 0) / curFrames) * 1000).toFixed(1)) : 0;
        const processingMs =
          curFrames > 0 && typeof rep.totalProcessingDelay === 'number'
            ? Number(((rep.totalProcessingDelay / curFrames) * 1000).toFixed(1))
            : null;

        const enc = this.encoderStats.get(monitorId);
        const encodeMs = enc?.encodeTimeMs ?? 0;
        const effectiveFps = Math.max(1, fps || 30);
        const halfCaptureMs = 1000 / effectiveFps / 2;
        const halfRttMs = (rttMs ?? this.lastDcPingMs ?? 0) / 2;
        const estimatedLatencyMs = Number((halfCaptureMs + encodeMs + halfRttMs + jitterBufferMs + decodeMs).toFixed(1));

        streamStats.push({
          monitorId,
          fps: Math.max(0, fps),
          framesDecoded: curFrames,
          width: rep.frameWidth ?? 0,
          height: rep.frameHeight ?? 0,
          bitrateKbps: Math.max(0, bitrateKbps),
          codec: enc?.codec || codecs.get(rep.codecId || '') || 'unknown',
          encoderImplementation: enc?.encoderImplementation || 'unknown',
          powerEfficientEncoder: enc?.powerEfficientEncoder ?? false,
          encodeMs,
          jitterBufferMs,
          decodeMs,
          processingMs,
          estimatedLatencyMs,
        });
      }
    });

    const lossPct = totalRecv + totalLost > 0 ? Number(((totalLost / (totalRecv + totalLost)) * 100).toFixed(2)) : 0;

    this.cb.onStats({
      connectionType,
      connectionLabel,
      rttMs,
      dcPingMs: this.lastDcPingMs,
      packetLossPct: lossPct,
      streams: streamStats,
    });
  }

  stopByUser() {
    if (this.sessionId) {
      phoneWs.send({ type: 'session.end', sessionId: this.sessionId, reason: 'أنهى المستخدم الجلسة من الجوال' });
    }
    this.dispose();
    this.cb.onPhaseChange('ended', 'تم إنهاء الجلسة');
  }

  dispose() {
    if (this.approvalTimer) {
      clearTimeout(this.approvalTimer);
      this.approvalTimer = null;
    }
    if (this.connectingTimer) {
      clearTimeout(this.connectingTimer);
      this.connectingTimer = null;
    }
    this.offerReceived = false;
    this.reachedConnected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.unsubWs) {
      this.unsubWs();
      this.unsubWs = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    this.initPcPromise = null;
    this.pendingIceCandidates = [];
    this.inputDc = null;
    this.controlDc = null;
    this.filesDc = null;
    this.rawTransceivers = [];
    this.midToMonitor.clear();
  }
}
