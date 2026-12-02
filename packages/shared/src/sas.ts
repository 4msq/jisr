const textEncoder = new TextEncoder();

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hash = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return new Uint8Array(hash);
}

/**
 * Computes a 6-digit Short Authentication String (SAS) from
 * SHA-256(pairingId || "|" || desktopSPKI || "|" || phoneSPKI).
 * Works identically in browser WebCrypto and Node 22+ WebCrypto.
 */
export async function computeSasCode(
  pairingId: string,
  desktopSpkiB64: string,
  phoneSpkiB64: string
): Promise<string> {
  const sep = textEncoder.encode('|');
  const idBytes = textEncoder.encode(pairingId);
  const dBytes = base64ToBytes(desktopSpkiB64);
  const pBytes = base64ToBytes(phoneSpkiB64);

  const combined = new Uint8Array(idBytes.length + 1 + dBytes.length + 1 + pBytes.length);
  let offset = 0;
  combined.set(idBytes, offset); offset += idBytes.length;
  combined.set(sep, offset); offset += 1;
  combined.set(dBytes, offset); offset += dBytes.length;
  combined.set(sep, offset); offset += 1;
  combined.set(pBytes, offset);

  const digest = await sha256(combined);
  const val = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(val % 1_000_000).padStart(6, '0');
}

export async function computeKeyFingerprint(spkiB64: string): Promise<string> {
  const digest = await sha256(base64ToBytes(spkiB64));
  return Array.from(digest.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function extractDtlsFingerprint(sdp: string): string {
  const lines = sdp.split(/\r?\n/);
  const fps = lines
    .map((l) => l.trim())
    .filter((l) => l.startsWith('a=fingerprint:'))
    .map((l) => l.slice('a=fingerprint:'.length).trim());
  return fps[0] ?? '';
}
