import Dexie, { type Table } from 'dexie';
import type { DownloadCatalogItem, PairedDeviceDto, TaskRecord, SyncMutation } from '@jisr/shared';

export interface IdentityRow {
  id: 'me';
  accountId: string;
  deviceId: string;
  token: string;
  phoneName: string;
  timezone: string;
}

export interface KeyPairRow {
  id: 'phone_ecdsa';
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeySpkiB64: string;
}

export interface OutboxMutationRow extends SyncMutation {
  createdAt: string;
}

export interface UploadBlobRow {
  transferId: string;
  file?: File;
  name: string;
  size: number;
  mime: string;
  folderId: string;
  offset: number;
  status: 'queued' | 'active' | 'paused' | 'completed' | 'failed' | 'canceled';
  error?: string;
  updatedAt: string;
}

export interface TransferHistoryRow {
  transferId: string;
  direction: 'upload' | 'download';
  name: string;
  size: number;
  folderId?: string;
  relPath?: string;
  status: 'active' | 'paused' | 'completed' | 'failed' | 'canceled';
  progressPct: number;
  speedBps: number;
  etaSec: number | null;
  error?: string;
  updatedAt: string;
}

export interface LocalSavedFileRow {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string | null;
  blob: Blob;
  source: 'transfer' | 'imported';
  completedAt: string;
}

class JisrMobileDb extends Dexie {
  identity!: Table<IdentityRow, string>;
  keys!: Table<KeyPairRow, string>;
  pairedDesktops!: Table<PairedDeviceDto, string>;
  tasks!: Table<TaskRecord, string>;
  outbox!: Table<OutboxMutationRow, string>;
  syncMeta!: Table<{ id: string; value: number | string }, string>;
  uploadBlobs!: Table<UploadBlobRow, string>;
  transfers!: Table<TransferHistoryRow, string>;
  localFiles!: Table<LocalSavedFileRow, string>;
  downloadsCache!: Table<DownloadCatalogItem, string>;

  constructor() {
    super('jisr_mobile');
    this.version(1).stores({
      identity: 'id',
      keys: 'id',
      pairedDesktops: 'deviceId, pairingId',
      tasks: 'id, date, seriesId, seq, status',
      outbox: 'mutationId, createdAt',
      syncMeta: 'id',
      uploadBlobs: 'transferId, status',
      transfers: 'transferId, updatedAt, status',
    });
    this.version(2).stores({
      identity: 'id',
      keys: 'id',
      pairedDesktops: 'deviceId, pairingId',
      tasks: 'id, date, seriesId, seq, status',
      outbox: 'mutationId, createdAt',
      syncMeta: 'id',
      uploadBlobs: 'transferId, status',
      transfers: 'transferId, updatedAt, status',
      localFiles: 'id, sha256, completedAt',
      downloadsCache: 'id, deviceId, sha256, completedAt',
    });
  }
}

export const mobileDb = new JisrMobileDb();
