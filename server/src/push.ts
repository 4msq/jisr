import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';
import type { Db } from './db.js';
import { DATA_DIR, type ServerConfig } from './config.js';

const VAPID_FILE = path.join(DATA_DIR, 'vapid-keys.json');

function loadOrCreateVapidKeys(): { publicKey: string; privateKey: string } | null {
  try {
    if (fs.existsSync(VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')) as {
        publicKey?: string;
        privateKey?: string;
      };
      if (parsed.publicKey && parsed.privateKey) {
        return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
      }
    }
    const keys = webpush.generateVAPIDKeys();
    fs.mkdirSync(path.dirname(VAPID_FILE), { recursive: true });
    fs.writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2), 'utf8');
    return keys;
  } catch {
    return null;
  }
}

export class PushService {
  private configured = false;

  constructor(private db: Db, config: ServerConfig) {
    let pub = config.vapidPublicKey;
    let priv = config.vapidPrivateKey;
    if ((!pub || !priv) && process.env.VITEST !== 'true') {
      const generated = loadOrCreateVapidKeys();
      if (generated) {
        pub = generated.publicKey;
        priv = generated.privateKey;
        config.vapidPublicKey = pub;
        config.vapidPrivateKey = priv;
      }
    }
    if (pub && priv) {
      webpush.setVapidDetails(config.vapidSubject || 'mailto:jisr@local.app', pub, priv);
      this.configured = true;
    }
  }

  isConfigured() {
    return this.configured;
  }

  async sendToDevice(
    deviceId: string,
    payload: { title: string; body: string; url?: string; tag?: string; vibrate?: number[] }
  ) {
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

  async sendToAccountPhones(
    accountId: string,
    payload: { title: string; body: string; url?: string; tag?: string; vibrate?: number[] }
  ) {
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
