import type { WebSocket } from 'ws';
import crypto from 'node:crypto';
import type { Db } from '../db.js';
import { authenticateToken, type AuthenticatedDevice } from '../auth.js';
import type { PcQuickCommand, WsClientMessage, WsServerMessage } from '@jisr/shared';
import type { PushService } from '../push.js';

interface ConnectedClient {
  socket: WebSocket;
  device: AuthenticatedDevice;
  isAlive: boolean;
}

export class WsHub {
  private clientsByDevice = new Map<string, Set<ConnectedClient>>();
  private activeSessions = new Map<
    string,
    { sessionId: string; pairingId: string; phoneId: string; desktopId: string; purpose: 'desktop' | 'files' }
  >();
  private pendingServerCmds = new Map<
    string,
    { resolve: (res: { ok: boolean; data?: Record<string, unknown>; error?: string }) => void; timer: NodeJS.Timeout }
  >();
  private disconnectGraceTimers = new Map<string, NodeJS.Timeout>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private connectListeners = new Set<(dev: AuthenticatedDevice) => void>();
  private disconnectListeners = new Set<(dev: AuthenticatedDevice) => void>();
  private closed = false;
  private disconnectGraceMs: number;

  public onDeviceConnect(cb: (dev: AuthenticatedDevice) => void): () => void {
    this.connectListeners.add(cb);
    return () => this.connectListeners.delete(cb);
  }

  public onDeviceDisconnect(cb: (dev: AuthenticatedDevice) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  constructor(
    private db: Db,
    private now: () => Date = () => new Date(),
    private push?: PushService,
    opts?: { disconnectGraceMs?: number }
  ) {
    this.disconnectGraceMs = opts?.disconnectGraceMs ?? (process.env.VITEST === 'true' ? 0 : 10_000);
    if (process.env.VITEST !== 'true') {
      this.heartbeatTimer = setInterval(() => this.sweepDeadSockets(), 25_000);
      this.heartbeatTimer.unref?.();
    }
  }

  private sweepDeadSockets() {
    if (this.closed) return;
    for (const set of this.clientsByDevice.values()) {
      for (const client of Array.from(set)) {
        if (!client.isAlive) {
          try {
            client.socket.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        client.isAlive = false;
        try {
          if (client.socket.readyState === 1) {
            client.socket.ping();
          }
        } catch {
          // ignore
        }
      }
    }
  }

  dispose() {
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const t of this.disconnectGraceTimers.values()) {
      clearTimeout(t);
    }
    this.disconnectGraceTimers.clear();
    for (const p of this.pendingServerCmds.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'تم إغلاق الخادم' });
    }
    this.pendingServerCmds.clear();
    for (const set of this.clientsByDevice.values()) {
      for (const c of set) {
        try {
          c.socket.close();
        } catch {
          // ignore
        }
      }
    }
    this.clientsByDevice.clear();
  }

  handleConnection(socket: WebSocket) {
    let authedClient: ConnectedClient | null = null;
    const authTimer = setTimeout(() => {
      if (!authedClient) {
        this.send(socket, { type: 'auth.error', error: 'انتهت مهلة المصادقة' });
        socket.close(4001, 'Auth timeout');
      }
    }, 10_000);

    socket.on('error', () => {
      // Prevent uncaught ECONNRESET / broken pipe errors from crashing the process
    });

    socket.on('pong', () => {
      if (authedClient) authedClient.isAlive = true;
    });

    socket.on('message', (raw) => {
      if (authedClient) authedClient.isAlive = true;
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as WsClientMessage;
      } catch {
        this.send(socket, { type: 'error', error: 'رسالة غير صالحة' });
        return;
      }

      if (!authedClient) {
        if (msg.type !== 'auth') {
          this.send(socket, { type: 'auth.error', error: 'يجب إرسال المصادقة أولًا' });
          return;
        }
        const dev = authenticateToken(this.db, msg.token);
        if (!dev) {
          this.send(socket, { type: 'auth.error', error: 'رمز الجهاز غير صالح' });
          socket.close(4003, 'Unauthorized');
          return;
        }
        clearTimeout(authTimer);
        authedClient = { socket, device: dev, isAlive: true };
        const pendingGrace = this.disconnectGraceTimers.get(dev.deviceId);
        if (pendingGrace) {
          clearTimeout(pendingGrace);
          this.disconnectGraceTimers.delete(dev.deviceId);
        }
        this.registerClient(authedClient);
        this.send(socket, {
          type: 'auth.ok',
          deviceId: dev.deviceId,
          accountId: dev.accountId ?? '',
          kind: dev.kind,
        });
        if (dev.kind === 'desktop') {
          this.updateLastSeen(dev.deviceId);
          this.broadcastPresenceToPhones(dev.deviceId, true);
        } else if (dev.kind === 'phone') {
          this.sendAllDesktopPresenceToPhone(socket, dev.deviceId);
        }
        for (const cb of this.connectListeners) {
          try { cb(dev); } catch { /* ignore */ }
        }
        return;
      }

      this.handleAuthenticatedMessage(authedClient, msg);
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      if (this.closed || !authedClient) return;
      const dev = authedClient.device;
      const set = this.clientsByDevice.get(dev.deviceId);
      if (set) {
        set.delete(authedClient);
        if (set.size === 0) {
          this.clientsByDevice.delete(dev.deviceId);
          const finalizeDisconnect = () => {
            this.disconnectGraceTimers.delete(dev.deviceId);
            if (this.closed) return;
            // If the device reconnected within the grace window, keep everything intact!
            const currentSet = this.clientsByDevice.get(dev.deviceId);
            if (currentSet && currentSet.size > 0) return;
            for (const cb of this.disconnectListeners) {
              try { cb(dev); } catch { /* ignore */ }
            }
            if (dev.kind === 'desktop') {
              this.updateLastSeen(dev.deviceId);
              this.broadcastPresenceToPhones(dev.deviceId, false);
            }
            // End any sessions involving this disconnected device
            for (const [sid, sess] of this.activeSessions.entries()) {
              if (sess.phoneId === dev.deviceId || sess.desktopId === dev.deviceId) {
                this.endSessionRecord(sid, 'disconnect');
                const peerId = sess.phoneId === dev.deviceId ? sess.desktopId : sess.phoneId;
                this.sendToDevice(peerId, {
                  type: 'session.ended',
                  sessionId: sid,
                  reason: 'انقطع اتصال الطرف الآخر',
                });
                this.activeSessions.delete(sid);
              }
            }
          };

          if (this.disconnectGraceMs > 0) {
            const prevTimer = this.disconnectGraceTimers.get(dev.deviceId);
            if (prevTimer) clearTimeout(prevTimer);
            const t = setTimeout(finalizeDisconnect, this.disconnectGraceMs);
            t.unref?.();
            this.disconnectGraceTimers.set(dev.deviceId, t);
          } else {
            finalizeDisconnect();
          }
        }
      }
    });
  }

  private registerClient(client: ConnectedClient) {
    let set = this.clientsByDevice.get(client.device.deviceId);
    if (!set) {
      set = new Set();
      this.clientsByDevice.set(client.device.deviceId, set);
    }
    // Keep only one active WebSocket connection per desktop device to prevent stale duplicate clients
    // from racing on session.request and sending spurious rejections.
    if (client.device.kind === 'desktop' && set.size > 0) {
      for (const old of Array.from(set)) {
        set.delete(old);
        try {
          old.socket.close(4009, 'Replaced by newer desktop connection');
        } catch {
          // ignore
        }
      }
    }
    set.add(client);
  }

  private updateLastSeen(deviceId: string) {
    this.db
      .prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
      .run(this.now().toISOString(), deviceId);
  }

  public isDeviceOnline(deviceId: string): boolean {
    const set = this.clientsByDevice.get(deviceId);
    return !!set && set.size > 0;
  }

  public sendToDevice(deviceId: string, msg: WsServerMessage): boolean {
    const set = this.clientsByDevice.get(deviceId);
    if (!set || set.size === 0) return false;
    for (const c of set) {
      this.send(c.socket, msg);
    }
    return true;
  }

  public sendToAccountPhones(accountId: string, msg: WsServerMessage) {
    const phones = this.db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
      .all(accountId) as Array<{ id: string }>;
    for (const p of phones) {
      this.sendToDevice(p.id, msg);
    }
  }

  public sendToAccountAllDevices(accountId: string, msg: WsServerMessage) {
    const devs = this.db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND revoked_at IS NULL`)
      .all(accountId) as Array<{ id: string }>;
    for (const d of devs) {
      this.sendToDevice(d.id, msg);
    }
  }

  public sendToAccountOtherDevices(accountId: string, excludeDeviceId: string, msg: WsServerMessage) {
    const devs = this.db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND id != ? AND revoked_at IS NULL`)
      .all(accountId, excludeDeviceId) as Array<{ id: string }>;
    for (const d of devs) {
      this.sendToDevice(d.id, msg);
    }
  }

  public closeSessionsForPairing(pairingId: string, reason = 'تم إلغاء الاقتران') {
    for (const [sid, sess] of this.activeSessions.entries()) {
      if (sess.pairingId === pairingId) {
        this.endSessionRecord(sid, 'revoked');
        this.sendToDevice(sess.phoneId, { type: 'session.ended', sessionId: sid, reason });
        this.sendToDevice(sess.desktopId, { type: 'session.ended', sessionId: sid, reason });
        this.activeSessions.delete(sid);
      }
    }
  }

  private broadcastPresenceToPhones(desktopId: string, online: boolean) {
    const row = this.db
      .prepare('SELECT last_seen_at FROM devices WHERE id = ?')
      .get(desktopId) as { last_seen_at: string | null } | undefined;
    const pairings = this.db
      .prepare('SELECT phone_id FROM pairings WHERE desktop_id = ? AND revoked_at IS NULL')
      .all(desktopId) as Array<{ phone_id: string }>;

    for (const p of pairings) {
      this.sendToDevice(p.phone_id, {
        type: 'presence',
        desktopId,
        online,
        lastSeenAt: row?.last_seen_at ?? null,
      });
    }
  }

  private sendAllDesktopPresenceToPhone(socket: WebSocket, phoneId: string) {
    const rows = this.db
      .prepare(
        `SELECT d.id, d.last_seen_at
         FROM pairings p
         JOIN devices d ON d.id = p.desktop_id
         WHERE p.phone_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`
      )
      .all(phoneId) as Array<{ id: string; last_seen_at: string | null }>;

    for (const d of rows) {
      this.send(socket, {
        type: 'presence',
        desktopId: d.id,
        online: this.isDeviceOnline(d.id),
        lastSeenAt: d.last_seen_at,
      });
    }
  }

  private getActivePairing(phoneId: string, desktopId: string) {
    return this.db
      .prepare(
        `SELECT id, perm_view, perm_control, perm_files, perm_unattended
         FROM pairings
         WHERE phone_id = ? AND desktop_id = ? AND revoked_at IS NULL`
      )
      .get(phoneId, desktopId) as
      | {
          id: string;
          perm_view: number;
          perm_control: number;
          perm_files: number;
          perm_unattended: number;
        }
      | undefined;
  }

  private verifyPairingBetween(deviceA: string, deviceB: string): boolean {
    const row = this.db
      .prepare(
        `SELECT id FROM pairings
         WHERE ((phone_id = ? AND desktop_id = ?) OR (phone_id = ? AND desktop_id = ?))
           AND revoked_at IS NULL`
      )
      .get(deviceA, deviceB, deviceB, deviceA);
    return !!row;
  }

  private handleAuthenticatedMessage(client: ConnectedClient, msg: WsClientMessage) {
    const dev = client.device;
    if (msg.type === 'ping') {
      this.send(client.socket, { type: 'pong' });
      return;
    }

    if (msg.type === 'session.request') {
      if (dev.kind !== 'phone') return;
      const pairing = this.getActivePairing(dev.deviceId, msg.desktopId);
      if (!pairing) {
        this.send(client.socket, {
          type: 'session.rejected',
          sessionId: msg.sessionId,
          reason: 'الجهاز غير مقترن',
        });
        return;
      }
      if (msg.purpose === 'desktop' && !pairing.perm_view) {
        this.send(client.socket, {
          type: 'session.rejected',
          sessionId: msg.sessionId,
          reason: 'صلاحية المشاهدة غير مفعلة لهذا الجوال',
        });
        return;
      }
      if (msg.purpose === 'files' && !pairing.perm_files) {
        this.send(client.socket, {
          type: 'session.rejected',
          sessionId: msg.sessionId,
          reason: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال',
        });
        return;
      }

      if (!this.isDeviceOnline(msg.desktopId)) {
        this.send(client.socket, {
          type: 'session.rejected',
          sessionId: msg.sessionId,
          reason: 'الكمبيوتر غير متصل حاليًا',
        });
        return;
      }

      this.activeSessions.set(msg.sessionId, {
        sessionId: msg.sessionId,
        pairingId: pairing.id,
        phoneId: dev.deviceId,
        desktopId: msg.desktopId,
        purpose: msg.purpose,
      });

      this.sendToDevice(msg.desktopId, {
        type: 'session.request',
        sessionId: msg.sessionId,
        phoneId: dev.deviceId,
        phoneName: dev.name,
        purpose: msg.purpose,
        ts: msg.ts,
        sig: msg.sig,
      });
      return;
    }

    if (msg.type === 'session.accept') {
      const sess = this.activeSessions.get(msg.sessionId);
      if (!sess || sess.desktopId !== dev.deviceId) return;
      const nowIso = this.now().toISOString();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO sessions (id, pairing_id, purpose, started_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(sess.sessionId, sess.pairingId, sess.purpose, nowIso);
      this.db
        .prepare('UPDATE pairings SET last_session_at = ? WHERE id = ?')
        .run(nowIso, sess.pairingId);
      this.sendToDevice(sess.phoneId, {
        type: 'session.accepted',
        sessionId: sess.sessionId,
        desktopId: sess.desktopId,
      });
      return;
    }

    if (msg.type === 'session.reject') {
      const sess = this.activeSessions.get(msg.sessionId);
      if (!sess || sess.desktopId !== dev.deviceId) return;
      this.activeSessions.delete(msg.sessionId);
      this.sendToDevice(sess.phoneId, {
        type: 'session.rejected',
        sessionId: sess.sessionId,
        reason: msg.reason,
      });
      return;
    }

    if (msg.type === 'session.end') {
      const sess = this.activeSessions.get(msg.sessionId);
      if (!sess) return;
      if (sess.phoneId !== dev.deviceId && sess.desktopId !== dev.deviceId) return;
      this.endSessionRecord(sess.sessionId, msg.reason);
      const peerId = sess.phoneId === dev.deviceId ? sess.desktopId : sess.phoneId;
      this.sendToDevice(peerId, {
        type: 'session.ended',
        sessionId: sess.sessionId,
        reason: msg.reason,
      });
      this.activeSessions.delete(sess.sessionId);
      return;
    }

    if (msg.type === 'rtc.offer' || msg.type === 'rtc.answer' || msg.type === 'rtc.ice') {
      if (!this.verifyPairingBetween(dev.deviceId, msg.targetDeviceId)) {
        this.send(client.socket, { type: 'error', error: 'لا يوجد اقتران نشط مع الجهاز الهدف' });
        return;
      }
      if (msg.type === 'rtc.offer') {
        this.sendToDevice(msg.targetDeviceId, {
          type: 'rtc.offer',
          sessionId: msg.sessionId,
          fromDeviceId: dev.deviceId,
          sdp: msg.sdp,
          fpSig: msg.fpSig,
        });
      } else if (msg.type === 'rtc.answer') {
        this.sendToDevice(msg.targetDeviceId, {
          type: 'rtc.answer',
          sessionId: msg.sessionId,
          fromDeviceId: dev.deviceId,
          sdp: msg.sdp,
          fpSig: msg.fpSig,
        });
      } else {
        this.sendToDevice(msg.targetDeviceId, {
          type: 'rtc.ice',
          sessionId: msg.sessionId,
          fromDeviceId: dev.deviceId,
          candidate: msg.candidate,
        });
      }
      return;
    }

    if (msg.type === 'file.incoming') {
      if (dev.kind !== 'desktop') return;
      if (!this.verifyPairingBetween(dev.deviceId, msg.phoneId)) return;
      const delivered = this.sendToDevice(msg.phoneId, {
        type: 'file.incoming',
        desktopId: dev.deviceId,
        desktopName: dev.name,
        files: msg.files,
      });
      if (!delivered && this.push) {
        const names = msg.files.map((f) => f.name).slice(0, 2).join('، ');
        void this.push.sendToDevice(msg.phoneId, {
          title: `ملفات واردة من ${dev.name}`,
          body: `${msg.files.length} ملف: ${names}`,
          url: `/files?incomingDesktopId=${dev.deviceId}`,
        });
      }
      return;
    }

    if (msg.type === 'pc.command') {
      if (dev.kind !== 'phone') return;
      const pairing = this.getActivePairing(dev.deviceId, msg.desktopId);
      if (!pairing) {
        this.send(client.socket, {
          type: 'pc.command.result',
          reqId: msg.reqId,
          desktopId: msg.desktopId,
          ok: false,
          error: 'الكمبيوتر غير مقترن بهذا الجوال',
        });
        return;
      }
      const isFilesCmd =
        msg.cmd.kind === 'stat_file' ||
        msg.cmd.kind === 'read_file_slice' ||
        msg.cmd.kind === 'sync_downloads' ||
        msg.cmd.kind === 'check_command';
      const isViewCmd = msg.cmd.kind === 'sys_info' || msg.cmd.kind === 'screenshot';

      if (isFilesCmd && !pairing.perm_files) {
        this.send(client.socket, {
          type: 'pc.command.result',
          reqId: msg.reqId,
          desktopId: msg.desktopId,
          ok: false,
          error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال',
        });
        return;
      }
      if (isViewCmd && !pairing.perm_view) {
        this.send(client.socket, {
          type: 'pc.command.result',
          reqId: msg.reqId,
          desktopId: msg.desktopId,
          ok: false,
          error: 'صلاحية المشاهدة غير مفعلة لهذا الجوال',
        });
        return;
      }
      if (!isFilesCmd && !isViewCmd && !pairing.perm_control) {
        this.send(client.socket, {
          type: 'pc.command.result',
          reqId: msg.reqId,
          desktopId: msg.desktopId,
          ok: false,
          error: 'صلاحية التحكم غير مفعلة لهذا الجوال من إعدادات الكمبيوتر',
        });
        return;
      }
      if (!this.isDeviceOnline(msg.desktopId)) {
        this.send(client.socket, {
          type: 'pc.command.result',
          reqId: msg.reqId,
          desktopId: msg.desktopId,
          ok: false,
          error: 'الكمبيوتر غير متصل حاليًا',
        });
        return;
      }
      this.sendToDevice(msg.desktopId, {
        type: 'pc.command',
        reqId: msg.reqId,
        phoneId: dev.deviceId,
        phoneName: dev.name,
        // `unrestricted` bypasses the desktop's shared-folder checks; only server-side calls may set it.
        cmd: { ...msg.cmd, unrestricted: undefined } as PcQuickCommand,
      });
      return;
    }

    if (msg.type === 'pc.command.result') {
      if (dev.kind !== 'desktop') return;
      const srvPending = this.pendingServerCmds.get(msg.reqId);
      if (srvPending) {
        clearTimeout(srvPending.timer);
        this.pendingServerCmds.delete(msg.reqId);
        srvPending.resolve({ ok: msg.ok, data: msg.data, error: msg.error });
        return;
      }
      if (!this.verifyPairingBetween(dev.deviceId, msg.phoneId)) return;
      this.sendToDevice(msg.phoneId, {
        type: 'pc.command.result',
        reqId: msg.reqId,
        desktopId: dev.deviceId,
        ok: msg.ok,
        data: msg.data,
        error: msg.error,
      });
    }
  }

  public async executePcCommandOnDesktop(
    desktopId: string,
    requesterDeviceId: string,
    cmd: PcQuickCommand,
    timeoutMs = 10_000
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    if (!this.isDeviceOnline(desktopId)) {
      return { ok: false, error: 'الكمبيوتر غير متصل حاليًا' };
    }
    const reqId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingServerCmds.delete(reqId);
        resolve({ ok: false, error: 'انتهت مهلة انتظار استجابة الكمبيوتر' });
      }, timeoutMs);
      this.pendingServerCmds.set(reqId, { timer, resolve });
      this.sendToDevice(desktopId, {
        type: 'pc.command',
        reqId,
        phoneId: requesterDeviceId,
        phoneName: 'خادم جسر',
        cmd,
      });
    });
  }

  public async executePcCommandForAccount(
    accountId: string,
    cmd: PcQuickCommand,
    timeoutMs?: number
  ): Promise<{ ok: boolean; desktopId?: string; desktopName?: string; data?: Record<string, unknown>; error?: string }> {
    const rows = this.db
      .prepare(
        `SELECT p.phone_id, p.perm_view, p.perm_control, p.perm_files, d.id as desktop_id, d.name as desktop_name
         FROM pairings p
         JOIN devices d ON d.id = p.desktop_id
         WHERE p.account_id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`
      )
      .all(accountId) as Array<{
      phone_id: string;
      perm_view: number;
      perm_control: number;
      perm_files: number;
      desktop_id: string;
      desktop_name: string;
    }>;

    const online = rows.find((r) => this.isDeviceOnline(r.desktop_id));
    if (!online) {
      return { ok: false, error: 'الكمبيوتر غير متصل حاليًا' };
    }

    const isFilesCmd =
      cmd.kind === 'stat_file' ||
      cmd.kind === 'read_file_slice' ||
      cmd.kind === 'sync_downloads' ||
      cmd.kind === 'check_command';
    const isViewCmd = cmd.kind === 'sys_info' || cmd.kind === 'screenshot';

    if (isFilesCmd && !online.perm_files) {
      return { ok: false, error: 'صلاحية نقل الملفات غير مفعلة لهذا الجوال على الكمبيوتر' };
    }
    if (isViewCmd && !online.perm_view) {
      return { ok: false, error: 'صلاحية المشاهدة غير مفعلة لهذا الجوال على الكمبيوتر' };
    }
    if (!isFilesCmd && !isViewCmd && !online.perm_control) {
      return { ok: false, error: 'صلاحية التحكم غير مفعلة لهذا الجوال على الكمبيوتر' };
    }

    const effectiveTimeout =
      timeoutMs ??
      (cmd.kind === 'run_shell'
        ? Math.max(15_000, Math.min(125_000, (cmd.timeoutMs ?? 60_000) + 5_000))
        : 15_000);
    const res = await this.executePcCommandOnDesktop(online.desktop_id, online.phone_id, cmd, effectiveTimeout);
    return { ...res, desktopId: online.desktop_id, desktopName: online.desktop_name };
  }

  private endSessionRecord(sessionId: string, reason: string) {
    this.db
      .prepare('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL')
      .run(this.now().toISOString(), reason, sessionId);
  }

  private send(socket: WebSocket, msg: WsServerMessage) {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify(msg));
    }
  }
}
