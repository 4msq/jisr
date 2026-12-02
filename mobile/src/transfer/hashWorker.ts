import { createSHA256 } from 'hash-wasm';

self.onmessage = async (ev: MessageEvent<{ id: number; blob: Blob }>) => {
  const { id, blob } = ev.data;
  try {
    const hasher = await createSHA256();
    hasher.init();
    const SLICE = 1024 * 1024;
    let offset = 0;
    while (offset < blob.size) {
      const end = Math.min(offset + SLICE, blob.size);
      const buf = await blob.slice(offset, end).arrayBuffer();
      hasher.update(new Uint8Array(buf));
      offset = end;
    }
    const sha256 = hasher.digest('hex');
    self.postMessage({ id, ok: true, sha256 });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : 'Hash failed' });
  }
};
