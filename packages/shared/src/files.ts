export const FILE_CHUNK_SIZE = 64 * 1024; // 64 KB
export const FILE_FRAME_HEADER_BYTES = 24; // 16-byte UUID + 8-byte uint64 offset

export function uuidToBytes16(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (hex.length !== 32) {
    throw new Error(`Invalid UUID for frame header: ${uuid}`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytes16ToUuid(bytes: Uint8Array): string {
  if (bytes.length < 16) throw new Error('Header too short for UUID');
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function encodeFileChunkFrame(
  transferId: string,
  offset: number,
  payload: Uint8Array
): Uint8Array {
  const frame = new Uint8Array(FILE_FRAME_HEADER_BYTES + payload.byteLength);
  frame.set(uuidToBytes16(transferId), 0);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setBigUint64(16, BigInt(offset), false); // big-endian
  frame.set(payload, FILE_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeFileChunkFrame(buf: ArrayBuffer | Uint8Array): {
  transferId: string;
  offset: number;
  payload: Uint8Array;
} {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < FILE_FRAME_HEADER_BYTES) {
    throw new Error('File chunk frame smaller than 24-byte header');
  }
  const transferId = bytes16ToUuid(bytes.subarray(0, 16));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = Number(view.getBigUint64(16, false));
  const payload = bytes.subarray(FILE_FRAME_HEADER_BYTES);
  return { transferId, offset, payload };
}

export function makeKeepBothFilename(originalName: string, exists: (candidate: string) => boolean): string {
  const dotIdx = originalName.lastIndexOf('.');
  const base = dotIdx > 0 ? originalName.slice(0, dotIdx) : originalName;
  const ext = dotIdx > 0 ? originalName.slice(dotIdx) : '';
  let n = 1;
  while (true) {
    const candidate = `${base} (${n})${ext}`;
    if (!exists(candidate)) return candidate;
    n++;
  }
}

/**
 * Adaptive throttler for file transfers running concurrently with live desktop control.
 * When input was active within the last 2s or ping RTT rises >50ms above baseline,
 * caps throughput to 25% of unthrottled rate and recovers gradually afterward.
 */
export class AdaptiveTransferThrottler {
  private lastInputTs = 0;
  private baselineRttMs: number | null = null;
  private currentRttMs: number | null = null;
  private factor = 1.0; // 0.25 .. 1.0
  private tokens = 0;
  private lastRefillMs = 0;

  constructor(
    private maxBytesPerSec = 40 * 1024 * 1024, // 40 MB/s unthrottled ceiling
    private throttledBytesPerSec = 4 * 1024 * 1024, // 4 MB/s when input/RTT constrained
    private now: () => number = () => Date.now()
  ) {
    this.lastRefillMs = this.now();
    this.tokens = this.maxBytesPerSec / 4;
  }

  noteInputActivity() {
    this.lastInputTs = this.now();
  }

  notePingRtt(rttMs: number) {
    this.currentRttMs = rttMs;
    if (this.baselineRttMs === null || rttMs < this.baselineRttMs) {
      this.baselineRttMs = rttMs;
    }
  }

  isThrottled(): boolean {
    const t = this.now();
    const inputActive = this.lastInputTs > 0 && t - this.lastInputTs < 2000;
    const rttSpike =
      this.baselineRttMs !== null &&
      this.currentRttMs !== null &&
      this.currentRttMs - this.baselineRttMs > 50;
    return inputActive || rttSpike;
  }

  getCurrentRateBps(): number {
    if (this.isThrottled()) {
      this.factor = 0.25;
      return Math.round(this.throttledBytesPerSec);
    }
    this.factor = Math.min(1.0, this.factor + 0.15);
    if (this.factor < 0.99) {
      return Math.round(this.throttledBytesPerSec + (this.maxBytesPerSec - this.throttledBytesPerSec) * this.factor);
    }
    return this.maxBytesPerSec;
  }

  async consume(bytes: number): Promise<void> {
    const rate = this.getCurrentRateBps();
    const t = this.now();
    const dtSec = Math.max(0, (t - this.lastRefillMs) / 1000);
    this.lastRefillMs = t;
    this.tokens = Math.min(rate, this.tokens + dtSec * rate);

    if (this.tokens >= bytes) {
      this.tokens -= bytes;
      return;
    }

    const deficit = bytes - this.tokens;
    this.tokens = 0;
    const waitMs = Math.max(5, Math.ceil((deficit / rate) * 1000));
    await new Promise((r) => setTimeout(r, waitMs));
  }
}
