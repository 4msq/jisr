import {
  AdaptiveTransferThrottler,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  FILE_CHUNK_SIZE,
  type FileControlMessage,
} from '@jisr/shared';
import { mobileDb, type TransferHistoryRow, type UploadBlobRow } from '../lib/db';

export interface ActiveTransferView extends TransferHistoryRow {
  bytesDone: number;
  conflict?: { existingName: string; existingSize: number };
  savedFile?: File;
}

export interface FolderRoot {
  id: string;
  label: string;
  allowReceive: boolean;
  allowBrowse: boolean;
}

export interface FolderEntry {
  name: string;
  isDir: boolean;
  size: number;
  modifiedAt: string;
}

class WorkerRpc {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private worker: Worker, private onFatal?: () => void) {
    worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; error?: string; [k: string]: unknown }>) => {
      const entry = this.pending.get(ev.data.id);
      if (!entry) return;
      this.pending.delete(ev.data.id);
      if (ev.data.ok) entry.resolve(ev.data);
      else entry.reject(new Error(ev.data.error || 'Worker error'));
    };
    const rejectAll = (msg: string) => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(msg));
      }
      this.pending.clear();
      this.onFatal?.();
    };
    worker.onerror = (ev) => {
      rejectAll(ev.message || 'Worker crashed');
    };
    worker.onmessageerror = () => {
      rejectAll('Worker message error');
    };
  }

  call<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, ...msg }, transfer);
    });
  }
}

let hashRpc: WorkerRpc | null = null;
let opfsRpc: WorkerRpc | null = null;

function getHashRpc() {
  if (!hashRpc) {
    hashRpc = new WorkerRpc(new Worker(new URL('./hashWorker.ts', import.meta.url), { type: 'module' }), () => {
      hashRpc = null;
    });
  }
  return hashRpc;
}

function getOpfsRpc() {
  if (!opfsRpc) {
    opfsRpc = new WorkerRpc(new Worker(new URL('./opfsWorker.ts', import.meta.url), { type: 'module' }), () => {
      opfsRpc = null;
    });
  }
  return opfsRpc;
}

export async function saveDownloadedFile(file: File, suggestedName: string) {
  const win = window as unknown as {
    showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
      createWritable: () => Promise<{ write: (b: Blob) => Promise<void>; close: () => Promise<void> }>;
    }>;
  };
  if (typeof win.showSaveFilePicker === 'function') {
    try {
      const handle = await win.showSaveFilePicker({ suggestedName });
      const writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
      return;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
    }
  }
  if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: suggestedName });
      return;
    } catch {
      // fallback to anchor download
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const RX_BATCH_BYTES = 1024 * 1024; // 1 MB write batching & ACK cadence
const TX_MAX_INFLIGHT_BYTES = 8 * 1024 * 1024; // 8 MB sliding window backpressure

class MobileFileTransferEngine {
  private dc: RTCDataChannel | null = null;
  private transfers = new Map<string, ActiveTransferView>();
  private uploadFiles = new Map<string, File>();
  private uploadCancelFlags = new Map<string, boolean>();
  private uploadAckedOffsets = new Map<string, number>();
  private ackWaiters = new Map<string, Set<() => void>>();
  private rxAccum = new Map<string, { startOffset: number; totalBytes: number; chunks: Uint8Array[] }>();
  private downloadMeta = new Map<string, { name: string; size: number; mime: string; restartedOnce?: boolean }>();
  private throttler = new AdaptiveTransferThrottler(120 * 1024 * 1024, 4 * 1024 * 1024);

  private pendingRequests = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Set<() => void>();
  private speedTrack = new Map<string, { lastTs: number; lastBytes: number; emaSpeed: number }>();
  private writeQueues = new Map<string, Promise<void>>();

  constructor() {
    void this.loadHistoryFromDb();
  }

  private async loadHistoryFromDb() {
    const hist = await mobileDb.transfers.orderBy('updatedAt').reverse().toArray();
    for (const row of hist) {
      if (!this.transfers.has(row.transferId)) {
        const status = row.status === 'active' ? 'paused' : row.status;
        this.transfers.set(row.transferId, {
          ...row,
          status,
          bytesDone: Math.round((row.progressPct / 100) * row.size),
        });
      }
    }
    this.notify();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  getTransfers(): ActiveTransferView[] {
    return Array.from(this.transfers.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  isChannelOpen(): boolean {
    return !!this.dc && this.dc.readyState === 'open';
  }

  noteInputActivity() {
    this.throttler.noteInputActivity();
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ t: 'input_activity', active: true } satisfies FileControlMessage));
    }
  }

  notePingRtt(rttMs: number) {
    this.throttler.notePingRtt(rttMs);
  }

  attachChannel(dc: RTCDataChannel) {
    if (this.dc === dc) return;
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1024 * 1024;

    const onOpen = () => {
      this.notify();
      void this.resumePendingUploads();
      this.resumePendingDownloads();
    };

    if (dc.readyState === 'open') {
      onOpen();
    } else {
      dc.addEventListener('open', onOpen);
    }

    dc.addEventListener('close', () => {
      if (this.dc === dc) {
        this.dc = null;
        this.wakeAllAckWaiters();
        for (const t of this.transfers.values()) {
          if (t.status === 'active') {
            t.status = 'paused';
            t.speedBps = 0;
            this.persistTransfer(t);
          }
        }
        this.notify();
      }
    });

    dc.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        void this.handleIncomingChunk(ev.data as ArrayBuffer);
        return;
      }
      try {
        const msg = JSON.parse(ev.data) as FileControlMessage;
        void this.handleControlMessage(msg);
      } catch {
        // ignore
      }
    });
  }

  private sendControl(msg: FileControlMessage) {
    if (!this.dc || this.dc.readyState !== 'open') {
      throw new Error('قناة نقل الملفات غير متصلة');
    }
    this.dc.send(JSON.stringify(msg));
  }

  async requestRoots(): Promise<FolderRoot[]> {
    const reqId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error('انتهت مهلة جلب المجلدات'));
      }, 10_000);
      this.pendingRequests.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as FolderRoot[]);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.sendControl({ t: 'roots_req', reqId });
    });
  }

  async listFolder(folderId: string, relPath: string): Promise<FolderEntry[]> {
    const reqId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error('انتهت مهلة قراءة المجلد'));
      }, 10_000);
      this.pendingRequests.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as FolderEntry[]);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.sendControl({ t: 'list_req', reqId, folderId, relPath });
    });
  }

  requestDownload(folderId: string, relPath: string, existingTransferId?: string) {
    const reqId = crypto.randomUUID();
    const transferId = existingTransferId || crypto.randomUUID();
    const existing = this.transfers.get(transferId);
    if (existing) {
      existing.folderId = folderId;
      existing.relPath = relPath;
      existing.status = 'active';
      this.persistTransfer(existing);
    } else {
      const name = relPath.split('/').pop() || relPath;
      const tr: ActiveTransferView = {
        transferId,
        direction: 'download',
        name,
        size: 0,
        folderId,
        relPath,
        status: 'active',
        progressPct: 0,
        speedBps: 0,
        etaSec: null,
        bytesDone: 0,
        updatedAt: new Date().toISOString(),
      };
      this.transfers.set(transferId, tr);
      this.persistTransfer(tr);
    }
    this.notify();
    this.sendControl({ t: 'download_req', reqId, folderId, relPath, transferId });
    return transferId;
  }

  resumePendingDownloads() {
    if (!this.isChannelOpen()) return;
    for (const tr of this.transfers.values()) {
      if (
        tr.direction === 'download' &&
        (tr.status === 'paused' || tr.status === 'active') &&
        tr.folderId &&
        tr.relPath
      ) {
        this.requestDownload(tr.folderId, tr.relPath, tr.transferId);
      }
    }
  }

  async queueUploads(files: File[], folderId: string): Promise<string[]> {
    const ids: string[] = [];
    for (const file of files) {
      const transferId = crypto.randomUUID();
      ids.push(transferId);
      const nowIso = new Date().toISOString();

      this.uploadFiles.set(transferId, file);

      const view: ActiveTransferView = {
        transferId,
        direction: 'upload',
        name: file.name,
        size: file.size,
        status: 'active',
        progressPct: 0,
        speedBps: 0,
        etaSec: null,
        bytesDone: 0,
        updatedAt: nowIso,
      };
      this.transfers.set(transferId, view);
      this.persistTransfer(view);
      this.notify();

      const blobRow: UploadBlobRow = {
        transferId,
        // Persist File handle in IndexedDB for reload-resume on normal files; avoid >512MB quota lockups
        file: file.size <= 512 * 1024 * 1024 ? file : undefined,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        folderId,
        offset: 0,
        status: 'queued',
        updatedAt: nowIso,
      };
      void mobileDb.uploadBlobs.put(blobRow).catch(() => {});

      if (this.isChannelOpen()) {
        this.sendControl({
          t: 'offer',
          transferId,
          direction: 'upload',
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          folderId,
        });
      }
    }
    return ids;
  }

  async resumePendingUploads() {
    if (!this.isChannelOpen()) return;
    const rows = await mobileDb.uploadBlobs.toArray();
    for (const row of rows) {
      if (!this.uploadFiles.has(row.transferId) && !row.file) continue;
      if (row.status === 'queued' || row.status === 'active' || row.status === 'paused') {
        const existing = this.transfers.get(row.transferId);
        if (existing) {
          existing.status = 'active';
          existing.error = undefined;
          this.persistTransfer(existing);
        }
        this.sendControl({
          t: 'offer',
          transferId: row.transferId,
          direction: 'upload',
          name: row.name,
          size: row.size,
          mime: row.mime,
          folderId: row.folderId,
        });
      }
    }
    this.notify();
  }

  resolveConflict(transferId: string, choice: 'keep_both' | 'replace' | 'skip') {
    const tr = this.transfers.get(transferId);
    if (tr) {
      tr.conflict = undefined;
      if (choice === 'skip') {
        tr.status = 'canceled';
        this.persistTransfer(tr);
        void mobileDb.uploadBlobs.update(transferId, { status: 'canceled' });
      }
      this.notify();
    }
    this.sendControl({ t: 'conflict_choice', transferId, choice });
  }

  cancelTransfer(transferId: string) {
    this.uploadCancelFlags.set(transferId, true);
    this.wakeAckWaiters(transferId);
    this.rxAccum.delete(transferId);
    const tr = this.transfers.get(transferId);
    if (tr) {
      tr.status = 'canceled';
      tr.speedBps = 0;
      this.persistTransfer(tr);
    }
    void mobileDb.uploadBlobs.update(transferId, { status: 'canceled' });
    this.uploadFiles.delete(transferId);
    void getOpfsRpc().call({ op: 'remove', transferId }).catch(() => {});
    if (this.isChannelOpen()) {
      this.sendControl({ t: 'cancel', transferId });
    }
    this.notify();
  }

  retryTransfer(transferId: string) {
    const tr = this.transfers.get(transferId);
    if (tr) {
      tr.status = 'active';
      tr.error = undefined;
      this.persistTransfer(tr);
      if (tr.direction === 'download' && tr.folderId && tr.relPath && this.isChannelOpen()) {
        this.requestDownload(tr.folderId, tr.relPath, tr.transferId);
        return;
      }
    }
    void mobileDb.uploadBlobs.get(transferId).then((row) => {
      if (row && this.isChannelOpen()) {
        void mobileDb.uploadBlobs.update(transferId, { status: 'active' });
        this.sendControl({
          t: 'offer',
          transferId: row.transferId,
          direction: 'upload',
          name: row.name,
          size: row.size,
          mime: row.mime,
          folderId: row.folderId,
        });
      }
    });
    this.notify();
  }

  private async handleControlMessage(msg: FileControlMessage) {
    if (msg.t === 'roots_res') {
      this.pendingRequests.get(msg.reqId)?.resolve(msg.roots);
      this.pendingRequests.delete(msg.reqId);
      return;
    }
    if (msg.t === 'list_res') {
      const p = this.pendingRequests.get(msg.reqId);
      this.pendingRequests.delete(msg.reqId);
      if (p) {
        if (msg.ok) p.resolve(msg.entries || []);
        else p.reject(new Error(msg.error || 'تعذر قراءة المجلد'));
      }
      return;
    }

    if (msg.t === 'conflict') {
      const tr = this.transfers.get(msg.transferId);
      if (tr) {
        tr.conflict = { existingName: msg.existingName, existingSize: msg.existingSize };
        this.notify();
      }
      return;
    }

    if (msg.t === 'accept') {
      void this.streamUpload(msg.transferId, msg.offset);
      return;
    }

    if (msg.t === 'ack') {
      const prev = this.uploadAckedOffsets.get(msg.transferId) ?? 0;
      if (msg.receivedOffset > prev) {
        this.uploadAckedOffsets.set(msg.transferId, msg.receivedOffset);
        this.wakeAckWaiters(msg.transferId);
      }
      return;
    }

    if (msg.t === 'hash_mismatch') {
      const tr = this.transfers.get(msg.transferId);
      if (tr) {
        tr.bytesDone = 0;
        tr.progressPct = 0;
        this.notify();
      }
      void this.streamUpload(msg.transferId, 0);
      return;
    }

    if (msg.t === 'verified') {
      const tr = this.transfers.get(msg.transferId);
      if (tr) {
        tr.status = 'completed';
        tr.name = msg.savedName;
        tr.progressPct = 100;
        tr.bytesDone = tr.size;
        tr.speedBps = 0;
        tr.etaSec = 0;
        this.persistTransfer(tr);
      }
      await mobileDb.uploadBlobs.delete(msg.transferId);
      this.uploadFiles.delete(msg.transferId);
      this.notify();
      return;
    }

    if (msg.t === 'reject') {
      const tr = this.transfers.get(msg.transferId);
      if (tr) {
        tr.status = 'failed';
        tr.error = msg.reason;
        tr.speedBps = 0;
        this.persistTransfer(tr);
      }
      await mobileDb.uploadBlobs.update(msg.transferId, { status: 'failed', error: msg.reason });
      this.notify();
      return;
    }

    // Inbound download offer from PC
    if (msg.t === 'offer' && msg.direction === 'download') {
      try {
        await this.flushIncoming(msg.transferId);
        if (navigator.storage?.estimate) {
          const est = await navigator.storage.estimate();
          const avail = (est.quota ?? Infinity) - (est.usage ?? 0);
          if (avail < msg.size + 1024 * 1024) {
            this.sendControl({ t: 'reject', transferId: msg.transferId, reason: 'مساحة التخزين على الجوال غير كافية' });
            return;
          }
        }
        const stat = await getOpfsRpc().call<{ size: number }>({ op: 'stat', transferId: msg.transferId });
        const offset = Math.min(stat.size || 0, msg.size);
        this.downloadMeta.set(msg.transferId, { name: msg.name, size: msg.size, mime: msg.mime });

        const nowIso = new Date().toISOString();
        const prev = this.transfers.get(msg.transferId);
        const tr: ActiveTransferView = {
          transferId: msg.transferId,
          direction: 'download',
          name: msg.name,
          size: msg.size,
          folderId: prev?.folderId,
          relPath: prev?.relPath,
          status: 'active',
          progressPct: msg.size > 0 ? Math.round((offset / msg.size) * 100) : 0,
          speedBps: 0,
          etaSec: null,
          bytesDone: offset,
          updatedAt: nowIso,
        };
        this.transfers.set(msg.transferId, tr);
        this.persistTransfer(tr);
        this.notify();

        this.sendControl({ t: 'accept', transferId: msg.transferId, offset });
      } catch (err) {
        this.sendControl({
          t: 'reject',
          transferId: msg.transferId,
          reason: err instanceof Error ? err.message : 'تعذر بدء التنزيل',
        });
      }
      return;
    }

    if (msg.t === 'complete') {
      await this.flushIncoming(msg.transferId);
      const meta = this.downloadMeta.get(msg.transferId);
      const tr = this.transfers.get(msg.transferId);
      if (!meta || !tr) return;

      const hashRes = await getOpfsRpc().call<{ sha256: string }>({ op: 'hash', transferId: msg.transferId });
      if (hashRes.sha256.toLowerCase() !== msg.sha256.toLowerCase()) {
        await getOpfsRpc().call({ op: 'remove', transferId: msg.transferId });
        if (!meta.restartedOnce) {
          meta.restartedOnce = true;
          tr.bytesDone = 0;
          tr.progressPct = 0;
          this.notify();
          this.sendControl({ t: 'hash_mismatch', transferId: msg.transferId });
          return;
        }
        tr.status = 'failed';
        tr.error = 'فشل التحقق من سلامة الملف بعد التنزيل';
        this.persistTransfer(tr);
        this.sendControl({ t: 'reject', transferId: msg.transferId, reason: tr.error });
        this.notify();
        return;
      }

      const fileRes = await getOpfsRpc().call<{ file: File }>({ op: 'getFile', transferId: msg.transferId });
      const namedFile = new File([fileRes.file], meta.name, { type: meta.mime });
      tr.status = 'completed';
      tr.progressPct = 100;
      tr.bytesDone = tr.size;
      tr.speedBps = 0;
      tr.etaSec = 0;
      tr.savedFile = namedFile;
      this.persistTransfer(tr);
      this.sendControl({ t: 'verified', transferId: msg.transferId, savedName: meta.name });
      this.notify();

      // Report verified WebRTC download to synced Downloads Hub
      void import('../lib/downloadsHub').then(({ downloadsHub }) =>
        downloadsHub.registerVerifiedOpfsDownload({
          transferId: msg.transferId,
          name: meta.name,
          mime: meta.mime,
          size: tr.size,
          sha256: msg.sha256,
        })
      );
    }
  }

  async getOpfsSavedFile(transferId: string, name: string, mime: string): Promise<File | null> {
    const mem = this.transfers.get(transferId)?.savedFile;
    if (mem) return mem;
    try {
      const res = await getOpfsRpc().call<{ file: File }>({ op: 'getFile', transferId });
      return new File([res.file], name, { type: mime || 'application/octet-stream' });
    } catch {
      return null;
    }
  }

  private wakeAckWaiters(transferId: string) {
    const set = this.ackWaiters.get(transferId);
    if (!set) return;
    for (const fn of set) fn();
  }

  private wakeAllAckWaiters() {
    for (const set of this.ackWaiters.values()) {
      for (const fn of set) fn();
    }
  }

  private async waitForAckWindow(transferId: string, sentOffset: number, dc: RTCDataChannel) {
    while (
      !this.uploadCancelFlags.get(transferId) &&
      dc.readyState === 'open' &&
      sentOffset - (this.uploadAckedOffsets.get(transferId) ?? 0) >= TX_MAX_INFLIGHT_BYTES
    ) {
      await new Promise<void>((resolve) => {
        let set = this.ackWaiters.get(transferId);
        if (!set) {
          set = new Set();
          this.ackWaiters.set(transferId, set);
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

  private flushAccumulator(transferId: string) {
    const acc = this.rxAccum.get(transferId);
    if (!acc || acc.totalBytes === 0) return;
    this.rxAccum.delete(transferId);

    const merged = new Uint8Array(acc.totalBytes);
    let pos = 0;
    for (const c of acc.chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    const writeStart = acc.startOffset;
    const writeEnd = writeStart + merged.byteLength;

    const prev = this.writeQueues.get(transferId) ?? Promise.resolve();
    const next = prev
      .then(() =>
        getOpfsRpc().call(
          { op: 'write', transferId, offset: writeStart, data: merged.buffer },
          [merged.buffer]
        )
      )
      .then(() => {
        const tr = this.transfers.get(transferId);
        if (tr) {
          this.updateProgress(tr, writeEnd);
        }
        if (this.dc && this.dc.readyState === 'open') {
          this.dc.send(JSON.stringify({ t: 'ack', transferId, receivedOffset: writeEnd } satisfies FileControlMessage));
        }
      })
      .catch((err) => {
        const tr = this.transfers.get(transferId);
        const rawMsg = err instanceof Error ? err.message : '';
        const isQuota = (err instanceof Error && err.name === 'QuotaExceededError') || /No space available|QuotaExceeded/i.test(rawMsg);
        const reason = isQuota
          ? 'مساحة التخزين المتاحة للمتصفح لا تكفي لحفظ الملف (الوضع الخفي يحد السعة؛ جرّب التصفح العادي)'
          : rawMsg || 'فشل حفظ البيانات على الجوال';
        if (tr && tr.status !== 'canceled') {
          tr.status = 'failed';
          tr.error = reason;
          this.persistTransfer(tr);
          this.notify();
        }
        if (this.dc && this.dc.readyState === 'open') {
          try {
            this.sendControl({ t: 'reject', transferId, reason });
          } catch {
            // ignore
          }
        }
      });
    this.writeQueues.set(transferId, next);
  }

  private async flushIncoming(transferId: string) {
    this.flushAccumulator(transferId);
    const pending = this.writeQueues.get(transferId);
    if (pending) await pending;
  }

  private handleIncomingChunk(buf: ArrayBuffer) {
    const { transferId, offset, payload } = decodeFileChunkFrame(buf);
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);

    let acc = this.rxAccum.get(transferId);
    if (acc && acc.startOffset + acc.totalBytes !== offset) {
      this.flushAccumulator(transferId);
      acc = undefined;
    }
    if (!acc) {
      acc = { startOffset: offset, totalBytes: 0, chunks: [] };
      this.rxAccum.set(transferId, acc);
    }
    acc.chunks.push(copy);
    acc.totalBytes += copy.byteLength;

    if (acc.totalBytes >= RX_BATCH_BYTES) {
      this.flushAccumulator(transferId);
    }
  }

  private async streamUpload(transferId: string, startOffset: number) {
    const row = await mobileDb.uploadBlobs.get(transferId);
    const file = this.uploadFiles.get(transferId) ?? row?.file;
    const tr = this.transfers.get(transferId);
    if (!file || !tr || !this.dc || this.dc.readyState !== 'open') return;

    this.uploadCancelFlags.set(transferId, false);
    this.uploadAckedOffsets.set(transferId, startOffset);
    void mobileDb.uploadBlobs.update(transferId, { status: 'active' }).catch(() => {});

    let offset = startOffset;

    try {
      while (offset < file.size) {
        if (this.uploadCancelFlags.get(transferId) || !this.dc || this.dc.readyState !== 'open') {
          return;
        }

        if (offset - (this.uploadAckedOffsets.get(transferId) ?? startOffset) >= TX_MAX_INFLIGHT_BYTES) {
          await this.waitForAckWindow(transferId, offset, this.dc);
          if (this.uploadCancelFlags.get(transferId) || !this.dc || this.dc.readyState !== 'open') {
            return;
          }
        }

        const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
        const sliceBuf = await file.slice(offset, end).arrayBuffer();
        const u8 = new Uint8Array(sliceBuf);

        await this.throttler.consume(u8.byteLength);
        if (!this.dc || this.dc.readyState !== 'open') return;

        if (this.dc.bufferedAmount > 4 * 1024 * 1024) {
          await this.waitForLowBuffer(this.dc);
        }
        if (this.uploadCancelFlags.get(transferId) || !this.dc || this.dc.readyState !== 'open') {
          return;
        }

        const frame = encodeFileChunkFrame(transferId, offset, u8);
        const ab = new ArrayBuffer(frame.byteLength);
        new Uint8Array(ab).set(frame);
        this.dc.send(ab);
        offset = end;
        this.updateProgress(tr, offset);
      }

      if (this.uploadCancelFlags.get(transferId) || !this.dc || this.dc.readyState !== 'open') {
        return;
      }

      const hashRes = await getHashRpc().call<{ sha256: string }>({ blob: file });
      this.sendControl({ t: 'complete', transferId, sha256: hashRes.sha256 });
    } catch (err) {
      if (this.dc && this.dc.readyState === 'open') {
        tr.status = 'failed';
        tr.error = err instanceof Error ? err.message : 'فشل الإرسال';
        this.persistTransfer(tr);
        this.notify();
      }
    }
  }

  private async waitForLowBuffer(dc: RTCDataChannel) {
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

  private updateProgress(tr: ActiveTransferView, bytesDone: number) {
    const now = performance.now();
    tr.bytesDone = Math.min(tr.size, bytesDone);
    tr.progressPct = tr.size > 0 ? Math.min(99, Math.round((tr.bytesDone / tr.size) * 100)) : 100;
    tr.updatedAt = new Date().toISOString();

    let st = this.speedTrack.get(tr.transferId);
    if (!st) {
      st = { lastTs: now, lastBytes: tr.bytesDone, emaSpeed: 0 };
      this.speedTrack.set(tr.transferId, st);
    } else if (now - st.lastTs >= 350) {
      const dtSec = (now - st.lastTs) / 1000;
      const inst = (tr.bytesDone - st.lastBytes) / dtSec;
      st.emaSpeed = st.emaSpeed > 0 ? st.emaSpeed * 0.6 + inst * 0.4 : inst;
      st.lastTs = now;
      st.lastBytes = tr.bytesDone;
      tr.speedBps = Math.max(0, Math.round(st.emaSpeed));
      const rem = Math.max(0, tr.size - tr.bytesDone);
      tr.etaSec = tr.speedBps > 0 ? Math.ceil(rem / tr.speedBps) : null;
      this.persistTransfer(tr);
      this.notify();
    }
  }

  private persistTransfer(tr: ActiveTransferView) {
    const row: TransferHistoryRow = {
      transferId: tr.transferId,
      direction: tr.direction,
      name: tr.name,
      size: tr.size,
      folderId: tr.folderId,
      relPath: tr.relPath,
      status: tr.status,
      progressPct: tr.progressPct,
      speedBps: tr.speedBps,
      etaSec: tr.etaSec,
      error: tr.error,
      updatedAt: tr.updatedAt,
    };
    void mobileDb.transfers.put(row);
  }
}

export const fileTransferEngine = new MobileFileTransferEngine();
