import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PcFileService, resolveContainedPath } from './files.js';

describe('PC File Service', () => {
  let tempDir: string;
  let sharedDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-files-test-'));
    sharedDir = path.join(tempDir, 'shared');
    outsideDir = path.join(tempDir, 'outside');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('blocks path traversal and absolute paths', () => {
    expect(() => resolveContainedPath(sharedDir, '../outside/secret.txt')).toThrow();
    expect(() => resolveContainedPath(sharedDir, outsideDir)).toThrow();
    const okFile = path.join(sharedDir, 'hello.txt');
    fs.writeFileSync(okFile, 'hi');
    expect(resolveContainedPath(sharedDir, 'hello.txt')).toBe(fs.realpathSync(okFile));
  });

  it('handles upload, resume from .part, hash mismatch restart, and keep-both conflict', async () => {
    const svc = new PcFileService(
      () => [{ id: 'f1', label: 'Shared', path: sharedDir, allowReceive: true, allowBrowse: true }],
      () => true,
      tempDir
    );

    const payload = crypto.randomBytes(128 * 1024);
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

    // First half uploaded
    const tid = '11111111-1111-1111-1111-111111111111';
    const r1 = svc.handleIncomingOffer({
      t: 'offer',
      transferId: tid,
      direction: 'upload',
      name: 'sample.bin',
      size: payload.byteLength,
      mime: 'application/octet-stream',
      folderId: 'f1',
    });
    expect(r1).toEqual({ t: 'accept', transferId: tid, offset: 0 });
    svc.writeReceiveChunk(tid, 0, payload.subarray(0, 65536));
    svc.dispose(); // simulate crash/disconnect mid-transfer

    // Resume on new instance
    const svc2 = new PcFileService(
      () => [{ id: 'f1', label: 'Shared', path: sharedDir, allowReceive: true, allowBrowse: true }],
      () => true,
      tempDir
    );
    const r2 = svc2.handleIncomingOffer({
      t: 'offer',
      transferId: tid,
      direction: 'upload',
      name: 'sample.bin',
      size: payload.byteLength,
      mime: 'application/octet-stream',
      folderId: 'f1',
    });
    expect(r2).toEqual({ t: 'accept', transferId: tid, offset: 65536 });

    // Send wrong hash first => hash_mismatch
    const badRes = await svc2.finalizeReceive(tid, '0'.repeat(64));
    expect(badRes).toEqual({ t: 'hash_mismatch', transferId: tid });

    // Restart from 0
    const r3 = svc2.handleIncomingOffer({
      t: 'offer',
      transferId: tid,
      direction: 'upload',
      name: 'sample.bin',
      size: payload.byteLength,
      mime: 'application/octet-stream',
      folderId: 'f1',
    });
    expect(r3).toEqual({ t: 'accept', transferId: tid, offset: 0 });
    svc2.writeReceiveChunk(tid, 0, payload);
    const okRes = await svc2.finalizeReceive(tid, expectedHash);
    expect(okRes.t).toBe('verified');
    if (okRes.t === 'verified') {
      expect(okRes.savedName).toBe('sample.bin');
    }

    // Conflict when uploading same name again
    const tid2 = '22222222-2222-2222-2222-222222222222';
    const conf = svc2.handleIncomingOffer({
      t: 'offer',
      transferId: tid2,
      direction: 'upload',
      name: 'sample.bin',
      size: payload.byteLength,
      mime: 'application/octet-stream',
      folderId: 'f1',
    });
    expect(conf.t).toBe('conflict');
    const acc = svc2.handleConflictChoice(tid2, 'keep_both');
    expect(acc).toEqual({ t: 'accept', transferId: tid2, offset: 0 });
    svc2.writeReceiveChunk(tid2, 0, payload);
    const ok2 = await svc2.finalizeReceive(tid2, expectedHash);
    expect(ok2.t).toBe('verified');
    if (ok2.t === 'verified') {
      expect(ok2.savedName).toBe('sample (1).bin');
    }
    svc2.dispose();
  });

  it('rejects upload exceeding absurd size (out of space)', () => {
    const svc = new PcFileService(
      () => [{ id: 'f1', label: 'Shared', path: sharedDir, allowReceive: true, allowBrowse: true }],
      () => true
    );
    const res = svc.handleIncomingOffer({
      t: 'offer',
      transferId: '33333333-3333-3333-3333-333333333333',
      direction: 'upload',
      name: 'huge.bin',
      size: 999 * 1024 * 1024 * 1024 * 1024, // 999 TB
      mime: 'application/octet-stream',
      folderId: 'f1',
    });
    expect(res.t).toBe('reject');
  });
});
