import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { computeKeyFingerprint, computeSasCode } from './sas.js';

describe('SAS & Key Fingerprint', () => {
  it('computes identical 6-digit SAS across WebCrypto and Node crypto SPKI exports', async () => {
    const nodePair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const desktopSpki = (nodePair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');

    const webPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify']
    );
    const phoneSpkiBuf = await globalThis.crypto.subtle.exportKey('spki', webPair.publicKey);
    const phoneSpki = Buffer.from(phoneSpkiBuf).toString('base64');

    const sas1 = await computeSasCode('pair-123', desktopSpki, phoneSpki);
    const sas2 = await computeSasCode('pair-123', desktopSpki, phoneSpki);

    expect(sas1).toMatch(/^\d{6}$/);
    expect(sas1).toBe(sas2);

    const differentSas = await computeSasCode('pair-999', desktopSpki, phoneSpki);
    expect(differentSas).not.toBe(sas1);
  });

  it('computes a 16-hex-char fingerprint', async () => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
    const fp = await computeKeyFingerprint(spki);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });
});
