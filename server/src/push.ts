import webpush from 'web-push';
import type { Db } from './db.js';
import type { ServerConfig } from './config.js';

export class PushService {
  private configured = false;

  constructor(private db: Db, config: ServerConfig) {
    if (config.vapidPublicKey && config.vapidPrivateKey) {
      webpush.setVapidDetails(
        config.vapidSubject || 'mailto:admin@example.com',
        config.vapidPublicKey,
        config.vapidPrivateKey
      );
      this.configured = true;
    }
  }

  isConfigured() {
    return this.configured;
  }

  async sendToDevice(deviceId: string, payload: { title: string; body: string; url?: string }) {
    if (!this.configured) return 0;
    const subs = this.db
      .prepare('SELECT id, endpoint, keys_json FROM push_subscriptions WHERE device_id = ?')
      .all(deviceId) as Array<{ id: string; endpoint: string; keys_json: string }>;

    let sent = 0;
    for (const s of subs) {
      try {
        const keys = JSON.parse(s.keys_json) as { p256dh: string; auth: string };
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys },
          JSON.stringify(payload)
        );
        sent++;
      } catch (err: unknown) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          this.db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
        }
      }
    }
    return sent;
  }

  async sendToAccountPhones(accountId: string, payload: { title: string; body: string; url?: string }) {
    if (!this.configured) return 0;
    const phones = this.db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND kind = 'phone' AND revoked_at IS NULL`)
      .all(accountId) as Array<{ id: string }>;
    let total = 0;
    for (const p of phones) {
      total += await this.sendToDevice(p.id, payload);
    }
    return total;
  }
}
