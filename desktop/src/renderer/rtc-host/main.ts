import {
  AdaptiveTransferThrottler,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  FILE_CHUNK_SIZE,
  type ControlDataChannelMessage,
  type FileControlMessage,
  type MonitorInfo,
  type ViewStateMessage,
} from '@jisr/shared';

interface MatchedMonitor extends MonitorInfo {
  capturerSourceId: string | null;
}

interface StartPayload {
  sessionId: string;
  phoneId: string;
  purpose: 'desktop' | 'files';
  iceServers: RTCIceServer[];
  monitors: MatchedMonitor[];
}

interface RtcHostBridge {
  onRtcCommand: (cb: (cmd: string, payload: unknown) => void) => () => void;
  rtcSendOffer: (sessionId: string, targetDeviceId: string, sdp: string) => Promise<void>;
  rtcSendIce: (sessionId: string, targetDeviceId: string, candidate: unknown) => Promise<void>;
  rtcReportError?: (sessionId: string, reason: string) => Promise<void>;
  rtcInjectInput: (msg: unknown) => Promise<{ ok: boolean; denied?: boolean }>;
  rtcProbeFlip: (monitorId: string, color: 'black' | 'white') => Promise<void>;
  rtcProbeStop: () => Promise<void>;
  filesHandleControl: (msg: FileControlMessage) => Promise<FileControlMessage | null>;
  filesWriteChunk: (transferId: string, offset: number, data: Uint8Array) => Promise<boolean>;
  filesReadChunk: (transferId: string, offset: number, length: number) => Promise<Uint8Array>;
  filesGetSendSha256: (transferId: string) => Promise<string>;
  filesFinishSend: (transferId: string) => Promise<void>;
  filesChannelReady: () => Promise<Array<Extract<FileControlMessage, { t: 'offer' }>>>;
}

const bridge = (window as unknown as { jisrDesktop: RtcHostBridge }).jisrDesktop;

let pc: RTCPeerConnection | null = null;
let pendingIceCandidates: RTCIceCandidateInit[] = [];
let controlDc: RTCDataChannel | null = null;
let filesDc: RTCDataChannel | null = null;
let streams: MediaStream[] = [];
let trackMap: Array<{ monitorId: string; track: MediaStreamTrack; sender: RTCRtpSender; transceiver: RTCRtpTransceiver }> = [];
let monitorsList: MatchedMonitor[] = [];
let currentSessionId = '';
let currentPhoneId = '';
let statsTimer: number | null = null;

const RX_BATCH_BYTES = 1024 * 1024;
const TX_MAX_INFLIGHT_BYTES = 8 * 1024 * 1024;

const throttler = new AdaptiveTransferThrottler(120 * 1024 * 1024, 4 * 1024 * 1024);
const activeOutboundSends = new Map<string, { canceled: boolean; size: number }>();
const outboundAckedOffsets = new Map<string, number>();
const ackWaiters = new Map<string, Set<() => void>>();
const rxAccum = new Map<string, { startOffset: number; totalBytes: number; chunks: Uint8Array[] }>();
const incomingWriteQueues = new Map<string, Promise<void>>();

function wakeAckWaiters(transferId: string) {
  const set = ackWaiters.get(transferId);
  if (!set) return;
  for (const fn of set) fn();
}

function wakeAllAckWaiters() {
  for (const set of ackWaiters.values()) {
    for (const fn of set) fn();
  }
}

async function waitForAckWindow(transferId: string, sentOffset: number, dc: RTCDataChannel, state: { canceled: boolean }) {
  while (
    !state.canceled &&
    dc.readyState === 'open' &&
    sentOffset - (outboundAckedOffsets.get(transferId) ?? 0) >= TX_MAX_INFLIGHT_BYTES
  ) {
    await new Promise<void>((resolve) => {
      let set = ackWaiters.get(transferId);
      if (!set) {
        set = new Set();
        ackWaiters.set(transferId, set);
      }
      const done = () => {
        clearTimeout(timer);
        set?.delete(done);
        resolve();
      };
      const timer = window.setTimeout(done, 200);
      set.add(done);
    });
  }
}

function flushRxAccumulator(transferId: string) {
  const acc = rxAccum.get(transferId);
  if (!acc || acc.totalBytes === 0) return;
  rxAccum.delete(transferId);

  const merged = new Uint8Array(acc.totalBytes);
  let pos = 0;
  for (const c of acc.chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  const writeStart = acc.startOffset;
  const writeEnd = writeStart + merged.byteLength;

  const prev = incomingWriteQueues.get(transferId) ?? Promise.resolve();
  const next = prev
    .then(() => bridge.filesWriteChunk(transferId, writeStart, merged))
    .then(() => {
      sendFileControl({ t: 'ack', transferId, receivedOffset: writeEnd });
    })
    .catch((err) => {
      console.error('filesWriteChunk failed:', err);
    });
  incomingWriteQueues.set(transferId, next);
}

async function flushIncomingPc(transferId: string) {
  flushRxAccumulator(transferId);
  const q = incomingWriteQueues.get(transferId);
  if (q) await q;
}

function cleanup() {
  for (const st of activeOutboundSends.values()) st.canceled = true;
  activeOutboundSends.clear();
  outboundAckedOffsets.clear();
  wakeAllAckWaiters();
  rxAccum.clear();

  if (statsTimer !== null) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  if (pc) {
    try {
      pc.close();
    } catch {
      // ignore
    }
    pc = null;
  }
  pendingIceCandidates = [];
  controlDc = null;
  filesDc = null;
  for (const s of streams) {
    for (const t of s.getTracks()) t.stop();
  }
  streams = [];
  trackMap = [];
}

function preferH264ThenVp8(transceiver: RTCRtpTransceiver) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !caps.codecs || !transceiver.setCodecPreferences) return;
    const h264All = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    // Prioritize Constrained Baseline (42e0 / 4200) for instant hardware decode on iOS Safari
    const h264Ios = h264All.filter((c) => /profile-level-id=(42e0|4200)/i.test(c.sdpFmtpLine || ''));
    const h264Rest = h264All.filter((c) => !/profile-level-id=(42e0|4200)/i.test(c.sdpFmtpLine || ''));
    const vp8 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp8');
    const others = caps.codecs.filter(
      (c) => c.mimeType.toLowerCase() !== 'video/h264' && c.mimeType.toLowerCase() !== 'video/vp8'
    );
    const ordered = [...h264Ios, ...h264Rest, ...vp8, ...others];
    if (ordered.length > 0) {
      transceiver.setCodecPreferences(ordered);
    }
  } catch {
    // ignore if unsupported
  }
}

async function applyViewMode(view: ViewStateMessage) {
  for (const item of trackMap) {
    const isClarity = view.quality === 'clarity';
    item.track.contentHint = isClarity ? 'detail' : 'motion';

    const params = item.sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }

    if (view.mode === 'single') {
      const isSelected = item.monitorId === view.monitor;
      params.encodings[0].active = isSelected;
      params.encodings[0].maxBitrate = isSelected ? 4_500_000 : 100_000;
      params.encodings[0].scaleResolutionDownBy = 1;
      params.encodings[0].maxFramerate = isClarity ? 20 : 30;
    } else if (view.focus) {
      const isFocused = item.monitorId === view.focus;
      params.encodings[0].active = true;
      params.encodings[0].maxBitrate = isFocused ? 4_500_000 : 350_000;
      params.encodings[0].scaleResolutionDownBy = isFocused ? 1 : 2;
      params.encodings[0].maxFramerate = isFocused ? (isClarity ? 20 : 30) : 12;
    } else {
      params.encodings[0].active = true;
      params.encodings[0].maxBitrate = 1_600_000;
      params.encodings[0].scaleResolutionDownBy = 1;
      params.encodings[0].maxFramerate = isClarity ? 20 : 30;
    }

    params.degradationPreference = isClarity ? 'maintain-resolution' : 'maintain-framerate';
    try {
      await item.sender.setParameters(params);
    } catch {
      // ignore unsupported param combination
    }
  }
}

function sendControl(msg: ControlDataChannelMessage) {
  if (controlDc && controlDc.readyState === 'open') {
    controlDc.send(JSON.stringify(msg));
  }
}

function sendFileControl(msg: FileControlMessage) {
  if (filesDc && filesDc.readyState === 'open') {
    filesDc.send(JSON.stringify(msg));
  }
}

async function waitForBufferLow(dc: RTCDataChannel) {
  if (dc.bufferedAmount <= 4 * 1024 * 1024) return;
  await new Promise<void>((resolve) => {
    const onLow = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      clearInterval(poll);
      resolve();
    };
    const poll = window.setInterval(() => {
      if (dc.readyState !== 'open' || dc.bufferedAmount <= 2 * 1024 * 1024) {
        dc.removeEventListener('bufferedamountlow', onLow);
        clearInterval(poll);
        resolve();
      }
    }, 30);
    dc.addEventListener('bufferedamountlow', onLow);
  });
}

async function streamOutboundFile(transferId: string, startOffset: number) {
  const dc = filesDc;
  if (!dc || dc.readyState !== 'open') return;

  const state = activeOutboundSends.get(transferId) ?? { canceled: false, size: 0 };
  state.canceled = false;
  activeOutboundSends.set(transferId, state);
  outboundAckedOffsets.set(transferId, startOffset);

  let offset = startOffset;
  const BATCH = 512 * 1024;

  try {
    while (!state.canceled && dc.readyState === 'open') {
      const batch = await bridge.filesReadChunk(transferId, offset, BATCH);
      if (!batch || batch.byteLength === 0) break;

      let pos = 0;
      while (pos < batch.byteLength && !state.canceled && dc.readyState === 'open') {
        if (offset - (outboundAckedOffsets.get(transferId) ?? startOffset) >= TX_MAX_INFLIGHT_BYTES) {
          await waitForAckWindow(transferId, offset, dc, state);
          if (state.canceled || dc.readyState !== 'open') return;
        }
        const end = Math.min(pos + FILE_CHUNK_SIZE, batch.byteLength);
        const slice = batch.subarray(pos, end);
        await throttler.consume(slice.byteLength);
        if (dc.bufferedAmount > 4 * 1024 * 1024) {
          await waitForBufferLow(dc);
        }
        if (state.canceled || dc.readyState !== 'open') return;
        const frame = encodeFileChunkFrame(transferId, offset, slice);
        const ab = new ArrayBuffer(frame.byteLength);
        new Uint8Array(ab).set(frame);
        dc.send(ab);
        offset += slice.byteLength;
        pos = end;
      }
    }

    if (!state.canceled && dc.readyState === 'open') {
      const sha256 = await bridge.filesGetSendSha256(transferId);
      sendFileControl({ t: 'complete', transferId, sha256 });
    }
  } catch (err) {
    console.error('streamOutboundFile error:', err);
  }
}

function wireFilesChannel(dc: RTCDataChannel) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = 1024 * 1024;

  dc.onopen = async () => {
    const offers = await bridge.filesChannelReady();
    for (const offer of offers) {
      activeOutboundSends.set(offer.transferId, { canceled: false, size: offer.size });
      sendFileControl(offer);
    }
  };

  dc.onclose = () => {
    for (const st of activeOutboundSends.values()) st.canceled = true;
    wakeAllAckWaiters();
  };

  dc.onmessage = async (ev) => {
    if (typeof ev.data !== 'string') {
      const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data);
      const { transferId, offset, payload } = decodeFileChunkFrame(raw);
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);

      let acc = rxAccum.get(transferId);
      if (acc && acc.startOffset + acc.totalBytes !== offset) {
        flushRxAccumulator(transferId);
        acc = undefined;
      }
      if (!acc) {
        acc = { startOffset: offset, totalBytes: 0, chunks: [] };
        rxAccum.set(transferId, acc);
      }
      acc.chunks.push(copy);
      acc.totalBytes += copy.byteLength;

      if (acc.totalBytes >= RX_BATCH_BYTES) {
        flushRxAccumulator(transferId);
      }
      return;
    }

    try {
      const msg = JSON.parse(ev.data) as FileControlMessage;
      if (msg.t === 'complete' || (msg.t === 'offer' && msg.direction === 'upload')) {
        await flushIncomingPc(msg.transferId);
      }
      if (msg.t === 'input_activity') {
        if (msg.active) throttler.noteInputActivity();
        return;
      }
      if (msg.t === 'ack') {
        const prev = outboundAckedOffsets.get(msg.transferId) ?? 0;
        if (msg.receivedOffset > prev) {
          outboundAckedOffsets.set(msg.transferId, msg.receivedOffset);
          wakeAckWaiters(msg.transferId);
        }
        return;
      }
      if (msg.t === 'accept') {
        void streamOutboundFile(msg.transferId, msg.offset);
        return;
      }
      if (msg.t === 'hash_mismatch') {
        void streamOutboundFile(msg.transferId, 0);
        return;
      }
      if (msg.t === 'verified') {
        activeOutboundSends.delete(msg.transferId);
        await bridge.filesFinishSend(msg.transferId);
        return;
      }
      if (msg.t === 'cancel' || msg.t === 'reject') {
        const st = activeOutboundSends.get(msg.transferId);
        if (st) st.canceled = true;
        wakeAckWaiters(msg.transferId);
        activeOutboundSends.delete(msg.transferId);
        rxAccum.delete(msg.transferId);
        await bridge.filesHandleControl({ t: 'cancel', transferId: msg.transferId });
        return;
      }

      const reply = await bridge.filesHandleControl(msg);
      if (reply) {
        if (reply.t === 'offer') {
          activeOutboundSends.set(reply.transferId, { canceled: false, size: reply.size });
        }
        sendFileControl(reply);
      }
    } catch {
      // ignore malformed message
    }
  };
}

// Sends the PC's system sound (Windows loopback) to the phone. Optional: the screen still streams if it fails.
async function addSystemAudioTrack(peer: RTCPeerConnection) {
  const sourceId = monitorsList.find((m) => m.capturerSourceId)?.capturerSourceId;
  if (!sourceId) return;
  try {
    // Chromium only grants desktop audio together with a desktop video request.
    const loopback = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'desktop' } },
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth: 16, maxHeight: 16, maxFrameRate: 1 } },
    } as unknown as MediaStreamConstraints);
    for (const v of loopback.getVideoTracks()) v.stop();
    const audioTrack = loopback.getAudioTracks()[0];
    if (!audioTrack) return;
    streams.push(loopback);
    peer.addTransceiver(audioTrack, { direction: 'sendonly', streams: [new MediaStream([audioTrack])] });
  } catch (err) {
    console.warn('[rtc-host] system audio capture unavailable:', err);
  }
}

async function startRtcSession(payload: StartPayload) {
  cleanup();
  currentSessionId = payload.sessionId;
  currentPhoneId = payload.phoneId;
  monitorsList = payload.monitors;

  pc = new RTCPeerConnection({ iceServers: payload.iceServers });
  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      void bridge.rtcSendIce(currentSessionId, currentPhoneId, ev.candidate.toJSON());
    }
  };

  const inputDc = pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 });
  controlDc = pc.createDataChannel('control', { ordered: true });
  filesDc = pc.createDataChannel('files', { ordered: true });
  wireFilesChannel(filesDc);

  inputDc.onmessage = async (ev) => {
    try {
      throttler.noteInputActivity();
      const msg = JSON.parse(ev.data);
      const res = await bridge.rtcInjectInput(msg);
      if (res?.denied) {
        sendControl({ t: 'permission_denied', action: 'control' });
      }
    } catch {
      // ignore
    }
  };

  controlDc.onopen = () => {
    sendControl({
      t: 'monitors',
      items: monitorsList.map(({ capturerSourceId: _c, ...rest }) => rest),
    });
    sendControl({
      t: 'streams',
      items: trackMap.map((tm) => ({
        mid: tm.transceiver.mid || '',
        monitorId: tm.monitorId,
      })),
    });
    if (trackMap.length > 0) {
      const defaultView: ViewStateMessage = {
        t: 'view',
        mode: trackMap.length >= 2 ? 'dual' : 'single',
        monitor: trackMap[0]?.monitorId ?? '',
        focus: null,
        quality: 'responsive',
      };
      void applyViewMode(defaultView);
    }
  };

  controlDc.onmessage = async (ev) => {
    try {
      const msg = JSON.parse(ev.data) as ControlDataChannelMessage;
      if (msg.t === 'ping') {
        sendControl({ t: 'pong', id: msg.id, sentAt: msg.sentAt, serverTs: Date.now() });
      } else if (msg.t === 'view') {
        await applyViewMode(msg);
      } else if (msg.t === 'probe') {
        await bridge.rtcProbeFlip(msg.monitorId ?? monitorsList[0]?.id ?? '', msg.color);
      } else if (msg.t === 'probe_stop') {
        await bridge.rtcProbeStop();
      } else if (msg.t === 'button' || msg.t === 'wheel' || msg.t === 'key' || msg.t === 'text') {
        throttler.noteInputActivity();
        const res = await bridge.rtcInjectInput(msg);
        if (res?.denied) {
          sendControl({ t: 'permission_denied', action: 'control' });
        }
      }
    } catch {
      // ignore
    }
  };

  try {
    if (payload.purpose === 'desktop') {
      const captureErrors: string[] = [];
      for (const mon of monitorsList.slice(0, 2)) {
        if (!mon.capturerSourceId) continue;
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              mandatory: {
                chromeMediaSource: 'desktop',
                chromeMediaSourceId: mon.capturerSourceId,
                maxWidth: mon.width,
                maxHeight: mon.height,
                maxFrameRate: 30,
              },
            } as unknown as MediaTrackConstraints,
          });
          streams.push(stream);
          const track = stream.getVideoTracks()[0];
          if (track) {
            track.contentHint = 'motion';
            const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
            preferH264ThenVp8(transceiver);
            trackMap.push({ monitorId: mon.id, track, sender: transceiver.sender, transceiver });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          captureErrors.push(`${mon.friendlyName || mon.id}: ${msg}`);
          console.error('[rtc-host] monitor capture failed:', mon.id, err);
        }
      }
      if (trackMap.length === 0) {
        throw new Error(
          captureErrors.length > 0
            ? `تعذر التقاط شاشة الكمبيوتر (${captureErrors[0]})`
            : 'لم يتم العثور على شاشة صالحة للبث على الكمبيوتر'
        );
      }
      await addSystemAudioTrack(pc);
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (offer.sdp) {
      await bridge.rtcSendOffer(currentSessionId, currentPhoneId, offer.sdp);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[rtc-host] startRtcSession failed:', err);
    cleanup();
    void bridge.rtcReportError?.(payload.sessionId, reason);
    return;
  }

  statsTimer = window.setInterval(async () => {
    if (!pc || !controlDc || controlDc.readyState !== 'open') return;
    try {
      const stats = await pc.getStats();
      const codecs = new Map<string, string>();
      stats.forEach((rep) => {
        if (rep.type === 'codec') codecs.set(rep.id, rep.mimeType || '');
        if (rep.type === 'candidate-pair' && rep.selected && typeof rep.currentRoundTripTime === 'number') {
          throttler.notePingRtt(rep.currentRoundTripTime * 1000);
        }
      });
      const items: Array<{
        monitorId: string;
        codec: string;
        encoderImplementation: string;
        powerEfficientEncoder: boolean;
        width: number;
        height: number;
        fps: number;
        encodeTimeMs: number;
      }> = [];

      let idx = 0;
      stats.forEach((rep) => {
        if (rep.type === 'outbound-rtp' && rep.kind === 'video') {
          const monitorId = trackMap[idx]?.monitorId ?? `track-${idx}`;
          idx++;
          const framesEnc = rep.framesEncoded || 0;
          const totalEncSec = rep.totalEncodeTime || 0;
          const encodeTimeMs = framesEnc > 0 ? Number(((totalEncSec / framesEnc) * 1000).toFixed(2)) : 0;
          items.push({
            monitorId,
            codec: codecs.get(rep.codecId || '') || 'unknown',
            encoderImplementation: rep.encoderImplementation || 'unknown',
            powerEfficientEncoder: Boolean(rep.powerEfficientEncoder),
            width: rep.frameWidth || 0,
            height: rep.frameHeight || 0,
            fps: Math.round(rep.framesPerSecond || 0),
            encodeTimeMs,
          });
        }
      });
      if (items.length > 0) {
        sendControl({ t: 'encoder_stats', items });
      }
    } catch {
      // ignore
    }
  }, 1500);
}

bridge.onRtcCommand((cmd, payload) => {
  if (cmd === 'start') {
    void startRtcSession(payload as StartPayload);
  } else if (cmd === 'stop') {
    cleanup();
  } else if (cmd === 'answer') {
    const { sdp } = payload as { sdp: string };
    if (pc) {
      void pc.setRemoteDescription({ type: 'answer', sdp }).then(async () => {
        for (const cand of pendingIceCandidates.splice(0)) {
          await pc?.addIceCandidate(cand).catch(() => {});
        }
      });
    }
  } else if (cmd === 'ice') {
    const { candidate } = payload as { candidate: RTCIceCandidateInit };
    if (candidate) {
      if (pc && pc.remoteDescription) {
        void pc.addIceCandidate(candidate).catch(() => {});
      } else {
        pendingIceCandidates.push(candidate);
      }
    }
  } else if (cmd === 'control_send') {
    sendControl(payload as ControlDataChannelMessage);
  } else if (cmd === 'input_activity') {
    throttler.noteInputActivity();
  } else if (cmd === 'files_send_offers') {
    const offers = payload as Array<Extract<FileControlMessage, { t: 'offer' }>>;
    for (const offer of offers) {
      activeOutboundSends.set(offer.transferId, { canceled: false, size: offer.size });
      sendFileControl(offer);
    }
  }
});
