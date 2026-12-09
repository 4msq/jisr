import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ensureLanTlsCerts } from '../src/lanCerts.js';
import { computeSasCode } from '@jisr/shared';

function genKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
  return { publicKey, privateKey, spki };
}

function decodeQrHash(qrUrl: string) {
  const hash = qrUrl.split('#')[1];
  return JSON.parse(Buffer.from(hash, 'base64url').toString('utf8')) as {
    pairingId: string;
    secret: string;
    desktopId: string;
    desktopKeyFingerprint: string;
  };
}

describe('M1 Pairing, Presence & Revoke', () => {
  let nowMs = Date.parse('2026-12-02T10:00:00Z');
  let ctx: AppContext;
  let baseUrl: string;

  beforeEach(async () => {
    nowMs = Date.parse('2026-12-02T10:00:00Z');
    const cfg = loadConfig({
      port: 0,
      databasePath: ':memory:',
      mobileDistDir: '/nonexistent',
    });
    ctx = await createApp(cfg, { now: () => new Date(nowMs) });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    if (typeof addr === 'object' && addr) {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('completes happy-path pairing with matching SAS and revokes active WS session', async () => {
    const phoneKey = genKeyPair();
    const desktopKey = genKeyPair();

    // 1. Phone account creation
    const acctRes = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneName: 'جوال أحمد', phonePublicKey: phoneKey.spki, timezone: 'Asia/Riyadh' }),
    });
    expect(acctRes.status).toBe(201);
    const phone = (await acctRes.json()) as { deviceId: string; token: string };

    // 2. Desktop registration
    const deskRes = await fetch(`${baseUrl}/api/desktops/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'كمبيوتر المكتب', publicKey: desktopKey.spki }),
    });
    expect(deskRes.status).toBe(201);
    const desktop = (await deskRes.json()) as { desktopId: string; token: string };

    // 3. Open pairing session
    const sessRes = await fetch(`${baseUrl}/api/pairing/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(sessRes.status).toBe(201);
    const sess = (await sessRes.json()) as { pairingId: string; qrUrl: string };
    const qrPayload = decodeQrHash(sess.qrUrl);

    // 4. Phone claims pairing
    const claimRes = await fetch(`${baseUrl}/api/pairing/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingId: qrPayload.pairingId,
        secret: qrPayload.secret,
        phonePublicKey: phoneKey.spki,
        phoneName: 'جوال أحمد',
      }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as { sas: string };

    // Reusing same QR returns 409
    const reuseRes = await fetch(`${baseUrl}/api/pairing/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairingId: qrPayload.pairingId,
        secret: qrPayload.secret,
        phonePublicKey: phoneKey.spki,
        phoneName: 'جوال أحمد',
      }),
    });
    expect(reuseRes.status).toBe(409);

    const expectedSas = await computeSasCode(qrPayload.pairingId, desktopKey.spki, phoneKey.spki);
    expect(claimed.sas).toBe(expectedSas);

    // 5. Desktop approves
    const approveRes = await fetch(`${baseUrl}/api/pairing/sessions/${qrPayload.pairingId}/decision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approve: true, permissions: { view: true, control: true, files: true } }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { pairing: { pairingId: string } };

    // 6. Connect both over WS, start a session, then revoke and verify session.ended + pairing.revoked
    const wsUrl = baseUrl.replace('http', 'ws') + '/ws';
    const deskWs = new WebSocket(wsUrl);
    const phoneWs = new WebSocket(wsUrl);

    const deskMsgs: Array<{ type: string; [k: string]: unknown }> = [];
    const phoneMsgs: Array<{ type: string; [k: string]: unknown }> = [];

    await Promise.all([
      new Promise<void>((res) => deskWs.on('open', () => {
        deskWs.send(JSON.stringify({ type: 'auth', token: desktop.token }));
        res();
      })),
      new Promise<void>((res) => phoneWs.on('open', () => {
        phoneWs.send(JSON.stringify({ type: 'auth', token: phone.token }));
        res();
      })),
    ]);

    deskWs.on('message', (d) => deskMsgs.push(JSON.parse(d.toString())));
    phoneWs.on('message', (d) => phoneMsgs.push(JSON.parse(d.toString())));

    await new Promise((r) => setTimeout(r, 80));
    expect(phoneMsgs.some((m) => m.type === 'presence' && m.online === true)).toBe(true);

    // Request and accept session
    phoneWs.send(
      JSON.stringify({
        type: 'session.request',
        sessionId: 'sess-1',
        desktopId: desktop.desktopId,
        purpose: 'desktop',
        ts: nowMs,
        sig: 'dummy-for-ws-hub',
      })
    );
    const waitForMsg = async (list: any[], pred: (m: any) => boolean, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (list.some(pred)) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
      return list.some(pred);
    };

    expect(await waitForMsg(deskMsgs, (m) => m.type === 'session.request' && m.sessionId === 'sess-1')).toBe(true);

    deskWs.send(JSON.stringify({ type: 'session.accept', sessionId: 'sess-1' }));
    expect(await waitForMsg(phoneMsgs, (m) => m.type === 'session.accepted' && m.sessionId === 'sess-1')).toBe(true);

    // Revoke pairing
    const revRes = await fetch(`${baseUrl}/api/devices/pairings/${approved.pairing.pairingId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${phone.token}` },
    });
    expect(revRes.status).toBe(200);

    expect(await waitForMsg(phoneMsgs, (m) => m.type === 'session.ended' && m.sessionId === 'sess-1')).toBe(true);
    expect(await waitForMsg(deskMsgs, (m) => m.type === 'session.ended' && m.sessionId === 'sess-1')).toBe(true);
    expect(await waitForMsg(phoneMsgs, (m) => m.type === 'pairing.revoked')).toBe(true);

    deskWs.close();
    phoneWs.close();
  });

  it('rejects expired QR and handles rejected pairing', async () => {
    const phoneKey = genKeyPair();
    const desktopKey = genKeyPair();

    const phone = await (
      await fetch(`${baseUrl}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneName: 'P', phonePublicKey: phoneKey.spki }),
      })
    ).json();
    const desktop = await (
      await fetch(`${baseUrl}/api/desktops/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'D', publicKey: desktopKey.spki }),
      })
    ).json();

    const sess1 = await (
      await fetch(`${baseUrl}/api/pairing/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    const qr1 = decodeQrHash(sess1.qrUrl);

    // Advance time > 2 min
    nowMs += 130_000;
    const expClaim = await fetch(`${baseUrl}/api/pairing/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingId: qr1.pairingId, secret: qr1.secret, phonePublicKey: phoneKey.spki }),
    });
    expect(expClaim.status).toBe(410);

    // Open new session and reject it
    const sess2 = await (
      await fetch(`${baseUrl}/api/pairing/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    const qr2 = decodeQrHash(sess2.qrUrl);

    await fetch(`${baseUrl}/api/pairing/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingId: qr2.pairingId, secret: qr2.secret, phonePublicKey: phoneKey.spki }),
    });

    const rejRes = await fetch(`${baseUrl}/api/pairing/sessions/${qr2.pairingId}/decision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approve: false }),
    });
    expect((await rejRes.json()).status).toBe('rejected');
  });

  it('supports direct IP discovery & zero-QR direct pairing with matching SAS', async () => {
    const phoneKey = genKeyPair();
    const desktopKey = genKeyPair();

    const phone = (await (
      await fetch(`${baseUrl}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneName: 'آيفون مباشر', phonePublicKey: phoneKey.spki, timezone: 'Asia/Riyadh' }),
      })
    ).json()) as { accountId: string; deviceId: string; token: string };

    const desktop = (await (
      await fetch(`${baseUrl}/api/desktops/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'كمبيوتر البيت', publicKey: desktopKey.spki }),
      })
    ).json()) as { desktopId: string; token: string };

    // Discover while offline
    const discOffRes = await fetch(`${baseUrl}/api/pairing/discover`);
    expect(discOffRes.status).toBe(200);
    const discOff = (await discOffRes.json()) as Array<{ desktopId: string; name: string; online: boolean }>;
    expect(discOff).toHaveLength(1);
    expect(discOff[0]).toMatchObject({ desktopId: desktop.desktopId, name: 'كمبيوتر البيت', online: false });

    // Direct pair while offline fails with 409
    const offDirectRes = await fetch(`${baseUrl}/api/pairing/direct`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ desktopId: desktop.desktopId }),
    });
    expect(offDirectRes.status).toBe(409);

    // Connect desktop over WS
    const wsUrl = baseUrl.replace('http', 'ws') + '/ws';
    const deskWs = new WebSocket(wsUrl);
    const deskMsgs: Array<{ type: string; [k: string]: unknown }> = [];
    await new Promise<void>((res) =>
      deskWs.on('open', () => {
        deskWs.send(JSON.stringify({ type: 'auth', token: desktop.token }));
        res();
      })
    );
    deskWs.on('message', (d) => deskMsgs.push(JSON.parse(d.toString())));
    await new Promise((r) => setTimeout(r, 60));

    // Discover now shows online
    const discOn = (await (await fetch(`${baseUrl}/api/pairing/discover`)).json()) as Array<{
      desktopId: string;
      online: boolean;
    }>;
    expect(discOn[0].online).toBe(true);

    // Direct pair request pushes pairing.direct_request to desktop
    const directRes = await fetch(`${baseUrl}/api/pairing/direct`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ desktopId: desktop.desktopId }),
    });
    expect(directRes.status).toBe(201);
    const direct = (await directRes.json()) as {
      pairingId: string;
      sas: string;
      expiresAt: string;
      desktopName: string;
      status: string;
    };
    expect(direct.status).toBe('claimed');
    expect(direct.desktopName).toBe('كمبيوتر البيت');

    const expectedSas = await computeSasCode(direct.pairingId, desktopKey.spki, phoneKey.spki);
    expect(direct.sas).toBe(expectedSas);

    await new Promise((r) => setTimeout(r, 60));
    const wsReq = deskMsgs.find((m) => m.type === 'pairing.direct_request');
    expect(wsReq).toBeDefined();
    expect(wsReq?.pairingId).toBe(direct.pairingId);
    expect(wsReq?.sas).toBe(expectedSas);
    expect(wsReq?.phoneName).toBe('آيفون مباشر');

    // Desktop approves with unattended=true
    const approveRes = await fetch(`${baseUrl}/api/pairing/sessions/${direct.pairingId}/decision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        approve: true,
        permissions: { view: true, control: true, files: true, unattended: true },
      }),
    });
    expect(approveRes.status).toBe(200);

    // Phone polls session and sees approved
    const pollRes = await fetch(`${baseUrl}/api/pairing/sessions/${direct.pairingId}`, {
      headers: { Authorization: `Bearer ${phone.token}` },
    });
    const polled = (await pollRes.json()) as { status: string; pairing?: { permissions: { unattended: boolean } } };
    expect(polled.status).toBe('approved');
    expect(polled.pairing?.permissions.unattended).toBe(true);

    deskWs.close();
  });

  it('transfers pairing across origins via single-use link-token and clones unattended permissions', async () => {
    const phone1Key = genKeyPair();
    const phone2Key = genKeyPair();
    const desktopKey = genKeyPair();

    const phone1 = (await (
      await fetch(`${baseUrl}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneName: 'آيفون النفق', phonePublicKey: phone1Key.spki, timezone: 'Asia/Riyadh' }),
      })
    ).json()) as { accountId: string; deviceId: string; token: string };

    const desktop = (await (
      await fetch(`${baseUrl}/api/desktops/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'كمبيوتر دائم', publicKey: desktopKey.spki }),
      })
    ).json()) as { desktopId: string; token: string };

    // Connect desktop WS so we can direct-pair and verify pairings.changed notification
    const wsUrl = baseUrl.replace('http', 'ws') + '/ws';
    const deskWs = new WebSocket(wsUrl);
    const deskMsgs: Array<{ type: string; [k: string]: unknown }> = [];
    await new Promise<void>((res) =>
      deskWs.on('open', () => {
        deskWs.send(JSON.stringify({ type: 'auth', token: desktop.token }));
        res();
      })
    );
    deskWs.on('message', (d) => deskMsgs.push(JSON.parse(d.toString())));
    await new Promise((r) => setTimeout(r, 60));

    // Pair phone1 with desktop (unattended=true)
    const direct = (await (
      await fetch(`${baseUrl}/api/pairing/direct`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${phone1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ desktopId: desktop.desktopId }),
      })
    ).json()) as { pairingId: string };

    await fetch(`${baseUrl}/api/pairing/sessions/${direct.pairingId}/decision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        approve: true,
        permissions: { view: true, control: true, files: true, unattended: true },
      }),
    });

    // Mint link transfer token from phone1
    const tokRes = await fetch(`${baseUrl}/api/devices/link-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone1.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(tokRes.status).toBe(200);
    const tokData = (await tokRes.json()) as { token: string; expiresAt: string };
    expect(tokData.token.length).toBeGreaterThan(20);

    // Claim token from new origin (phone2)
    const claimRes = await fetch(`${baseUrl}/api/devices/link-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tokData.token,
        phonePublicKey: phone2Key.spki,
        phoneName: 'آيفون IP الدائم',
      }),
    });
    expect(claimRes.status).toBe(201);
    const phone2 = (await claimRes.json()) as {
      accountId: string;
      deviceId: string;
      token: string;
      timezone: string;
    };
    expect(phone2.accountId).toBe(phone1.accountId);
    expect(phone2.deviceId).not.toBe(phone1.deviceId);
    expect(phone2.timezone).toBe('Asia/Riyadh');

    // Single-use token cannot be claimed twice
    const reuseRes = await fetch(`${baseUrl}/api/devices/link-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tokData.token,
        phonePublicKey: phone2Key.spki,
        phoneName: 'آيفون مكرر',
      }),
    });
    expect(reuseRes.status).toBe(404);

    // Desktop receives pairings.changed over WS
    await new Promise((r) => setTimeout(r, 60));
    expect(deskMsgs.some((m) => m.type === 'pairings.changed')).toBe(true);

    // Phone2 immediately sees the cloned pairing with unattended=true
    const devRes = await fetch(`${baseUrl}/api/devices`, {
      headers: { Authorization: `Bearer ${phone2.token}` },
    });
    expect(devRes.status).toBe(200);
    const devData = (await devRes.json()) as {
      devices: Array<{ deviceId: string; permissions: { view: boolean; control: boolean; files: boolean; unattended: boolean } }>;
    };
    expect(devData.devices).toHaveLength(1);
    expect(devData.devices[0].deviceId).toBe(desktop.desktopId);
    expect(devData.devices[0].permissions).toEqual({
      view: true,
      control: true,
      files: true,
      unattended: true,
    });

    // Expired link token is rejected
    const tokRes2 = await fetch(`${baseUrl}/api/devices/link-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${phone1.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const tokData2 = (await tokRes2.json()) as { token: string };
    nowMs += 11 * 60_000;
    const expRes = await fetch(`${baseUrl}/api/devices/link-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tokData2.token,
        phonePublicKey: phone2Key.spki,
      }),
    });
    expect(expRes.status).toBe(404);

    deskWs.close();
  });

  it('persists Local Root CA and reuses it across leaf cert loads', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-ca-test-'));
    try {
      const first = ensureLanTlsCerts(tmpDir);
      expect(first.caCert).toContain('BEGIN CERTIFICATE');
      expect(first.cert).toContain('BEGIN CERTIFICATE');
      expect(fs.existsSync(path.join(tmpDir, 'lan-ca-cert.pem'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'lan-cert.pem'))).toBe(true);

      // Second call reuses exact same CA and leaf cert
      const second = ensureLanTlsCerts(tmpDir);
      expect(second.caCert).toBe(first.caCert);
      expect(second.cert).toBe(first.cert);

      // Deleting only the leaf cert regenerates leaf using the SAME Root CA
      fs.unlinkSync(path.join(tmpDir, 'lan-cert.pem'));
      const third = ensureLanTlsCerts(tmpDir);
      expect(third.caCert).toBe(first.caCert);
      expect(third.cert).not.toBe(first.cert);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
