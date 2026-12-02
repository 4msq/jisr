import { createSHA256 } from 'hash-wasm';

type WorkerReq =
  | { id: number; op: 'stat'; transferId: string }
  | { id: number; op: 'write'; transferId: string; offset: number; data: ArrayBuffer }
  | { id: number; op: 'hash'; transferId: string }
  | { id: number; op: 'getFile'; transferId: string }
  | { id: number; op: 'remove'; transferId: string }
  | { id: number; op: 'close'; transferId: string };

interface AccessHandleLike {
  getSize: () => number;
  write: (data: BufferSource, opts?: { at: number }) => number;
  read: (data: BufferSource, opts?: { at: number }) => number;
  flush: () => void;
  close: () => void;
}

const handles = new Map<string, AccessHandleLike>();

async function getPartFileHandle(transferId: string, create: boolean) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('jisr-parts', { create: true });
  return dir.getFileHandle(`${transferId}.part`, { create });
}

async function getSyncHandle(transferId: string): Promise<AccessHandleLike | null> {
  const existing = handles.get(transferId);
  if (existing) return existing;
  const fh = await getPartFileHandle(transferId, true);
  if ('createSyncAccessHandle' in fh && typeof (fh as unknown as { createSyncAccessHandle?: () => Promise<AccessHandleLike> }).createSyncAccessHandle === 'function') {
    const sync = await (fh as unknown as { createSyncAccessHandle: () => Promise<AccessHandleLike> }).createSyncAccessHandle();
    handles.set(transferId, sync);
    return sync;
  }
  return null;
}

function closeSyncHandle(transferId: string) {
  const h = handles.get(transferId);
  if (h) {
    try {
      h.flush();
      h.close();
    } catch {
      // ignore
    }
    handles.delete(transferId);
  }
}

self.onmessage = async (ev: MessageEvent<WorkerReq>) => {
  const req = ev.data;
  try {
    if (req.op === 'stat') {
      try {
        const fh = await getPartFileHandle(req.transferId, false);
        const h = handles.get(req.transferId);
        if (h) {
          self.postMessage({ id: req.id, ok: true, size: h.getSize() });
          return;
        }
        const f = await fh.getFile();
        self.postMessage({ id: req.id, ok: true, size: f.size });
      } catch {
        self.postMessage({ id: req.id, ok: true, size: 0 });
      }
      return;
    }

    if (req.op === 'write') {
      const h = await getSyncHandle(req.transferId);
      const u8 = new Uint8Array(req.data);
      if (h) {
        h.write(u8, { at: req.offset });
        const size = h.getSize();
        self.postMessage({ id: req.id, ok: true, size });
        return;
      }
      // Fallback: FileSystemWritableFileStream
      const fh = await getPartFileHandle(req.transferId, true);
      const writable = await fh.createWritable({ keepExistingData: true });
      await writable.seek(req.offset);
      await writable.write(u8);
      await writable.close();
      const f = await fh.getFile();
      self.postMessage({ id: req.id, ok: true, size: f.size });
      return;
    }

    if (req.op === 'hash') {
      closeSyncHandle(req.transferId);
      const fh = await getPartFileHandle(req.transferId, false);
      const file = await fh.getFile();
      const hasher = await createSHA256();
      hasher.init();
      const SLICE = 1024 * 1024;
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(offset + SLICE, file.size);
        const buf = await file.slice(offset, end).arrayBuffer();
        hasher.update(new Uint8Array(buf));
        offset = end;
      }
      const sha256 = hasher.digest('hex');
      self.postMessage({ id: req.id, ok: true, sha256 });
      return;
    }

    if (req.op === 'getFile') {
      closeSyncHandle(req.transferId);
      const fh = await getPartFileHandle(req.transferId, false);
      const file = await fh.getFile();
      self.postMessage({ id: req.id, ok: true, file });
      return;
    }

    if (req.op === 'close') {
      closeSyncHandle(req.transferId);
      self.postMessage({ id: req.id, ok: true });
      return;
    }

    if (req.op === 'remove') {
      closeSyncHandle(req.transferId);
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('jisr-parts', { create: true });
        await dir.removeEntry(`${req.transferId}.part`);
      } catch {
        // ignore if missing
      }
      self.postMessage({ id: req.id, ok: true });
    }
  } catch (err) {
    self.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : 'OPFS error' });
  }
};
