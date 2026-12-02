import { mobileDb } from './db';

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

let cachedKeyPair: {
  id: 'phone_ecdsa';
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeySpkiB64: string;
} | null = null;
let keyPairPromise: Promise<{
  id: 'phone_ecdsa';
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeySpkiB64: string;
}> | null = null;

export function getOrCreatePhoneKeyPair() {
  if (cachedKeyPair) return Promise.resolve(cachedKeyPair);
  if (keyPairPromise) return keyPairPromise;

  const p = (async () => {
    const existing = await mobileDb.keys.get('phone_ecdsa');
    if (existing) {
      cachedKeyPair = existing;
      return existing;
    }

    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false, // non-extractable private key
      ['sign', 'verify']
    );

    const spkiBuf = await crypto.subtle.exportKey('spki', pair.publicKey);
    const publicKeySpkiB64 = bytesToBase64(new Uint8Array(spkiBuf));

    const row = {
      id: 'phone_ecdsa' as const,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeySpkiB64,
    };
    await mobileDb.keys.put(row);
    cachedKeyPair = row;
    return row;
  })();

  keyPairPromise = p;
  p.finally(() => {
    if (keyPairPromise === p) keyPairPromise = null;
  });
  return p;
}

export async function signWithPhoneKey(message: string): Promise<string> {
  const kp = await getOrCreatePhoneKeyPair();
  const data = new TextEncoder().encode(message);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    kp.privateKey,
    data
  );
  return bytesToBase64(new Uint8Array(sig));
}

export async function verifyWithDevicePublicKey(
  spkiB64: string,
  message: string,
  sigB64: string
): Promise<boolean> {
  try {
    const spkiBytes = base64ToBytes(spkiB64);
    const keyBuf = new Uint8Array(spkiBytes.byteLength);
    keyBuf.set(spkiBytes);
    const key = await crypto.subtle.importKey(
      'spki',
      keyBuf,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const sigBytes = base64ToBytes(sigB64);
    const sigBuf = new Uint8Array(sigBytes.byteLength);
    sigBuf.set(sigBytes);
    const msgBytes = new TextEncoder().encode(message);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBuf,
      msgBytes
    );
  } catch {
    return false;
  }
}
