import { mobileDb, type IdentityRow } from './db';
import { getOrCreatePhoneKeyPair, signWithPhoneKey } from './keys';
import type {
  PairedDeviceDto,
  PcQuickCommand,
  WsClientMessage,
  WsServerMessage,
  AccountSettings,
} from '@jisr/shared';

export interface ApiError extends Error {
  status?: number;
}

const SERVER_BASE_KEY = 'jisr_server_base_url';

export function getServerBaseUrl(): string {
  try {
    const saved = localStorage.getItem(SERVER_BASE_KEY)?.trim();
    if (saved) return saved.replace(/\/+$/, '');
  } catch {
    // ignore
  }
  return '';
}

export function setServerBaseUrl(url: string | null) {
  try {
    if (!url || !url.trim()) {
      localStorage.removeItem(SERVER_BASE_KEY);
    } else {
      localStorage.setItem(SERVER_BASE_KEY, url.trim().replace(/\/+$/, ''));
    }
    phoneWs.reconnectNow();
  } catch {
    // ignore
  }
}

export function resolveApiUrl(urlPath: string): string {
  if (/^https?:\/\//i.test(urlPath)) return urlPath;
  const base = getServerBaseUrl();
  return base ? `${base}${urlPath}` : urlPath;
}

const IDENTITY_BACKUP_KEY = 'jisr_identity_backup_v1';

function backupIdentity(row: IdentityRow) {
  try {
    localStorage.setItem(IDENTITY_BACKUP_KEY, JSON.stringify(row));
  } catch {
    // ignore storage quota
  }
}

function readBackupIdentity(): IdentityRow | null {
  try {
    const raw = localStorage.getItem(IDENTITY_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as IdentityRow;
    if (parsed && parsed.token && parsed.deviceId && parsed.accountId) {
      return { ...parsed, id: 'me' };
    }
  } catch {
    // ignore
  }
  return null;
}

function consumeLinkTokenFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get('link')?.trim();
    if (!token) return null;
    url.searchParams.delete('link');
    const clean = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, '', clean || '/');
    return token;
  } catch {
    return null;
  }
}

let initPromise: Promise<IdentityRow> | null = null;
let cachedIdentity: IdentityRow | null = null;

async function claimTransferToken(linkToken: string, existingName?: string): Promise<IdentityRow | null> {
  try {
    const kp = await getOrCreatePhoneKeyPair();
    const phoneName = existingName?.trim() || 'آيفوني';
    const res = await fetch(resolveApiUrl('/api/devices/link-claim'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: linkToken,
        phonePublicKey: kp.publicKeySpkiB64,
        phoneName,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      accountId: string;
      deviceId: string;
      token: string;
      timezone: string;
    };
    const row: IdentityRow = {
      id: 'me',
      accountId: data.accountId,
      deviceId: data.deviceId,
      token: data.token,
      phoneName,
      timezone: data.timezone || 'Asia/Riyadh',
    };
    await mobileDb.identity.put(row);
    await mobileDb.pairedDesktops.clear();
    backupIdentity(row);
    cachedIdentity = row;
    return row;
  } catch {
    return null;
  }
}

export function ensurePhoneIdentity(): Promise<IdentityRow> {
  // Check cross-origin link transfer token (?link=TOKEN) synchronously before returning cached identity
  const linkToken = consumeLinkTokenFromUrl();
  if (!linkToken && cachedIdentity) {
    return Promise.resolve(cachedIdentity);
  }
  if (!linkToken && initPromise) {
    return initPromise;
  }

  // Assign initPromise SYNCHRONOUSLY before any await so concurrent callers on boot
  // (AppShell WS + Home fetchDevices + Tasks sync) NEVER create duplicate phone devices!
  const promise = (async (): Promise<IdentityRow> => {
    if (linkToken) {
      const prev = cachedIdentity ?? (await mobileDb.identity.get('me')) ?? readBackupIdentity();
      const claimed = await claimTransferToken(linkToken, prev?.phoneName);
      if (claimed) {
        setTimeout(() => phoneWs.reconnectNow(), 0);
        return claimed;
      }
      if (prev) {
        await mobileDb.identity.put(prev);
        backupIdentity(prev);
        cachedIdentity = prev;
        return prev;
      }
      const created = await createNewPhoneIdentity();
      cachedIdentity = created;
      return created;
    }

    const existing = await mobileDb.identity.get('me');
    if (existing) {
      backupIdentity(existing);
      cachedIdentity = existing;
      return existing;
    }

    const backup = readBackupIdentity();
    if (backup) {
      const existingKey = await mobileDb.keys.get('phone_ecdsa');
      if (existingKey) {
        await mobileDb.identity.put(backup);
        cachedIdentity = backup;
        return backup;
      }
      // Never restore an orphaned token without its matching private key (would fail signature checks)
      try {
        localStorage.removeItem(IDENTITY_BACKUP_KEY);
      } catch {
        // ignore
      }
    }

    const created = await createNewPhoneIdentity();
    cachedIdentity = created;
    return created;
  })();

  initPromise = promise;
  promise.finally(() => {
    if (initPromise === promise) initPromise = null;
  });
  return promise;
}

async function createNewPhoneIdentity(): Promise<IdentityRow> {
  const kp = await getOrCreatePhoneKeyPair();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
  const res = await fetch(resolveApiUrl('/api/accounts'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phoneName: 'آيفوني',
      phonePublicKey: kp.publicKeySpkiB64,
      timezone: tz,
    }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || 'تعذر إنشاء حساب الجهاز');
  }
  const data = await res.json();
  const row: IdentityRow = {
    id: 'me',
    accountId: data.accountId,
    deviceId: data.deviceId,
    token: data.token,
    phoneName: 'آيفوني',
    timezone: data.timezone,
  };
  await mobileDb.identity.put(row);
  backupIdentity(row);
  return row;
}

let reclaimingPhonePromise: Promise<boolean> | null = null;

export async function reclaimPhoneIdentity(): Promise<boolean> {
  if (reclaimingPhonePromise) return reclaimingPhonePromise;
  reclaimingPhonePromise = (async () => {
    try {
      const id = cachedIdentity ?? (await mobileDb.identity.get('me')) ?? readBackupIdentity();
      if (!id || !id.deviceId || !id.token) return false;
      const kp = await getOrCreatePhoneKeyPair();
      const ts = Date.now();
      const sigPayload = `reclaim|phone|${id.deviceId}|${id.accountId || ''}|${ts}`;
      const sig = await signWithPhoneKey(sigPayload);
      const pairedDesktops = await mobileDb.pairedDesktops.toArray().catch(() => []);
      let shortcutKey: string | undefined;
      try {
        shortcutKey = localStorage.getItem('jisr_shortcut_key_backup_v1') || undefined;
      } catch {
        // ignore
      }
      const res = await fetch(resolveApiUrl('/api/devices/reclaim'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'phone',
          deviceId: id.deviceId,
          accountId: id.accountId,
          token: id.token,
          name: id.phoneName || 'آيفوني',
          publicKey: kp.publicKeySpkiB64,
          timezone: id.timezone || 'Asia/Riyadh',
          shortcutKey,
          ts,
          sig,
          pairings: pairedDesktops.map((d) => ({
            pairingId: d.pairingId,
            deviceId: d.deviceId,
            accountId: id.accountId,
            name: d.name,
            publicKey: d.publicKey,
            permissions: d.permissions,
          })),
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  })();
  reclaimingPhonePromise.finally(() => {
    reclaimingPhonePromise = null;
  });
  return reclaimingPhonePromise;
}

export async function apiFetch<T = unknown>(urlPath: string, init: RequestInit = {}): Promise<T> {
  const id = await ensurePhoneIdentity();
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${id.token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const method = (init.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 2 : 1;
  let lastErr: unknown = null;
  let triedReclaim = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ac = !init.signal ? new AbortController() : null;
    const timeoutId = ac ? window.setTimeout(() => ac.abort(), 25_000) : null;
    try {
      const res = await fetch(resolveApiUrl(urlPath), {
        ...init,
        headers,
        signal: init.signal ?? ac?.signal,
      });
      if (res.status === 401 && !triedReclaim) {
        triedReclaim = true;
        const reclaimed = await reclaimPhoneIdentity();
        if (reclaimed) {
          attempt = 0; // retry immediately with reclaimed identity
          continue;
        }
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const err = new Error(body.error || `خطأ في الخادم (${res.status})`) as ApiError;
        err.status = res.status;
        throw err;
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      const isApiErr = Boolean((err as ApiError)?.status);
      if (isApiErr || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 450));
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('تعذّر الاتصال بالخادم');
}

export async function mintLinkToken(): Promise<{ token: string; expiresAt: string }> {
  return apiFetch<{ token: string; expiresAt: string }>('/api/devices/link-token', {
    method: 'POST',
    body: '{}',
  });
}

export async function fetchDevices(): Promise<PairedDeviceDto[]> {
  const data = await apiFetch<{ devices: PairedDeviceDto[] }>('/api/devices');
  await mobileDb.pairedDesktops.clear();
  if (data.devices.length > 0) {
    await mobileDb.pairedDesktops.bulkPut(data.devices);
  }
  return data.devices;
}

export async function fetchAccountMe(): Promise<{
  accountId: string;
  deviceId: string;
  deviceName: string;
  timezone: string;
  settings: AccountSettings;
}> {
  return apiFetch('/api/accounts/me');
}

type WsListener = (msg: WsServerMessage) => void;

class PhoneWsClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<WsListener>();
  private statusListeners = new Set<(connected: boolean) => void>();
  private authErrorListeners = new Set<(err: string | null) => void>();
  private wakeListeners = new Set<() => void>();
  private pendingCmds = new Map<
    string,
    { resolve: (res: { ok: boolean; data?: Record<string, unknown>; error?: string }) => void; timer: number }
  >();
  private connected = false;
  private authError: string | null = null;
  private authBlocked = false;
  private reconnectDelayMs = 1500;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongDeadlineTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private connecting = false;
  private lifecycleBound = false;

  constructor() {
    this.bindLifecycleListeners();
  }

  private bindLifecycleListeners() {
    if (this.lifecycleBound || typeof window === 'undefined' || typeof document === 'undefined') return;
    this.lifecycleBound = true;

    const handleResume = () => {
      if (document.visibilityState === 'hidden') return;
      if (this.authBlocked) return;
      this.ensureAliveNow();
      for (const fn of this.wakeListeners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        handleResume();
      }
    });
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('online', () => {
      if (this.authBlocked) return;
      this.reconnectNow();
      for (const fn of this.wakeListeners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    });
  }

  onWake(fn: () => void): () => void {
    this.wakeListeners.add(fn);
    return () => this.wakeListeners.delete(fn);
  }

  onAuthError(fn: (err: string | null) => void): () => void {
    this.authErrorListeners.add(fn);
    fn(this.authError);
    return () => this.authErrorListeners.delete(fn);
  }

  getAuthError(): string | null {
    return this.authError;
  }

  private setAuthError(err: string | null) {
    this.authError = err;
    for (const fn of this.authErrorListeners) fn(err);
  }

  ensureAliveNow() {
    if (this.authBlocked) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      void this.connect();
      return;
    }
    // Probe existing socket immediately after phone unlock to detect half-open dead connections
    try {
      this.ws.send(JSON.stringify({ type: 'ping' } satisfies WsClientMessage));
      this.armPongDeadline(4500);
    } catch {
      this.reconnectNow();
    }
  }

  onMessage(fn: WsListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: (connected: boolean) => void): () => void {
    this.statusListeners.add(fn);
    fn(this.connected);
    return () => this.statusListeners.delete(fn);
  }

  isConnected() {
    return this.connected && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  private clearConnectTimeout() {
    if (this.connectTimeoutTimer !== null) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  reconnectNow() {
    this.authBlocked = false;
    this.reconnectDelayMs = 1500;
    this.setAuthError(null);
    this.clearConnectTimeout();
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      prev.onopen = null;
      prev.onmessage = null;
      prev.onclose = null;
      prev.onerror = null;
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
    this.setConnected(false);
    void this.connect();
  }

  private resolveWsUrl(): string {
    const custom = getServerBaseUrl();
    if (custom && /^https?:\/\//i.test(custom)) {
      return custom.replace(/^http/i, 'ws') + '/ws';
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ type: 'ping' } satisfies WsClientMessage));
        this.armPongDeadline(12_000);
      } catch {
        this.reconnectNow();
      }
    }, 15_000);
  }

  private armPongDeadline(ms: number) {
    this.clearPongDeadline();
    this.pongDeadlineTimer = window.setTimeout(() => {
      this.reconnectNow();
    }, ms);
  }

  private clearPongDeadline() {
    if (this.pongDeadlineTimer !== null) {
      clearTimeout(this.pongDeadlineTimer);
      this.pongDeadlineTimer = null;
    }
  }

  private stopHeartbeat() {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongDeadline();
  }

  async connect() {
    if (this.authBlocked) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.connecting) return;
    this.connecting = true;

    try {
      const id = await ensurePhoneIdentity();
      const ws = new WebSocket(this.resolveWsUrl());
      this.ws = ws;

      // Guard against iOS Safari WebSockets hanging forever in CONNECTING after lock-screen wake
      this.clearConnectTimeout();
      this.connectTimeoutTimer = window.setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          this.reconnectNow();
        }
      }, 10_000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.clearConnectTimeout();
        ws.send(JSON.stringify({ type: 'auth', token: id.token } satisfies WsClientMessage));
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        // Any incoming frame proves the connection is alive
        this.clearPongDeadline();
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage;
          if (msg.type === 'pong') {
            return;
          }
          if (msg.type === 'auth.ok') {
            this.authBlocked = false;
            this.reconnectDelayMs = 1500;
            this.setAuthError(null);
            this.setConnected(true);
            this.startHeartbeat();
          } else if (msg.type === 'auth.error') {
            // Self-heal forever pairing if cloud server restarted with fresh DB
            void reclaimPhoneIdentity().then((reclaimed) => {
              if (reclaimed) {
                this.reconnectNow();
                return;
              }
              this.authBlocked = true;
              this.setConnected(false);
              this.setAuthError(
                msg.error || 'تعذر توثيق هذا الجهاز بالخادم — يرجى إعادة الربط المباشر أو نقل الربط من الإعدادات.'
              );
            });
          } else if (msg.type === 'pc.command.result') {
            const p = this.pendingCmds.get(msg.reqId);
            if (p) {
              clearTimeout(p.timer);
              this.pendingCmds.delete(msg.reqId);
              p.resolve({ ok: msg.ok, data: msg.data, error: msg.error });
            }
          }
          for (const fn of this.listeners) fn(msg);
        } catch {
          // ignore
        }
      };

      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.clearConnectTimeout();
        this.stopHeartbeat();
        this.ws = null;
        this.setConnected(false);
        if (ev.code === 4003 || this.authBlocked) {
          this.authBlocked = true;
          if (!this.authError) {
            this.setAuthError(
              'لم يعد رمز هذا الجهاز صالحًا على الخادم — استخدم «ربط مباشر عبر IP» أو انقل الربط من الإعدادات.'
            );
          }
          return;
        }
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose will handle reconnect
      };
    } catch {
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private setConnected(val: boolean) {
    this.connected = val;
    for (const fn of this.statusListeners) fn(val);
  }

  private scheduleReconnect() {
    if (this.authBlocked || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(Math.round(this.reconnectDelayMs * 1.5), 10_000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  send(msg: WsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  async sendPcCommand(
    desktopId: string,
    cmd: PcQuickCommand,
    timeoutMs = 8000
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    if (!this.connected) {
      await this.connect();
      // Give auth handshake up to 1.2s if reconnecting
      for (let i = 0; i < 12 && !this.connected; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const reqId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingCmds.delete(reqId);
        resolve({ ok: false, error: 'انتهت مهلة انتظار استجابة الكمبيوتر' });
      }, timeoutMs);
      this.pendingCmds.set(reqId, { resolve, timer });
      const sent = this.send({ type: 'pc.command', reqId, desktopId, cmd });
      if (!sent) {
        clearTimeout(timer);
        this.pendingCmds.delete(reqId);
        resolve({ ok: false, error: 'لا يوجد اتصال حي بالخادم حاليًا' });
      }
    });
  }
}

export const phoneWs = new PhoneWsClient();
