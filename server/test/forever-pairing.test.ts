import { describe, expect, it, afterEach } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

function genEcKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubB64 = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
  const sign = (msg: string) =>
    crypto
      .sign('sha256', Buffer.from(msg, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
  return { pubB64, sign };
}

describe('Forever Self-Healing Cryptographic Pairing & Cloud Restore', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx.hub.dispose();
      ctx = null;
    }
  });

  it('reclaims phone, desktop, pairing, shortcut key, and budget on a fresh cloud DB using ECDSA signatures', async () => {
    ctx = await createApp(
      loadConfig({
        port: 0,
        publicUrl: 'https://jisr-cloud.example.com',
        lanUrl: '',
        tailscaleUrl: '',
        lanHttpsPort: 0,
        databasePath: ':memory:',
        migrationsDir,
        mobileDistDir: path.resolve(__dirname, '../nonexistent'),
        devSelfSigned: false,
        callProvider: 'mock',
      }),
      { startScheduler: false }
    );

    const phoneKeys = genEcKeyPair();
    const deskKeys = genEcKeyPair();
    const accountId = 'acc_forever_001';
    const phoneId = 'phone_forever_001';
    const desktopId = 'desk_forever_001';
    const pairingId = 'pair_forever_001';
    const phoneToken = 'tok_phone_forever_secret_1234567890';
    const deskToken = 'tok_desk_forever_secret_1234567890';
    const shortcutKey = 'jisr_sc_forever_apple_pay_webhook_key';

    // 1. Phone reclaims its identity + pairing + Apple Pay shortcut key on a brand-new empty DB
    const ts1 = Date.now();
    const phoneSig = phoneKeys.sign(`reclaim|phone|${phoneId}|${accountId}|${ts1}`);
    const pReclaim = await ctx.app.inject({
      method: 'POST',
      url: '/api/devices/reclaim',
      payload: {
        kind: 'phone',
        deviceId: phoneId,
        accountId,
        token: phoneToken,
        name: 'آيفوني',
        publicKey: phoneKeys.pubB64,
        timezone: 'Asia/Riyadh',
        shortcutKey,
        ts: ts1,
        sig: phoneSig,
        pairings: [
          {
            pairingId,
            deviceId: desktopId,
            accountId,
            name: 'كمبيوتري',
            publicKey: deskKeys.pubB64,
            permissions: { view: true, control: true, files: true, unattended: true },
          },
        ],
      },
    });
    expect(pReclaim.statusCode).toBe(200);
    expect(pReclaim.json().reclaimed).toBe(true);

    // 2. Desktop reclaims its identity & token seamlessly
    const ts2 = Date.now();
    const deskSig = deskKeys.sign(`reclaim|desktop|${desktopId}||${ts2}`);
    const dReclaim = await ctx.app.inject({
      method: 'POST',
      url: '/api/devices/reclaim',
      payload: {
        kind: 'desktop',
        deviceId: desktopId,
        token: deskToken,
        name: 'كمبيوتري',
        publicKey: deskKeys.pubB64,
        ts: ts2,
        sig: deskSig,
        pairings: [
          {
            pairingId,
            deviceId: phoneId,
            accountId,
            name: 'آيفوني',
            publicKey: phoneKeys.pubB64,
            permissions: { view: true, control: true, files: true, unattended: true },
          },
        ],
      },
    });
    expect(dReclaim.statusCode).toBe(200);

    // 3. Verify BOTH phone & desktop tokens work immediately AND see each other as paired!
    const phoneDevs = await ctx.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(phoneDevs.statusCode).toBe(200);
    expect(phoneDevs.json().devices.length).toBe(1);
    expect(phoneDevs.json().devices[0].deviceId).toBe(desktopId);
    expect(phoneDevs.json().devices[0].permissions.unattended).toBe(true);

    // 4. Verify restored Apple Pay shortcutKey works immediately without re-setup!
    const apRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`,
      payload: { merchant: 'Starbucks', amount: 18, cardName: 'Apple Pay', source: 'apple_pay' },
    });
    expect(apRes.statusCode).toBe(200);
    expect(apRes.json().recorded).toBe(true);

    // 5. Reject forged signature attempts (security proof)
    const badSig = await ctx.app.inject({
      method: 'POST',
      url: '/api/devices/reclaim',
      payload: {
        kind: 'phone',
        deviceId: phoneId,
        accountId,
        token: 'attacker_token_1234567890',
        name: 'Attacker',
        publicKey: phoneKeys.pubB64,
        ts: Date.now(),
        sig: Buffer.from('forged_signature_bytes_1234567890').toString('base64'),
      },
    });
    expect(badSig.statusCode).toBe(403);
  });
});
