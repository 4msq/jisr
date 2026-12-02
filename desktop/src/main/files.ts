import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeKeepBothFilename,
  type FileControlMessage,
} from '@jisr/shared';
import type { SharedFolderConfig } from './state.js';

export function resolveContainedPath(
  rootDir: string,
  relPath: string,
  forCreate = false
): string {
  if (!relPath && !forCreate) {
    return fs.realpathSync(rootDir);
  }
  if (relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new Error('مسار غير مسموح');
  }
  const normalized = relPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.')) {
    throw new Error('محاولة خروج من المجلد المسموح مرفوضة');
  }

  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, ...parts);

  if (!forCreate) {
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new Error('المسار يشير إلى خارج المجلد المشارك');
    }
    return realTarget;
  }

  // Verify parent directory containment for new/target files
  const parent = path.dirname(candidate);
  const realParent = fs.realpathSync(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    throw new Error('مجلد الوجهة يشير إلى خارج المجلد المشارك');
  }
  return path.join(realParent, path.basename(candidate));
}

export function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (!base || base === '.' || base === '..') {
    throw new Error('اسم الملف غير صالح');
  }
  return base;
}

export async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function getFreeBytes(dirPath: string): number {
  const st = fs.statfsSync(dirPath);
  return Number(st.bavail) * Number(st.bsize);
}

interface ActiveReceiveState {
  transferId: string;
  name: string;
  size: number;
  destDir: string;
  partPath: string;
  fd: number | null;
  conflictChoice?: 'keep_both' | 'replace' | 'skip';
  restartedOnce?: boolean;
}

interface ActiveSendState {
  transferId: string;
  filePath: string;
  name: string;
  size: number;
  mime: string;
  fd: number | null;
  restartedOnce?: boolean;
}

export class PcFileService {
  private receives = new Map<string, ActiveReceiveState>();
  private sends = new Map<string, ActiveSendState>();
  private stateFilePath: string | null;

  constructor(
    private getFolders: () => SharedFolderConfig[],
    private hasFilesPermission: () => boolean,
    userDataDir?: string
  ) {
    this.stateFilePath = userDataDir ? path.join(userDataDir, 'jisr-file-state.json') : null;
  }

  getRootsMessage(reqId: string): FileControlMessage {
    const folders = this.getFolders();
    return {
      t: 'roots_res',
      reqId,
      roots: folders.map((f) => ({
        id: f.id,
        label: f.label,
        allowReceive: f.allowReceive,
        allowBrowse: f.allowBrowse,
      })),
    };
  }

  listFolder(reqId: string, folderId: string, relPath: string): FileControlMessage {
    if (!this.hasFilesPermission()) {
      return { t: 'list_res', reqId, ok: false, error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال' };
    }
    const folder = this.getFolders().find((f) => f.id === folderId);
    if (!folder || !folder.allowBrowse) {
      return { t: 'list_res', reqId, ok: false, error: 'التصفح غير مسموح لهذا المجلد' };
    }
    try {
      const targetDir = resolveContainedPath(folder.path, relPath, false);
      const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
      const entries = dirents
        .filter((d) => !d.name.startsWith('.'))
        .map((d) => {
          const full = path.join(targetDir, d.name);
          let size = 0;
          let modifiedAt = new Date().toISOString();
          try {
            const st = fs.statSync(full);
            size = st.size;
            modifiedAt = st.mtime.toISOString();
          } catch {
            // ignore
          }
          return { name: d.name, isDir: d.isDirectory(), size, modifiedAt };
        })
        .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'ar'));
      return { t: 'list_res', reqId, ok: true, entries };
    } catch (err) {
      return {
        t: 'list_res',
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : 'تعذر قراءة المجلد',
      };
    }
  }

  handleIncomingOffer(
    msg: Extract<FileControlMessage, { t: 'offer' }>
  ): FileControlMessage {
    if (!this.hasFilesPermission()) {
      return { t: 'reject', transferId: msg.transferId, reason: 'صلاحية نقل الملفات غير مفعلة' };
    }
    const folders = this.getFolders();
    const folder =
      (msg.folderId ? folders.find((f) => f.id === msg.folderId) : undefined) ??
      folders.find((f) => f.allowReceive);

    if (!folder || !folder.allowReceive) {
      return { t: 'reject', transferId: msg.transferId, reason: 'لا يوجد مجلد مسموح لاستقبال الملفات' };
    }

    try {
      fs.mkdirSync(folder.path, { recursive: true });
      const safeName = sanitizeFilename(msg.name);
      const destDir = resolveContainedPath(folder.path, msg.relPath || '', false);
      const targetPath = path.join(destDir, safeName);
      const partPath = path.join(destDir, `.${safeName}.${msg.transferId}.part`);

      let existingPartSize = 0;
      if (fs.existsSync(partPath)) {
        existingPartSize = fs.statSync(partPath).size;
      }

      const remaining = Math.max(0, msg.size - existingPartSize);
      const freeBytes = getFreeBytes(destDir);
      if (freeBytes < remaining + 1024 * 1024) {
        return {
          t: 'reject',
          transferId: msg.transferId,
          reason: 'مساحة التخزين غير كافية على الكمبيوتر',
        };
      }

      const prevState = this.receives.get(msg.transferId);
      const fd = prevState?.fd ?? null;
      const state: ActiveReceiveState = {
        transferId: msg.transferId,
        name: safeName,
        size: msg.size,
        destDir,
        partPath,
        fd,
        conflictChoice: prevState?.conflictChoice,
        restartedOnce: prevState?.restartedOnce,
      };
      this.receives.set(msg.transferId, state);

      // If target exists and no conflict choice yet, ask user
      if (fs.existsSync(targetPath) && !state.conflictChoice && existingPartSize === 0) {
        const st = fs.statSync(targetPath);
        return {
          t: 'conflict',
          transferId: msg.transferId,
          existingName: safeName,
          existingSize: st.size,
        };
      }

      if (state.fd === null) {
        state.fd = fs.openSync(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
      }
      this.saveStateSnapshot();
      return { t: 'accept', transferId: msg.transferId, offset: existingPartSize };
    } catch (err) {
      return {
        t: 'reject',
        transferId: msg.transferId,
        reason: err instanceof Error ? err.message : 'تعذر بدء استقبال الملف',
      };
    }
  }

  handleConflictChoice(transferId: string, choice: 'keep_both' | 'replace' | 'skip'): FileControlMessage {
    const state = this.receives.get(transferId);
    if (!state) {
      return { t: 'reject', transferId, reason: 'عملية النقل غير موجودة' };
    }
    if (choice === 'skip') {
      this.cleanupReceive(transferId, true);
      return { t: 'cancel', transferId };
    }
    state.conflictChoice = choice;
    const offset = fs.existsSync(state.partPath) ? fs.statSync(state.partPath).size : 0;
    if (state.fd === null) {
      state.fd = fs.openSync(state.partPath, fs.existsSync(state.partPath) ? 'r+' : 'w+');
    }
    this.saveStateSnapshot();
    return { t: 'accept', transferId, offset };
  }

  writeReceiveChunk(transferId: string, offset: number, data: Uint8Array): boolean {
    const state = this.receives.get(transferId);
    if (!state) return false;
    if (state.fd === null) {
      state.fd = fs.openSync(state.partPath, fs.existsSync(state.partPath) ? 'r+' : 'w+');
    }
    fs.writeSync(state.fd, data, 0, data.byteLength, offset);
    return true;
  }

  async finalizeReceive(transferId: string, expectedSha256: string): Promise<FileControlMessage> {
    const state = this.receives.get(transferId);
    if (!state) {
      return { t: 'reject', transferId, reason: 'عملية النقل غير موجودة' };
    }

    if (state.fd !== null) {
      fs.fsyncSync(state.fd);
      fs.closeSync(state.fd);
      state.fd = null;
    }

    const actualHash = await hashFileSha256(state.partPath);
    if (actualHash.toLowerCase() !== expectedSha256.toLowerCase()) {
      try {
        fs.unlinkSync(state.partPath);
      } catch {
        // ignore
      }
      if (!state.restartedOnce) {
        state.restartedOnce = true;
        return { t: 'hash_mismatch', transferId };
      }
      this.receives.delete(transferId);
      return { t: 'reject', transferId, reason: 'فشل التحقق من سلامة الملف بعد إعادة المحاولة' };
    }

    // Re-check conflict at rename time
    let finalName = state.name;
    let finalPath = path.join(state.destDir, finalName);
    if (fs.existsSync(finalPath)) {
      if (state.conflictChoice === 'replace') {
        // overwrite existing
      } else {
        // default safe rename ('keep_both' or new file appeared mid-transfer)
        finalName = makeKeepBothFilename(state.name, (c) => fs.existsSync(path.join(state.destDir, c)));
        finalPath = path.join(state.destDir, finalName);
      }
    }

    fs.renameSync(state.partPath, finalPath);
    this.receives.delete(transferId);
    this.saveStateSnapshot();
    return { t: 'verified', transferId, savedName: finalName, savedPath: finalPath };
  }

  cancelReceive(transferId: string) {
    this.cleanupReceive(transferId, true);
  }

  private cleanupReceive(transferId: string, deletePart: boolean) {
    const state = this.receives.get(transferId);
    if (!state) return;
    if (state.fd !== null) {
      try {
        fs.closeSync(state.fd);
      } catch {
        // ignore
      }
      state.fd = null;
    }
    if (deletePart) {
      try {
        fs.unlinkSync(state.partPath);
      } catch {
        // ignore
      }
    }
    this.receives.delete(transferId);
    this.saveStateSnapshot();
  }

  // Outbound PC -> Phone
  prepareDownloadFromBrowse(
    folderId: string,
    relPath: string,
    transferId: string
  ): { ok: true; offer: Extract<FileControlMessage, { t: 'offer' }> } | { ok: false; error: string } {
    if (!this.hasFilesPermission()) {
      return { ok: false, error: 'صلاحية نقل الملفات غير مفعلة' };
    }
    const folder = this.getFolders().find((f) => f.id === folderId);
    if (!folder || !folder.allowBrowse) {
      return { ok: false, error: 'التصفح غير مسموح لهذا المجلد' };
    }
    try {
      const fullPath = resolveContainedPath(folder.path, relPath, false);
      const st = fs.statSync(fullPath);
      if (!st.isFile()) {
        return { ok: false, error: 'العنصر المحدد ليس ملفًا' };
      }
      const name = path.basename(fullPath);
      this.sends.set(transferId, {
        transferId,
        filePath: fullPath,
        name,
        size: st.size,
        mime: 'application/octet-stream',
        fd: null,
      });
      return {
        ok: true,
        offer: {
          t: 'offer',
          transferId,
          direction: 'download',
          name,
          size: st.size,
          mime: 'application/octet-stream',
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'تعذر الوصول للملف' };
    }
  }

  preparePushFile(filePath: string, transferId: string): Extract<FileControlMessage, { t: 'offer' }> {
    const st = fs.statSync(filePath);
    const name = path.basename(filePath);
    this.sends.set(transferId, {
      transferId,
      filePath,
      name,
      size: st.size,
      mime: 'application/octet-stream',
      fd: null,
    });
    return {
      t: 'offer',
      transferId,
      direction: 'download',
      name,
      size: st.size,
      mime: 'application/octet-stream',
    };
  }

  readSendChunk(transferId: string, offset: number, length: number): Uint8Array {
    const state = this.sends.get(transferId);
    if (!state) throw new Error('Transfer not found');
    if (state.fd === null) {
      state.fd = fs.openSync(state.filePath, 'r');
    }
    const toRead = Math.min(length, Math.max(0, state.size - offset));
    if (toRead <= 0) return new Uint8Array(0);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(state.fd, buf, 0, toRead, offset);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  }

  async getSendSha256(transferId: string): Promise<string> {
    const state = this.sends.get(transferId);
    if (!state) throw new Error('Transfer not found');
    return hashFileSha256(state.filePath);
  }

  finishSend(transferId: string) {
    const state = this.sends.get(transferId);
    if (!state) return;
    if (state.fd !== null) {
      try {
        fs.closeSync(state.fd);
      } catch {
        // ignore
      }
      state.fd = null;
    }
    this.sends.delete(transferId);
  }

  dispose() {
    for (const id of Array.from(this.receives.keys())) {
      const st = this.receives.get(id);
      if (st?.fd !== null && st?.fd !== undefined) {
        try { fs.closeSync(st.fd); } catch {}
        st.fd = null;
      }
    }
    for (const id of Array.from(this.sends.keys())) {
      this.finishSend(id);
    }
  }

  private saveStateSnapshot() {
    if (!this.stateFilePath) return;
    try {
      const snap = Array.from(this.receives.values()).map((r) => ({
        transferId: r.transferId,
        name: r.name,
        size: r.size,
        partPath: r.partPath,
      }));
      fs.writeFileSync(this.stateFilePath, JSON.stringify(snap, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }
}
