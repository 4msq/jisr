import WebSocket from 'ws';
import type {
  DevicePermissions,
  PairedDeviceDto,
  WsClientMessage,
  WsServerMessage,
} from '@jisr/shared';
import type { DesktopStateStore } from './state.js';

export interface PairingSessionInfo {
  pairingId: string;
  secret: string;
  expiresAt: string;
  qrUrl: string;
  status: string;
  phoneId?: string | null;
  phoneName?: string | null;
  phonePublicKey?: string | null;
  sas?: string | null;
}

export class ServerClient {
  private ws: WebSocket | null = null;
  private wsConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongDeadlineTimer: NodeJS.Timeout | null = null;
  private connectTimeoutTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1000;
  private disposed = false;
  private reclaiming = false;
  private listeners = new Set<(msg: WsServerMessage) => void>();
  private statusListeners = new Set<(connected: boolean) => void>();

  constructor(private store: DesktopStateStore) {}

  onMessage(fn: (msg: WsServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: (connected: boolean) => void): () => void {
    this.statusListeners.add(fn);
    fn(this.wsConnected);
    return () => this.statusListeners.delete(fn);
  }

  isConnected(): boolean {
    return this.wsConnected;
  }

  async ensureRegistered(): Promise<{ desktopId: string; token: string }> {
    const existingId = this.store.getData().desktopId;
    const existingTok = this.store.getToken();
    if (existingId && existingTok) {
      return { desktopId: existingId, token: existingTok };
    }

    const res = await this.rawFetch<{ desktopId: string; token: string }>('/api/desktops/register', {
      method: 'POST',
      body: JSON.stringify({
        name: this.store.getData().desktopName,
        publicKey: this.store.getPublicKeySpkiB64(),
      }),
    });
    this.store.setRegistration(res.desktopId, res.token);
    return res;
  }

  private async rawFetch<T>(urlPath: string, init: RequestInit = {}, token?: string): Promise<T> {
    const base = this.store.getServerUrl();
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (init.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const ac = !init.signal ? new AbortController() : null;
    const timeoutId = ac ? setTimeout(() => ac.abort(), 15_000) : null;
    try {
      const res = await fetch(`${base}${urlPath}`, {
        ...init,
        headers,
        signal: init.signal ?? ac?.signal,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error((errBody as { error?: string }).error || `HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async reclaimIdentityOnServer(): Promise<boolean> {
    if (this.reclaiming) return false;
    const st = this.store.getData();
    const token = this.store.getToken();
    if (!st.desktopId || !token || !st.publicKeySpkiB64) return false;
    this.reclaiming = true;
    try {
      const ts = Date.now();
      const sigPayload = `reclaim|desktop|${st.desktopId}||${ts}`;
      const sig = this.store.signMessage(sigPayload);
      const res = await this.rawFetch<{ ok: boolean }>('/api/devices/reclaim', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'desktop',
          deviceId: st.desktopId,
          token,
          name: st.desktopName,
          publicKey: st.publicKeySpkiB64,
          ts,
          sig,
          pairings: st.pairings.map((p) => ({
            pairingId: p.pairingId,
            accountId: p.accountId,
            deviceId: p.phoneId,
            name: p.phoneName,
            publicKey: p.phonePublicKey,
            permissions: p.permissions,
          })),
        }),
      });
      return Boolean(res?.ok);
    } catch {
      return false;
    } finally {
      this.reclaiming = false;
    }
  }

  async authFetch<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
    const { token } = await this.ensureRegistered();
    try {
      return await this.rawFetch<T>(urlPath, init, token);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('401') || msg.includes('غير صالح') || msg.includes('مصادقة')) {
        const ok = await this.reclaimIdentityOnServer();
        if (ok) {
          return this.rawFetch<T>(urlPath, init, token);
        }
      }
      throw err;
    }
  }

  async createPairingSession(): Promise<PairingSessionInfo> {
    const data = await this.authFetch<{
      pairingId: string;
      secret: string;
      expiresAt: string;
      qrUrl: string;
    }>('/api/pairing/sessions', { method: 'POST', body: '{}' });
    return { ...data, status: 'open' };
  }

  async getPairingSessionStatus(pairingId: string): Promise<Partial<PairingSessionInfo>> {
    return this.authFetch(`/api/pairing/sessions/${pairingId}`);
  }

  async decidePairing(
    pairingId: string,
    approve: boolean,
    permissions?: { view: boolean; control: boolean; files: boolean; unattended?: boolean }
  ) {
    const res = await this.authFetch<{ status: string; pairing?: PairedDeviceDto }>(
      `/api/pairing/sessions/${pairingId}/decision`,
      {
        method: 'POST',
        body: JSON.stringify({ approve, permissions }),
      }
    );
    if (res.status === 'approved' && res.pairing) {
      this.store.upsertPairing({
        pairingId: res.pairing.pairingId,
        phoneId: res.pairing.deviceId,
        phoneName: res.pairing.name,
        phonePublicKey: res.pairing.publicKey,
        permissions: res.pairing.permissions,
        lastSessionAt: res.pairing.lastSessionAt,
      });
    }
    return res;
  }

  async syncDevicesFromServer(): Promise<PairedDeviceDto[]> {
    const data = await this.authFetch<{ devices: PairedDeviceDto[] }>('/api/devices');
    this.store.replacePairings(
      data.devices.map((d) => ({
        pairingId: d.pairingId,
        phoneId: d.deviceId,
        phoneName: d.name,
        phonePublicKey: d.publicKey,
        permissions: d.permissions,
        lastSessionAt: d.lastSessionAt,
      }))
    );
    return data.devices;
  }

  async updatePairingPermissions(pairingId: string, permissions: Partial<DevicePermissions>) {
    const res = await this.authFetch<{ pairingId: string; permissions: DevicePermissions }>(
      `/api/devices/pairings/${pairingId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(permissions),
      }
    );
    const existing = this.store.getPairings().find((p) => p.pairingId === pairingId);
    if (existing) {
      this.store.upsertPairing({ ...existing, permissions: res.permissions });
    }
    return res;
  }

  async revokePairing(pairingId: string) {
    await this.authFetch(`/api/devices/pairings/${pairingId}`, { method: 'DELETE' });
    this.store.removePairing(pairingId);
  }

  async getIceServers() {
    return this.authFetch<{ iceServers: unknown[] }>('/api/ice');
  }

  async connectWs() {
    if (this.disposed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const { token } = await this.ensureRegistered();
      if (this.disposed) return;
      const base = this.store.getServerUrl();
      const wsUrl = base.replace(/^http/, 'ws') + '/ws';
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      // Guard against CONNECTING sockets hanging forever
      this.clearConnectTimeout();
      this.connectTimeoutTimer = setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          this.ws = null;
          this.scheduleReconnect();
        }
      }, 10_000);

      ws.on('open', () => {
        if (this.ws !== ws) return;
        this.clearConnectTimeout();
        ws.send(JSON.stringify({ type: 'auth', token } satisfies WsClientMessage));
      });

      ws.on('pong', () => {
        if (this.ws !== ws) return;
        this.clearPongDeadline();
      });

      ws.on('message', (raw) => {
        if (this.ws !== ws) return;
        this.clearPongDeadline();
        try {
          const msg = JSON.parse(raw.toString()) as WsServerMessage;
          if (msg.type === 'pong') {
            return;
          }
          if (msg.type === 'auth.ok') {
            this.reconnectDelayMs = 1000;
            this.setWsStatus(true);
            this.startHeartbeat();
            void this.syncDevicesFromServer().catch(() => {});
          } else if (msg.type === 'auth.error') {
            // Self-heal forever pairing if cloud server restarted with fresh DB
            void this.reclaimIdentityOnServer().then((reclaimed) => {
              if (reclaimed) this.reconnectNow();
            });
          } else if (msg.type === 'pairing.revoked') {
            this.store.removePairing(msg.pairingId);
          } else if (msg.type === 'pairing.updated') {
            const existing = this.store.getPairings().find((p) => p.pairingId === msg.pairingId);
            if (existing) {
              this.store.upsertPairing({ ...existing, permissions: msg.permissions });
            }
          }
          for (const fn of this.listeners) fn(msg);
        } catch {
          // ignore
        }
      });

      ws.on('close', () => {
        if (this.ws !== ws) return;
        this.clearConnectTimeout();
        this.stopHeartbeat();
        this.ws = null;
        this.setWsStatus(false);
        this.scheduleReconnect();
      });

      ws.on('error', () => {
        if (this.ws !== ws) return;
        this.clearConnectTimeout();
        // close event will reconnect
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  reconnectNow() {
    if (this.disposed) return;
    this.reconnectDelayMs = 1000;
    this.clearConnectTimeout();
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      try {
        prev.removeAllListeners();
        prev.terminate();
      } catch {
        // ignore
      }
    }
    this.setWsStatus(false);
    void this.connectWs();
  }

  private clearConnectTimeout() {
    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ type: 'ping' } satisfies WsClientMessage));
      } catch {
        return;
      }
      this.clearPongDeadline();
      this.pongDeadlineTimer = setTimeout(() => {
        if (this.ws) {
          try {
            this.ws.terminate();
          } catch {
            // ignore
          }
        }
      }, 12_000);
    }, 15_000);
  }

  private clearPongDeadline() {
    if (this.pongDeadlineTimer) {
      clearTimeout(this.pongDeadlineTimer);
      this.pongDeadlineTimer = null;
    }
  }

  private stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongDeadline();
  }

  private setWsStatus(val: boolean) {
    this.wsConnected = val;
    for (const fn of this.statusListeners) fn(val);
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer) return;
    const jitter = Math.round(Math.random() * 400);
    const delay = this.reconnectDelayMs + jitter;
    this.reconnectDelayMs = Math.min(Math.round(this.reconnectDelayMs * 1.5), 8000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectWs();
    }, delay);
  }

  sendWs(msg: WsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  dispose() {
    this.disposed = true;
    this.clearConnectTimeout();
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      try {
        prev.removeAllListeners();
        prev.close();
      } catch {
        // ignore
      }
    }
  }
}
