import { app, safeStorage } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DesktopTheme, DevicePermissions, DownloadCatalogItem, HudAnchorPosition } from '@jisr/shared';

export interface HudWindowPlacement {
  position: HudAnchorPosition;
  x?: number | null;
  y?: number | null;
  monitor?: number;
  opacity?: number;
  alwaysOnTop?: boolean;
  forceVisible?: boolean;
  hiddenByUser?: boolean;
  title?: string;
  buttons?: string[];
}

export interface DesktopHudLayout {
  voicePill: HudWindowPlacement;
  jarvisHud: HudWindowPlacement;
}

export interface LocalPairingRecord {
  pairingId: string;
  accountId?: string;
  phoneId: string;
  phoneName: string;
  phonePublicKey: string;
  permissions: DevicePermissions;
  lastSessionAt: string | null;
}

export interface SharedFolderConfig {
  id: string;
  label: string;
  path: string;
  allowReceive: boolean;
  allowBrowse: boolean;
}

export interface DesktopStateData {
  serverUrl: string;
  desktopId: string | null;
  desktopName: string;
  tokenEncryptedB64: string | null;
  tokenPlainFallback: string | null;
  privateKeyEncryptedB64: string | null;
  privateKeyPlainFallback: string | null;
  publicKeySpkiB64: string | null;
  pairings: LocalPairingRecord[];
  sharedFolders: SharedFolderConfig[];
  winDownloadsEnabled?: boolean;
  customWinDownloadsDir?: string | null;
  theme?: DesktopTheme;
  assistantFullControl?: boolean;
  firstRunConsentAccepted?: boolean;
  hudLayout?: DesktopHudLayout;
  cachedDownloads?: DownloadCatalogItem[];
  lastDownloadsSyncAt?: string | null;
}

function getDefaultSharedFolders(): SharedFolderConfig[] {
  const dlDir = path.join(os.homedir(), 'Downloads', 'من الجوال');
  try {
    fs.mkdirSync(dlDir, { recursive: true });
  } catch {
    // ignore
  }
  return [
    {
      id: 'default-downloads',
      label: 'تنزيلات الجوال',
      path: dlDir,
      allowReceive: true,
      allowBrowse: false,
    },
  ];
}

function protectString(plain: string): { enc: string | null; raw: string | null } {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { enc: safeStorage.encryptString(plain).toString('base64'), raw: null };
    }
  } catch {
    // fallback if safeStorage unavailable
  }
  return { enc: null, raw: plain };
}

function unprotectString(enc: string | null, raw: string | null): string | null {
  if (enc) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(enc, 'base64'));
      }
    } catch {
      return null;
    }
  }
  return raw;
}

export class DesktopStateStore {
  private filePath: string;
  private data: DesktopStateData;

  constructor(customDir?: string) {
    const dir = customDir || app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, 'jisr-desktop-state.json');
    this.data = this.loadOrInit();
  }

  private loadOrInit(): DesktopStateData {
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as DesktopStateData;
        if (!parsed.sharedFolders || parsed.sharedFolders.length === 0) {
          parsed.sharedFolders = getDefaultSharedFolders();
        }
        return parsed;
      } catch {
        // reinit if corrupted
      }
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const pubB64 = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
    const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    const privProt = protectString(privPem);

    const init: DesktopStateData = {
      serverUrl: process.env.JISR_SERVER_URL || 'http://127.0.0.1:3456',
      desktopId: null,
      desktopName: os.hostname() || 'كمبيوتري',
      tokenEncryptedB64: null,
      tokenPlainFallback: null,
      privateKeyEncryptedB64: privProt.enc,
      privateKeyPlainFallback: privProt.raw,
      publicKeySpkiB64: pubB64,
      pairings: [],
      sharedFolders: getDefaultSharedFolders(),
    };
    this.saveData(init);
    return init;
  }

  private saveData(d: DesktopStateData) {
    fs.writeFileSync(this.filePath, JSON.stringify(d, null, 2), 'utf8');
  }

  getData(): DesktopStateData {
    return this.data;
  }

  getServerUrl(): string {
    const saved = (this.data.serverUrl || '').trim();
    // If the user explicitly saved a permanent Cloud Server URL (non-loopback),
    // ALWAYS keep connecting to it even when local launchers pass JISR_SERVER_URL=127.0.0.1!
    if (saved && /^https?:\/\//i.test(saved) && !/\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(saved)) {
      return saved;
    }
    return process.env.JISR_SERVER_URL || saved || 'http://127.0.0.1:3456';
  }

  setServerUrl(url: string) {
    this.data.serverUrl = url.replace(/\/+$/, '');
    this.saveData(this.data);
  }

  getToken(): string | null {
    return unprotectString(this.data.tokenEncryptedB64, this.data.tokenPlainFallback);
  }

  setRegistration(desktopId: string, token: string) {
    const prot = protectString(token);
    this.data.desktopId = desktopId;
    this.data.tokenEncryptedB64 = prot.enc;
    this.data.tokenPlainFallback = prot.raw;
    this.saveData(this.data);
  }

  getPublicKeySpkiB64(): string {
    return this.data.publicKeySpkiB64!;
  }

  signMessage(message: string): string {
    const pem = unprotectString(this.data.privateKeyEncryptedB64, this.data.privateKeyPlainFallback);
    if (!pem) throw new Error('Desktop private key unavailable');
    const sig = crypto.sign('sha256', Buffer.from(message, 'utf8'), {
      key: pem,
      dsaEncoding: 'ieee-p1363',
    });
    return sig.toString('base64');
  }

  verifyPhoneSignature(phoneId: string, message: string, sigB64: string): boolean {
    const pairing = this.data.pairings.find((p) => p.phoneId === phoneId);
    if (!pairing) return false;
    try {
      const keyObj = crypto.createPublicKey({
        key: Buffer.from(pairing.phonePublicKey, 'base64'),
        format: 'der',
        type: 'spki',
      });
      return crypto.verify(
        'sha256',
        Buffer.from(message, 'utf8'),
        { key: keyObj, dsaEncoding: 'ieee-p1363' },
        Buffer.from(sigB64, 'base64')
      );
    } catch {
      return false;
    }
  }

  getPairings(): LocalPairingRecord[] {
    return this.data.pairings;
  }

  upsertPairing(rec: LocalPairingRecord) {
    const idx = this.data.pairings.findIndex((p) => p.pairingId === rec.pairingId || p.phoneId === rec.phoneId);
    if (idx >= 0) {
      this.data.pairings[idx] = rec;
    } else {
      this.data.pairings.push(rec);
    }
    this.saveData(this.data);
  }

  replacePairings(list: LocalPairingRecord[]) {
    this.data.pairings = list;
    this.saveData(this.data);
  }

  removePairing(pairingId: string) {
    this.data.pairings = this.data.pairings.filter((p) => p.pairingId !== pairingId);
    this.saveData(this.data);
  }

  getSharedFolders(): SharedFolderConfig[] {
    return this.data.sharedFolders;
  }

  setSharedFolders(folders: SharedFolderConfig[]) {
    this.data.sharedFolders = folders;
    this.saveData(this.data);
  }

  getWinDownloadsConfig(): { enabled: boolean; dir: string } {
    const dir = this.data.customWinDownloadsDir || path.join(os.homedir(), 'Downloads');
    return { enabled: Boolean(this.data.winDownloadsEnabled), dir };
  }

  setWinDownloadsConfig(enabled: boolean, customDir?: string | null) {
    this.data.winDownloadsEnabled = enabled;
    if (customDir !== undefined) {
      this.data.customWinDownloadsDir = customDir;
    }
    this.saveData(this.data);
  }

  getTheme(): DesktopTheme {
    const t = this.data.theme;
    return t === 'light' || t === 'najdi' || t === 'gazelle' ? t : 'dark';
  }

  setTheme(theme: DesktopTheme) {
    this.data.theme = theme;
    this.saveData(this.data);
  }

  getAssistantFullControl(): boolean {
    return this.data.assistantFullControl !== false;
  }

  setAssistantFullControl(enabled: boolean) {
    this.data.assistantFullControl = enabled;
    this.saveData(this.data);
  }

  isFirstRunConsentAccepted(): boolean {
    return Boolean(this.data.firstRunConsentAccepted);
  }

  acceptFirstRunConsent(assistantFullControl: boolean) {
    this.data.firstRunConsentAccepted = true;
    this.data.assistantFullControl = assistantFullControl;
    this.saveData(this.data);
  }

  getCachedDownloads(): { items: DownloadCatalogItem[]; syncedAt: string | null } {
    return {
      items: this.data.cachedDownloads || [],
      syncedAt: this.data.lastDownloadsSyncAt || null,
    };
  }

  setCachedDownloads(items: DownloadCatalogItem[], syncedAt: string) {
    this.data.cachedDownloads = items.slice(0, 200);
    this.data.lastDownloadsSyncAt = syncedAt;
    this.saveData(this.data);
  }

  getHudLayout(): DesktopHudLayout {
    const def: DesktopHudLayout = {
      voicePill: { position: 'top-right', monitor: 1, opacity: 1, alwaysOnTop: true, forceVisible: false, hiddenByUser: false },
      jarvisHud: {
        position: 'top-right',
        monitor: 1,
        opacity: 1,
        alwaysOnTop: true,
        title: 'لوحة جسر',
        buttons: ['work', 'gaming', 'away', 'sleep'],
      },
    };
    return {
      voicePill: { ...def.voicePill, ...(this.data.hudLayout?.voicePill || {}) },
      jarvisHud: { ...def.jarvisHud, ...(this.data.hudLayout?.jarvisHud || {}) },
    };
  }

  updateHudPlacement(key: 'voicePill' | 'jarvisHud', patch: Partial<HudWindowPlacement>): DesktopHudLayout {
    const cur = this.getHudLayout();
    const next: DesktopHudLayout = {
      ...cur,
      [key]: { ...cur[key], ...patch },
    };
    this.data.hudLayout = next;
    this.saveData(this.data);
    return next;
  }

  resetHudLayout(): DesktopHudLayout {
    this.data.hudLayout = {
      voicePill: { position: 'top-right', x: null, y: null, monitor: 1, opacity: 1, alwaysOnTop: true, forceVisible: false, hiddenByUser: false },
      jarvisHud: {
        position: 'top-right',
        x: null,
        y: null,
        monitor: 1,
        opacity: 1,
        alwaysOnTop: true,
        title: 'لوحة جسر',
        buttons: ['work', 'gaming', 'away', 'sleep'],
      },
    };
    this.saveData(this.data);
    return this.data.hudLayout;
  }
}
