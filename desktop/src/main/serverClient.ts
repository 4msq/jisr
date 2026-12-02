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
    const res = await fetch(`${base}${urlPath}`, { ...init, headers });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error((errBody as { error?: string }).error || `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async authFetch<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
    const { token } = await this.ensureRegistered();
    return this.rawFetch<T>(urlPath, init, token);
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
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const { token } = await this.ensureRegistered();
      const base = this.store.getServerUrl();
      const wsUrl = base.replace(/^http/, 'ws') + '/ws';
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token } satisfies WsClientMessage));
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as WsServerMessage;
          if (msg.type === 'pong') {
            this.clearPongDeadline();
            return;
          }
          if (msg.type === 'auth.ok') {
            this.setWsStatus(true);
            this.startHeartbeat();
            void this.syncDevicesFromServer().catch(() => {});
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
        this.stopHeartbeat();
        this.ws = null;
        this.setWsStatus(false);
        this.scheduleReconnect();
      });

      ws.on('error', () => {
        // close event will reconnect
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  reconnectNow() {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setWsStatus(false);
    void this.connectWs();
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
      }, 8_000);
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
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectWs();
    }, 1500);
  }

  sendWs(msg: WsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  dispose() {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
