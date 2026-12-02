import { describe, it, expect } from 'vitest';
import {
  AdaptiveTransferThrottler,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  makeKeepBothFilename,
} from './files.js';

describe('File transfer protocol framing & throttling', () => {
  it('encodes and decodes 24-byte header chunk frames accurately (including >4GB offsets)', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const offset = 2 * 1024 * 1024 * 1024 + 65536;
    const payload = new Uint8Array([1, 2, 3, 4, 255]);
    const frame = encodeFileChunkFrame(id, offset, payload);

    expect(frame.byteLength).toBe(24 + 5);
    const decoded = decodeFileChunkFrame(frame);
    expect(decoded.transferId).toBe(id);
    expect(decoded.offset).toBe(offset);
    expect(Array.from(decoded.payload)).toEqual([1, 2, 3, 4, 255]);
  });

  it('generates keep-both filenames cleanly', () => {
    const existing = new Set(['report.pdf', 'report (1).pdf']);
    expect(makeKeepBothFilename('report.pdf', (n) => existing.has(n))).toBe('report (2).pdf');
    expect(makeKeepBothFilename('README', (n) => n === 'README')).toBe('README (1)');
  });

  it('throttles rate during input activity and RTT spikes', () => {
    let fakeNow = 10_000;
    const throttler = new AdaptiveTransferThrottler(40_000_000, 4_000_000, () => fakeNow);
    expect(throttler.isThrottled()).toBe(false);
    expect(throttler.getCurrentRateBps()).toBe(40_000_000);

    throttler.noteInputActivity();
    expect(throttler.isThrottled()).toBe(true);
    expect(throttler.getCurrentRateBps()).toBe(4_000_000);

    fakeNow += 2500;
    expect(throttler.isThrottled()).toBe(false);

    throttler.notePingRtt(10);
    throttler.notePingRtt(95); // +85ms > 50ms spike
    expect(throttler.isThrottled()).toBe(true);
  });
});
