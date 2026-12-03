import type { DownloadCatalogItem } from '@jisr/shared';
import { apiFetch, ensurePhoneIdentity, getServerBaseUrl, phoneWs } from './api';
import { mobileDb, type LocalSavedFileRow } from './db';
import { fileTransferEngine } from '../transfer/engine';

async function sha256HexOfBuffer(buf: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(''));
}

export async function triggerNativeSaveOrShare(file: File): Promise<void> {
  try {
    const nav = navigator as Navigator & {
      canShare?: (data?: ShareData) => boolean;
    };
    if (typeof nav.share === 'function' && typeof nav.canShare === 'function' && nav.canShare({ files: [file] })) {
      await nav.share({ files: [file], title: file.name });
      return;
    }
  } catch (err) {
    // User cancelled share sheet — don't trigger duplicate fallback
    if (err instanceof Error && err.name === 'AbortError') return;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export interface UploadToPcResult {
  downloadId: string;
  savedName: string;
  savedPath: string;
  size: number;
  sha256: string | null;
  mime: string;
  desktopName: string;
}

export type VoiceTransferBanner =
  | {
      kind: 'incoming_download';
      downloadId: string;
      name: string;
      size: number;
      mime: string;
      desktopName: string;
      status: 'downloading' | 'ready' | 'error';
      progressPct: number;
      localFile?: File;
      catalogItem?: DownloadCatalogItem;
      error?: string;
    }
  | {
      kind: 'upload_request';
      reqId: string;
      prompt: string;
      destFolder?: string;
      openAfterSave?: boolean;
      status: 'waiting_pick' | 'uploading' | 'done' | 'error';
      progressPct: number;
      currentFileName?: string;
      uploadedNames: string[];
      error?: string;
    };

export interface CatalogDownloadProgress {
  downloadId: string;
  name: string;
  size: number;
  bytesDone: number;
  progressPct: number;
  status: 'active' | 'completed' | 'failed';
  error?: string;
  localFileId?: string;
}

class DownloadsHubService {
  private listeners = new Set<() => void>();
  private activePulls = new Map<string, CatalogDownloadProgress>();
  private wsBound = false;
  private inflightFetch: Promise<{ items: DownloadCatalogItem[]; syncedAt: string; offline: false }> | null = null;
  private voiceBanner: VoiceTransferBanner | null = null;
  private seenPushIds = new Map<string, number>();
  private seenUploadReqIds = new Map<string, number>();
  private uploadCompleteCallbacks = new Map<string, (names: string[], destFolder?: string) => void>();

  init() {
    if (this.wsBound) return;
    this.wsBound = true;
    phoneWs.onMessage((msg) => {
      if (msg.type === 'downloads.changed') {
        void this.fetchCatalogOnly().catch(() => {});
      } else if (msg.type === 'file.push_ready') {
        void this.handleIncomingPcPush({
          downloadId: msg.downloadId,
          name: msg.name,
          size: msg.size,
          mime: msg.mime,
          desktopName: msg.desktopName,
          sha256: msg.sha256 ?? null,
        });
      } else if (msg.type === 'file.upload_request') {
        void this.handleUploadRequest({
          reqId: msg.reqId,
          query: msg.query,
          catalogItemId: msg.catalogItemId,
          destFolder: msg.destFolder,
          openAfterSave: msg.openAfterSave,
          prompt: msg.prompt,
          desktopId: msg.desktopId,
          preview: msg.preview,
        });
      }
    });
  }

  getVoiceBanner(): VoiceTransferBanner | null {
    return this.voiceBanner;
  }

  dismissVoiceBanner() {
    this.voiceBanner = null;
    this.notify();
  }

  registerUploadCompleteCallback(reqId: string, cb: (names: string[], destFolder?: string) => void) {
    this.uploadCompleteCallbacks.set(reqId, cb);
  }

  async handleIncomingPcPush(info: {
    downloadId: string;
    name: string;
    size: number;
    mime: string;
    desktopName: string;
    sha256?: string | null;
  }): Promise<void> {
    const now = Date.now();
    const last = this.seenPushIds.get(info.downloadId);
    if (last && now - last < 15_000) return;
    this.seenPushIds.set(info.downloadId, now);

    const syntheticItem: DownloadCatalogItem = {
      id: info.downloadId,
      accountId: '',
      deviceId: '',
      deviceName: info.desktopName || 'الكمبيوتر',
      deviceKind: 'desktop',
      name: info.name,
      mime: info.mime || 'application/octet-stream',
      size: info.size || 0,
      sha256: info.sha256 ?? null,
      source: 'transfer',
      localRef: null,
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.voiceBanner = {
      kind: 'incoming_download',
      downloadId: info.downloadId,
      name: info.name,
      size: info.size,
      mime: info.mime,
      desktopName: info.desktopName || 'الكمبيوتر',
      status: 'downloading',
      progressPct: 4,
      catalogItem: syntheticItem,
    };
    this.notify();

    // Mirror active download progress into the floating banner
    const unsub = this.subscribe(() => {
      const pull = this.activePulls.get(info.downloadId);
      if (
        pull &&
        this.voiceBanner?.kind === 'incoming_download' &&
        this.voiceBanner.downloadId === info.downloadId &&
        this.voiceBanner.status === 'downloading'
      ) {
        this.voiceBanner = {
          ...this.voiceBanner,
          progressPct: Math.max(4, pull.progressPct),
        };
      }
    });

    try {
      const saved = await this.downloadToPhone(syntheticItem);
      const localFile = new File([saved.blob], saved.name, { type: saved.mime });
      this.voiceBanner = {
        kind: 'incoming_download',
        downloadId: info.downloadId,
        name: saved.name,
        size: saved.size,
        mime: saved.mime,
        desktopName: info.desktopName || 'الكمبيوتر',
        status: 'ready',
        progressPct: 100,
        localFile,
        catalogItem: {
          ...syntheticItem,
          size: saved.size,
          mime: saved.mime,
          sha256: saved.sha256,
        },
      };
      this.notify();
    } catch (err) {
      this.voiceBanner = {
        kind: 'incoming_download',
        downloadId: info.downloadId,
        name: info.name,
        size: info.size,
        mime: info.mime,
        desktopName: info.desktopName || 'الكمبيوتر',
        status: 'error',
        progressPct: 0,
        catalogItem: syntheticItem,
        error: err instanceof Error ? err.message : 'تعذّر تنزيل الملف من الكمبيوتر',
      };
      this.notify();
    } finally {
      unsub();
    }
  }

  async handleUploadRequest(req: {
    reqId: string;
    query?: string;
    catalogItemId?: string | null;
    destFolder?: string | null;
    openAfterSave?: boolean;
    prompt: string;
    desktopId?: string;
    preview?: boolean;
    onComplete?: (names: string[], destFolder?: string) => void;
  }): Promise<void> {
    if (req.onComplete) {
      this.uploadCompleteCallbacks.set(req.reqId, req.onComplete);
    }
    const now = Date.now();
    const last = this.seenUploadReqIds.get(req.reqId);
    if (last && now - last < 15_000) return;
    this.seenUploadReqIds.set(req.reqId, now);

    const destFolder = req.destFolder || undefined;
    const openAfterSave = Boolean(req.openAfterSave);

    // Check if the requested file already exists locally on the phone
    if (req.catalogItemId) {
      try {
        const cat = await this.loadCatalog();
        const found = cat.items.find((x) => x.id === req.catalogItemId);
        if (found) {
          const localFile = await this.findLocalBlobForItem(found);
          if (localFile) {
            this.voiceBanner = {
              kind: 'upload_request',
              reqId: req.reqId,
              prompt: `جارٍ إرسال «${localFile.name}» إلى الكمبيوتر…`,
              destFolder,
              openAfterSave,
              status: 'uploading',
              progressPct: 5,
              currentFileName: localFile.name,
              uploadedNames: [],
            };
            this.notify();

            try {
              const res = await this.uploadFileToPc(localFile, {
                destFolder,
                openAfterSave,
                desktopId: req.desktopId,
                preview: req.preview,
                onProgress: (pct) => {
                  if (this.voiceBanner?.kind === 'upload_request' && this.voiceBanner.reqId === req.reqId) {
                    this.voiceBanner = { ...this.voiceBanner, progressPct: pct };
                    this.notify();
                  }
                },
              });
              this.voiceBanner = {
                kind: 'upload_request',
                reqId: req.reqId,
                prompt: req.preview
                ? `تم إرسال معاينة «${res.savedName}» إلى الكمبيوتر`
                : `تم إرسال «${res.savedName}» إلى الكمبيوتر بنجاح`,
                destFolder,
                openAfterSave,
                status: 'done',
                progressPct: 100,
                currentFileName: res.savedName,
                uploadedNames: [res.savedName],
              };
              this.notify();
              const cb = this.uploadCompleteCallbacks.get(req.reqId);
              if (cb) {
                this.uploadCompleteCallbacks.delete(req.reqId);
                cb([res.savedName], destFolder);
              }
              return;
            } catch (err) {
              this.voiceBanner = {
                kind: 'upload_request',
                reqId: req.reqId,
                prompt: req.prompt,
                destFolder,
                openAfterSave,
                status: 'error',
                progressPct: 0,
                uploadedNames: [],
                error: err instanceof Error ? err.message : 'تعذّر إرسال الملف إلى الكمبيوتر',
              };
              this.notify();
              return;
            }
          }
        }
      } catch {
        // fall through to manual picker
      }
    }

    // A PC asked for a specific phone file: if it is gone, say so instead of opening the picker.
    if (req.desktopId && req.catalogItemId) {
      this.voiceBanner = {
        kind: 'upload_request',
        reqId: req.reqId,
        prompt: req.prompt,
        destFolder,
        openAfterSave,
        status: 'error',
        progressPct: 0,
        uploadedNames: [],
        error: 'الملف لم يعد موجودًا على هذا الجوال',
      };
      this.notify();
      return;
    }

    this.voiceBanner = {
      kind: 'upload_request',
      reqId: req.reqId,
      prompt: req.prompt || 'اختر ملفًا أو صورة من جوالك لإرسالها إلى الكمبيوتر',
      destFolder,
      openAfterSave,
      status: 'waiting_pick',
      progressPct: 0,
      uploadedNames: [],
    };
    this.notify();
  }

  async uploadFilesForActiveRequest(files: FileList | File[]): Promise<void> {
    const arr = Array.from(files);
    if (arr.length === 0) return;

    const current = this.voiceBanner?.kind === 'upload_request' ? this.voiceBanner : null;
    const reqId = current?.reqId || `up_${Date.now()}`;
    const destFolder = current?.destFolder;
    const openAfterSave = current?.openAfterSave;
    const uploadedNames: string[] = [];

    for (let i = 0; i < arr.length; i++) {
      const file = arr[i];
      this.voiceBanner = {
        kind: 'upload_request',
        reqId,
        prompt: arr.length > 1 ? `جارٍ إرسال (${i + 1}/${arr.length}): ${file.name}` : `جارٍ إرسال «${file.name}» إلى الكمبيوتر…`,
        destFolder,
        openAfterSave,
        status: 'uploading',
        progressPct: Math.max(2, Math.round((i / arr.length) * 100)),
        currentFileName: file.name,
        uploadedNames: [...uploadedNames],
      };
      this.notify();

      try {
        const res = await this.uploadFileToPc(file, {
          destFolder,
          openAfterSave,
          onProgress: (filePct) => {
            const overall = Math.round(((i + filePct / 100) / arr.length) * 100);
            if (this.voiceBanner?.kind === 'upload_request' && this.voiceBanner.reqId === reqId) {
              this.voiceBanner = {
                ...this.voiceBanner,
                progressPct: Math.max(2, Math.min(99, overall)),
              };
              this.notify();
            }
          },
        });
        uploadedNames.push(res.savedName);
      } catch (err) {
        this.voiceBanner = {
          kind: 'upload_request',
          reqId,
          prompt: current?.prompt || 'تعذّر إرسال الملف إلى الكمبيوتر',
          destFolder,
          openAfterSave,
          status: 'error',
          progressPct: 0,
          currentFileName: file.name,
          uploadedNames,
          error: err instanceof Error ? err.message : 'تعذّر إرسال الملف إلى الكمبيوتر',
        };
        this.notify();
        return;
      }
    }

    this.voiceBanner = {
      kind: 'upload_request',
      reqId,
      prompt:
        uploadedNames.length === 1
          ? `تم إرسال «${uploadedNames[0]}» وحفظه على الكمبيوتر بنجاح`
          : `تم إرسال ${uploadedNames.length} ملفات وحفظها على الكمبيوتر بنجاح`,
      destFolder,
      openAfterSave,
      status: 'done',
      progressPct: 100,
      uploadedNames,
    };
    this.notify();

    const cb = this.uploadCompleteCallbacks.get(reqId);
    if (cb) {
      this.uploadCompleteCallbacks.delete(reqId);
      cb(uploadedNames, destFolder);
    }
  }

  async uploadFileToPc(
    file: File,
    opts?: {
      destFolder?: string;
      openAfterSave?: boolean;
      desktopId?: string;
      preview?: boolean;
      onProgress?: (pct: number) => void;
    }
  ): Promise<UploadToPcResult> {
    const uploadId = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const CHUNK_SIZE = 1_536_000; // 1.5 MB raw -> ~2 MB base64 per HTTPS request
    const total = file.size;
    let offset = 0;
    let finalRes: UploadToPcResult | null = null;

    if (total === 0) {
      const res = await apiFetch<UploadToPcResult & { ok: boolean; completed: boolean }>(
        '/api/downloads/upload-to-pc',
        {
          method: 'POST',
          body: JSON.stringify({
            uploadId,
            name: file.name,
            mime: file.type || 'application/octet-stream',
            offset: 0,
            b64: '',
            eof: true,
            destFolder: opts?.destFolder,
            openAfterSave: opts?.openAfterSave,
            desktopId: opts?.desktopId,
            preview: opts?.preview,
          }),
        }
      );
      finalRes = res;
      opts?.onProgress?.(100);
    } else {
      while (offset < total) {
        const end = Math.min(total, offset + CHUNK_SIZE);
        const sliceBuf = await file.slice(offset, end).arrayBuffer();
        const b64 = uint8ToBase64(new Uint8Array(sliceBuf));
        const eof = end >= total;

        const res = await apiFetch<UploadToPcResult & { ok: boolean; completed: boolean }>(
          '/api/downloads/upload-to-pc',
          {
            method: 'POST',
            body: JSON.stringify({
              uploadId,
              name: file.name,
              mime: file.type || 'application/octet-stream',
              offset,
              b64,
              eof,
              destFolder: opts?.destFolder,
              openAfterSave: opts?.openAfterSave,
              desktopId: opts?.desktopId,
              preview: opts?.preview,
            }),
          }
        );

        offset = end;
        opts?.onProgress?.(Math.min(eof ? 100 : 99, Math.round((offset / total) * 100)));
        if (eof) {
          finalRes = res;
        }
      }
    }

    if (!finalRes) {
      throw new Error('لم يكتمل رفع الملف إلى الكمبيوتر');
    }
    if (opts?.preview) return finalRes; // preview copies are not transfers

    const completedAt = new Date().toISOString();
    await mobileDb.transfers.put({
      transferId: finalRes.downloadId || uploadId,
      direction: 'upload',
      name: finalRes.savedName || file.name,
      size: finalRes.size ?? file.size,
      status: 'completed',
      progressPct: 100,
      speedBps: 0,
      etaSec: 0,
      updatedAt: completedAt,
    });
    void this.fetchCatalogOnly().catch(() => {});
    return finalRes;
  }

  subscribe(fn: () => void): () => void {
    this.init();
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  getActivePulls(): CatalogDownloadProgress[] {
    return Array.from(this.activePulls.values());
  }

  getActivePull(downloadId: string): CatalogDownloadProgress | undefined {
    return this.activePulls.get(downloadId);
  }

  async loadCatalog(): Promise<{ items: DownloadCatalogItem[]; syncedAt: string | null; offline: boolean }> {
    try {
      return await this.syncFromServer();
    } catch {
      const cached = await mobileDb.downloadsCache.orderBy('completedAt').reverse().toArray();
      const meta = await mobileDb.syncMeta.get('downloads_synced_at');
      const localRows = await mobileDb.localFiles.toArray();
      const me = await mobileDb.identity.get('me');

      // Ensure any offline-imported files also appear in offline catalog
      const byRef = new Set(cached.map((c) => c.localRef).filter(Boolean));
      const extras: DownloadCatalogItem[] = localRows
        .filter((lf) => !byRef.has(`idb:${lf.id}`))
        .map((lf) => ({
          id: lf.id,
          accountId: me?.accountId || '',
          deviceId: me?.deviceId || 'phone',
          deviceName: me?.phoneName || 'جوالي',
          deviceKind: 'phone' as const,
          name: lf.name,
          mime: lf.mime,
          size: lf.size,
          sha256: lf.sha256,
          source: lf.source,
          localRef: `idb:${lf.id}`,
          completedAt: lf.completedAt,
          updatedAt: lf.completedAt,
        }));

      const merged = [...extras, ...cached].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
      return {
        items: merged,
        syncedAt: meta ? String(meta.value) : null,
        offline: true,
      };
    }
  }

  async fetchCatalogOnly(): Promise<{ items: DownloadCatalogItem[]; syncedAt: string; offline: false }> {
    if (this.inflightFetch) return this.inflightFetch;
    this.inflightFetch = (async () => {
      const res = await apiFetch<{ items: DownloadCatalogItem[]; syncedAt: string }>('/api/downloads');
      await mobileDb.transaction('rw', mobileDb.downloadsCache, mobileDb.syncMeta, async () => {
        await mobileDb.downloadsCache.clear();
        if (res.items.length > 0) {
          await mobileDb.downloadsCache.bulkPut(res.items);
        }
        await mobileDb.syncMeta.put({ id: 'downloads_synced_at', value: res.syncedAt });
      });
      this.notify();
      return { items: res.items, syncedAt: res.syncedAt, offline: false as const };
    })().finally(() => {
      this.inflightFetch = null;
    });
    return this.inflightFetch;
  }

  async syncFromServer(pushLocal = false): Promise<{ items: DownloadCatalogItem[]; syncedAt: string; offline: false }> {
    if (pushLocal) {
      const localRows = await mobileDb.localFiles.toArray();
      if (localRows.length > 0) {
        await apiFetch('/api/downloads/upsert', {
          method: 'POST',
          body: JSON.stringify({
            items: localRows.map((lf) => ({
              name: lf.name,
              mime: lf.mime,
              size: lf.size,
              sha256: lf.sha256,
              source: lf.source,
              localRef: `idb:${lf.id}`,
              completedAt: lf.completedAt,
            })),
          }),
        }).catch(() => {});
      }
    }
    return this.fetchCatalogOnly();
  }

  async registerVerifiedOpfsDownload(params: {
    transferId: string;
    name: string;
    mime: string;
    size: number;
    sha256: string;
  }): Promise<void> {
    const completedAt = new Date().toISOString();
    await apiFetch('/api/downloads/upsert', {
      method: 'POST',
      body: JSON.stringify({
        items: [
          {
            name: params.name,
            mime: params.mime || 'application/octet-stream',
            size: params.size,
            sha256: params.sha256,
            source: 'transfer',
            localRef: `opfs:${params.transferId}`,
            completedAt,
          },
        ],
      }),
    }).catch(() => {});
    await this.syncFromServer().catch(() => {});
  }

  async importFilesFromPicker(files: File[]): Promise<void> {
    for (const f of files) {
      const buf = await f.arrayBuffer();
      const sha256 = await sha256HexOfBuffer(buf);
      const existing = await mobileDb.localFiles.where('sha256').equals(sha256).first();
      const completedAt = new Date().toISOString();
      const id = existing?.id || crypto.randomUUID();
      const row: LocalSavedFileRow = {
        id,
        name: f.name,
        mime: f.type || 'application/octet-stream',
        size: f.size,
        sha256,
        blob: new Blob([buf], { type: f.type || 'application/octet-stream' }),
        source: 'imported',
        completedAt,
      };
      await mobileDb.localFiles.put(row);
    }
    await this.syncFromServer(true).catch(() => {});
    this.notify();
  }

  async findLocalBlobForItem(item: DownloadCatalogItem): Promise<File | null> {
    // 1. Check direct idb:<id> reference
    if (item.localRef?.startsWith('idb:')) {
      const id = item.localRef.slice(4);
      const row = await mobileDb.localFiles.get(id);
      if (row) return new File([row.blob], row.name, { type: row.mime });
    }

    // 2. Check OPFS transfer reference
    if (item.localRef?.startsWith('opfs:')) {
      const tid = item.localRef.slice(5);
      const opfsFile = await fileTransferEngine.getOpfsSavedFile(tid, item.name, item.mime);
      if (opfsFile) return opfsFile;
    }

    // 3. Check by matching SHA-256 in localFiles (works when viewing a 'availableOnBoth' desktop row offline!)
    if (item.sha256) {
      const bySha = await mobileDb.localFiles.where('sha256').equals(item.sha256.toLowerCase()).first()
        ?? (await mobileDb.localFiles.filter((r) => r.sha256?.toLowerCase() === item.sha256!.toLowerCase()).first());
      if (bySha) {
        return new File([bySha.blob], bySha.name, { type: bySha.mime });
      }
    }

    // 4. Check by exact name + size in localFiles
    const byName = await mobileDb.localFiles
      .filter((r) => r.name === item.name && r.size === item.size)
      .first();
    if (byName) {
      return new File([byName.blob], byName.name, { type: byName.mime });
    }

    return null;
  }

  async fetchPreviewFile(item: DownloadCatalogItem): Promise<File> {
    const local = await this.findLocalBlobForItem(item);
    if (local) return local;

    const id = await ensurePhoneIdentity();
    const res = await fetch(`${getServerBaseUrl()}/api/downloads/${encodeURIComponent(item.id)}/stream`, {
      headers: { Authorization: `Bearer ${id.token}` },
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error((errBody as { error?: string }).error || 'يتطلب اتصال الكمبيوتر لمعاينة هذا الملف');
    }
    const buf = await res.arrayBuffer();
    const mime = res.headers.get('X-File-Mime') || res.headers.get('Content-Type') || item.mime || 'application/octet-stream';
    return new File([buf], item.name, { type: mime });
  }

  async downloadToPhone(item: DownloadCatalogItem): Promise<LocalSavedFileRow> {
    // Check if already downloaded locally with matching SHA-256
    if (item.sha256) {
      const existing = await mobileDb.localFiles
        .filter((r) => r.sha256?.toLowerCase() === item.sha256!.toLowerCase())
        .first();
      if (existing) {
        await this.syncFromServer().catch(() => {});
        return existing;
      }
    }

    const prog: CatalogDownloadProgress = {
      downloadId: item.id,
      name: item.name,
      size: item.size,
      bytesDone: 0,
      progressPct: 0,
      status: 'active',
    };
    this.activePulls.set(item.id, prog);
    this.notify();

    try {
      const id = await ensurePhoneIdentity();
      const res = await fetch(`${getServerBaseUrl()}/api/downloads/${encodeURIComponent(item.id)}/stream`, {
        headers: { Authorization: `Bearer ${id.token}` },
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error((errBody as { error?: string }).error || 'تعذّر تنزيل الملف من الكمبيوتر');
      }

      const expectedSha = (res.headers.get('X-File-Sha256') || item.sha256 || '').toLowerCase();
      const mime = res.headers.get('X-File-Mime') || res.headers.get('Content-Type') || item.mime || 'application/octet-stream';
      const total = Number(res.headers.get('Content-Length') || item.size || 0);

      const chunks: Uint8Array[] = [];
      let received = 0;

      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            prog.bytesDone = received;
            prog.progressPct = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 50;
            this.notify();
          }
        }
      } else {
        const ab = await res.arrayBuffer();
        chunks.push(new Uint8Array(ab));
        received = ab.byteLength;
      }

      const full = new Uint8Array(received);
      let pos = 0;
      for (const c of chunks) {
        full.set(c, pos);
        pos += c.byteLength;
      }

      const actualSha = await sha256HexOfBuffer(full.buffer);
      if (expectedSha && actualSha.toLowerCase() !== expectedSha) {
        throw new Error('فشل التحقق من سلامة الملف (عدم تطابق SHA-256)');
      }

      // Deduplicate by verified SHA-256 before writing
      const dup = await mobileDb.localFiles
        .filter((r) => r.sha256?.toLowerCase() === actualSha.toLowerCase())
        .first();

      const completedAt = new Date().toISOString();
      const localId = dup?.id || crypto.randomUUID();
      const savedRow: LocalSavedFileRow = {
        id: localId,
        name: item.name,
        mime,
        size: received,
        sha256: actualSha,
        blob: new Blob([full.buffer], { type: mime }),
        source: 'transfer',
        completedAt,
      };
      await mobileDb.localFiles.put(savedRow);

      // Also record in transfer history so Home "آخر عملية نقل" reflects it
      await mobileDb.transfers.put({
        transferId: localId,
        direction: 'download',
        name: item.name,
        size: received,
        status: 'completed',
        progressPct: 100,
        speedBps: 0,
        etaSec: 0,
        updatedAt: completedAt,
      });

      prog.bytesDone = received;
      prog.progressPct = 100;
      prog.status = 'completed';
      prog.localFileId = localId;
      this.notify();

      await this.syncFromServer(true).catch(() => {});
      return savedRow;
    } catch (err) {
      prog.status = 'failed';
      prog.error = err instanceof Error ? err.message : 'فشل التنزيل';
      this.notify();
      throw err;
    }
  }

  async openOnPc(downloadId: string): Promise<void> {
    await apiFetch(`/api/downloads/${encodeURIComponent(downloadId)}/open-on-pc`, {
      method: 'POST',
      body: '{}',
    });
  }
}

export const downloadsHub = new DownloadsHubService();
