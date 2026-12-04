import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig, type ServerConfig } from '../src/config.js';
import { hashToken, newId } from '../src/crypto.js';
import { PC_TOOL_DECLARATIONS, executePcTool } from '../src/assistant/pcTools.js';
import type { PcQuickCommand, WsServerMessage } from '@jisr/shared';

function makeTempConfig(): { config: ServerConfig; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-ft-test-'));
  const config = loadConfig({
    port: 0,
    databasePath: path.join(tmpDir, 'test.sqlite'),
    mobileDistDir: path.join(tmpDir, 'dist-empty'),
    publicUrl: 'http://127.0.0.1:3456',
    callProvider: 'mock',
    devSelfSigned: false,
    turnUrls: [],
  });
  return { config, tmpDir };
}

function seedPairedAccount(ctx: AppContext) {
  const accountId = newId();
  const desktopId = newId();
  const phoneId = newId();
  const desktopToken = 'desk_tok_' + newId();
  const phoneToken = 'phone_tok_' + newId();
  const nowIso = new Date().toISOString();

  ctx.db
    .prepare(`INSERT INTO accounts (id, settings_json, created_at) VALUES (?, '{}', ?)`)
    .run(accountId, nowIso);

  ctx.db
    .prepare(
      `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, created_at, last_seen_at)
       VALUES (?, ?, 'desktop', 'EYAD-PC', 'pk-d', ?, ?, ?)`
    )
    .run(desktopId, accountId, hashToken(desktopToken), nowIso, nowIso);

  ctx.db
    .prepare(
      `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, created_at, last_seen_at)
       VALUES (?, ?, 'phone', 'iPhone Eyad', 'pk-p', ?, ?, ?)`
    )
    .run(phoneId, accountId, hashToken(phoneToken), nowIso, nowIso);

  ctx.db
    .prepare(
      `INSERT INTO pairings (id, account_id, desktop_id, phone_id, perm_view, perm_control, perm_files, perm_unattended, created_at)
       VALUES (?, ?, ?, ?, 1, 1, 1, 1, ?)`
    )
    .run(newId(), accountId, desktopId, phoneId, nowIso);

  return { accountId, desktopId, phoneId, desktopToken, phoneToken };
}

describe('Voice Bidirectional File Transfer (PC <-> Phone)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('declares both send_file_to_phone and request_file_from_phone tools for Gemini Voice & Text', () => {
    const names = PC_TOOL_DECLARATIONS.map((t) => t.name);
    expect(names).toContain('send_file_to_phone');
    expect(names).toContain('request_file_from_phone');
  });

  it('PC -> Phone: send_file_to_phone registers file, pushes file.push_ready, and streams exact bytes with SHA-256', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, desktopId, phoneId, phoneToken } = seedPairedAccount(ctx);
    const sampleBytes = Buffer.from('Jisr Bidirectional PDF Content - تقرير جسر ١٢٣٤٥\n'.repeat(400), 'utf8');
    const sampleSha = crypto.createHash('sha256').update(sampleBytes).digest('hex');
    const fakePcPath = 'C:\\Users\\Eyad\\Desktop\\report.pdf';

    const phoneMessages: WsServerMessage[] = [];
    const receivedPcCmds: PcQuickCommand[] = [];

    // Stub hub online status, phone push, and desktop command execution
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId || id === phoneId;
    ctx.hub.sendToAccountPhones = (_acc: string, msg: WsServerMessage) => {
      phoneMessages.push(msg);
    };
    ctx.hub.executePcCommandForAccount = async (_acc: string, cmd: PcQuickCommand) => {
      return {
        ...(await ctx.hub.executePcCommandOnDesktop(desktopId, phoneId, cmd)),
        desktopName: 'EYAD-PC',
      };
    };
    ctx.hub.executePcCommandOnDesktop = async (_deskId: string, _fromId: string, cmd: PcQuickCommand) => {
      receivedPcCmds.push(cmd);
      if (cmd.kind === 'stat_file') {
        expect(cmd.unrestricted).toBe(true);
        return {
          ok: true,
          data: {
            name: 'report.pdf',
            fullPath: fakePcPath,
            size: sampleBytes.length,
            mime: 'application/pdf',
            sha256: sampleSha,
          },
        };
      }
      if (cmd.kind === 'read_file_slice') {
        expect(cmd.unrestricted).toBe(true);
        const slice = sampleBytes.subarray(cmd.offset, cmd.offset + cmd.length);
        return {
          ok: true,
          data: { b64: slice.toString('base64'), bytesRead: slice.length },
        };
      }
      return { ok: false, error: 'unexpected command' };
    };

    const toolRes = await executePcTool(
      { hub: ctx.hub, db: ctx.db, accountId, config },
      'send_file_to_phone',
      { query: fakePcPath }
    );

    expect(toolRes.ok).toBe(true);
    const result = toolRes.result as Record<string, unknown>;
    expect(result.action).toBe('send_file_to_phone');
    expect(result.name).toBe('report.pdf');
    expect(result.sha256).toBe(sampleSha);
    expect(result.phoneOnline).toBe(true);

    // Phone received immediate file.push_ready notification
    const pushMsg = phoneMessages.find((m) => m.type === 'file.push_ready');
    expect(pushMsg).toBeDefined();
    expect(pushMsg).toMatchObject({
      type: 'file.push_ready',
      downloadId: result.downloadId,
      name: 'report.pdf',
      size: sampleBytes.length,
      mime: 'application/pdf',
      sha256: sampleSha,
    });

    // Phone streams exact bytes over HTTPS /api/downloads/:id/stream
    const streamRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/downloads/${encodeURIComponent(String(result.downloadId))}/stream`,
      headers: { authorization: `Bearer ${phoneToken}` },
    });

    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.headers['x-file-sha256']).toBe(sampleSha);
    expect(streamRes.headers['content-type']).toBe('application/pdf');
    expect(streamRes.rawPayload.equals(sampleBytes)).toBe(true);
    expect(receivedPcCmds.some((c) => c.kind === 'read_file_slice' && c.unrestricted)).toBe(true);
  });

  it('Phone -> PC: request_file_from_phone pushes picker & /api/downloads/upload-to-pc writes multi-chunk file to PC', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, desktopId, phoneId, phoneToken } = seedPairedAccount(ctx);
    const phoneMessages: WsServerMessage[] = [];
    const desktopChunks = new Map<string, Buffer[]>();

    ctx.hub.isDeviceOnline = (id: string) => id === desktopId || id === phoneId;
    ctx.hub.sendToAccountPhones = (_acc: string, msg: WsServerMessage) => {
      phoneMessages.push(msg);
    };
    ctx.hub.executePcCommandOnDesktop = async (_deskId: string, _fromId: string, cmd: PcQuickCommand) => {
      if (cmd.kind === 'write_file_chunk') {
        const list = desktopChunks.get(cmd.uploadId) ?? [];
        list.push(Buffer.from(cmd.b64, 'base64'));
        desktopChunks.set(cmd.uploadId, list);
        if (!cmd.eof) {
          return { ok: true, data: { completed: false, bytesWritten: cmd.offset + Buffer.from(cmd.b64, 'base64').length } };
        }
        const merged = Buffer.concat(list);
        const sha256 = crypto.createHash('sha256').update(merged).digest('hex');
        return {
          ok: true,
          data: {
            completed: true,
            savedPath: `C:\\Users\\Eyad\\Desktop\\${cmd.fileName}`,
            savedName: cmd.fileName,
            size: merged.length,
            sha256,
            mime: 'image/png',
          },
        };
      }
      return { ok: false, error: 'unexpected command' };
    };

    // 1. Voice speaker invokes request_file_from_phone
    const reqRes = await executePcTool(
      { hub: ctx.hub, db: ctx.db, accountId, config },
      'request_file_from_phone',
      { destFolder: 'Desktop', openAfterSave: true }
    );
    expect(reqRes.ok).toBe(true);
    expect(reqRes.result).toMatchObject({
      action: 'request_file_from_phone',
      mode: 'picker',
      destFolder: 'Desktop',
      openAfterSave: true,
      phoneOnline: true,
    });
    expect(phoneMessages.some((m) => m.type === 'file.upload_request')).toBe(true);

    // 2. Phone uploads a binary file in 2 chunks to /api/downloads/upload-to-pc
    const part1 = Buffer.from('PNG_HEADER_PART_ONE_1234567890');
    const part2 = Buffer.from('PNG_BODY_PART_TWO_ABCDEFGHIJ');
    const fullExpected = Buffer.concat([part1, part2]);
    const expectedSha = crypto.createHash('sha256').update(fullExpected).digest('hex');
    const uploadId = 'up_test_001';

    const r1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/downloads/upload-to-pc',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {
        uploadId,
        name: 'photo-from-iphone.png',
        mime: 'image/png',
        offset: 0,
        b64: part1.toString('base64'),
        eof: false,
        destFolder: 'Desktop',
        openAfterSave: true,
      },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ ok: true, completed: false });

    const r2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/downloads/upload-to-pc',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {
        uploadId,
        name: 'photo-from-iphone.png',
        mime: 'image/png',
        offset: part1.length,
        b64: part2.toString('base64'),
        eof: true,
        destFolder: 'Desktop',
        openAfterSave: true,
      },
    });
    expect(r2.statusCode).toBe(200);
    const body2 = r2.json() as Record<string, unknown>;
    expect(body2).toMatchObject({
      ok: true,
      completed: true,
      savedName: 'photo-from-iphone.png',
      size: fullExpected.length,
      sha256: expectedSha,
      desktopName: 'EYAD-PC',
    });

    // Verify catalog row created on desktop side
    const row = ctx.db
      .prepare('SELECT name, size, sha256, device_kind FROM downloads_catalog WHERE id = ?')
      .get(String(body2.downloadId)) as { name: string; size: number; sha256: string; device_kind: string } | undefined;
    expect(row).toEqual({
      name: 'photo-from-iphone.png',
      size: fullExpected.length,
      sha256: expectedSha,
      device_kind: 'desktop',
    });
  });

  it('Phone -> PC auto-catalog: detects existing phone file in downloads_catalog and emits auto_catalog mode', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, phoneId } = seedPairedAccount(ctx);
    const phoneItemId = newId();
    const nowIso = new Date().toISOString();
    ctx.db
      .prepare(
        `INSERT INTO downloads_catalog (
          id, account_id, device_id, device_name, device_kind,
          name, mime, size, sha256, source, local_ref, completed_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, 'iPhone Eyad', 'phone', 'invoice-2026.pdf', 'application/pdf', 2048, 'abc', 'imported', 'idb:1', ?, ?, NULL)`
      )
      .run(phoneItemId, accountId, phoneId, nowIso, nowIso);

    const phoneMessages: WsServerMessage[] = [];
    ctx.hub.isDeviceOnline = (id: string) => id === phoneId;
    ctx.hub.sendToAccountPhones = (_acc: string, msg: WsServerMessage) => {
      phoneMessages.push(msg);
    };

    const res = await executePcTool(
      { hub: ctx.hub, db: ctx.db, accountId, config },
      'request_file_from_phone',
      { query: 'invoice' }
    );
    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({
      mode: 'auto_catalog',
      catalogItemId: phoneItemId,
      catalogItemName: 'invoice-2026.pdf',
    });
    expect(phoneMessages[0]).toMatchObject({
      type: 'file.upload_request',
      catalogItemId: phoneItemId,
    });
  });

  it('upload-to-pc drops openAfterSave and destFolder for a phone without control permission', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const { desktopId, phoneId, phoneToken } = seedPairedAccount(ctx);
    ctx.db.prepare('UPDATE pairings SET perm_control = 0 WHERE phone_id = ?').run(phoneId);
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    const sent: PcQuickCommand[] = [];
    ctx.hub.executePcCommandOnDesktop = async (_d: string, _p: string, cmd: PcQuickCommand) => {
      sent.push(cmd);
      return { ok: true, data: { completed: false, bytesWritten: 3 } };
    };

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/downloads/upload-to-pc',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {
        uploadId: 'up_noctl_1',
        name: 'evil.exe',
        offset: 0,
        b64: Buffer.from('abc').toString('base64'),
        eof: false,
        destFolder: 'C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
        openAfterSave: true,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(sent[0]).toMatchObject({ kind: 'write_file_chunk', openAfterSave: false, destFolder: undefined });

    const upload = (destFolder: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/downloads/upload-to-pc',
        headers: { authorization: `Bearer ${phoneToken}` },
        payload: { uploadId: 'up_ctl_2', name: 'a.png', offset: 0, b64: '', eof: false, destFolder, openAfterSave: true },
      });

    // Named folder aliases still work without control permission
    await upload('Desktop');
    expect(sent[1]).toMatchObject({ destFolder: 'Desktop', openAfterSave: false });

    // With control permission, both pass through
    ctx.db.prepare('UPDATE pairings SET perm_control = 1 WHERE phone_id = ?').run(phoneId);
    await upload('D:\\Work');
    expect(sent[2]).toMatchObject({ destFolder: 'D:\\Work', openAfterSave: true });
  });

  it('hub strips a phone-supplied unrestricted flag before relaying pc.command to the desktop', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const { accountId, desktopId, phoneId } = seedPairedAccount(ctx);
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    const relayed: WsServerMessage[] = [];
    ctx.hub.sendToDevice = (_id: string, msg: WsServerMessage) => {
      relayed.push(msg);
      return true;
    };

    const hubInternals = ctx.hub as unknown as {
      handleAuthenticatedMessage: (client: unknown, msg: unknown) => void;
    };
    hubInternals.handleAuthenticatedMessage(
      {
        socket: { readyState: 1, send: () => {} },
        device: { deviceId: phoneId, accountId, kind: 'phone', name: 'iPhone', publicKey: 'pk-p' },
      },
      {
        type: 'pc.command',
        reqId: 'r1',
        desktopId,
        cmd: { kind: 'read_file_slice', filePath: 'C:\\secret.txt', offset: 0, length: 10, unrestricted: true },
      }
    );

    const msg = relayed.find((m) => m.type === 'pc.command') as { cmd: PcQuickCommand } | undefined;
    expect(msg).toBeDefined();
    expect((msg!.cmd as { unrestricted?: boolean }).unrestricted).toBeUndefined();
  });

  it('PC pulls a phone-only file: asks that phone, and a preview copy never enters the catalog', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const { accountId, desktopId, phoneId, desktopToken, phoneToken } = seedPairedAccount(ctx);
    const phoneItemId = newId();
    const nowIso = new Date().toISOString();
    ctx.db
      .prepare(
        `INSERT INTO downloads_catalog (id, account_id, device_id, device_name, device_kind, name, mime, size, sha256, source, local_ref, completed_at, updated_at, deleted_at)
         VALUES (?, ?, ?, 'iPhone Eyad', 'phone', 'IMG_0001.jpg', 'image/jpeg', 1234, NULL, 'imported', 'idb:x', ?, ?, NULL)`
      )
      .run(phoneItemId, accountId, phoneId, nowIso, nowIso);

    const sent: Array<{ to: string; msg: WsServerMessage }> = [];
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId || id === phoneId;
    ctx.hub.sendToDevice = (to: string, msg: WsServerMessage) => {
      sent.push({ to, msg });
      return true;
    };

    // Only a desktop may pull
    const byPhone = await ctx.app.inject({
      method: 'POST',
      url: `/api/downloads/${phoneItemId}/pull-to-pc`,
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: { preview: true },
    });
    expect(byPhone.statusCode).toBe(403);

    const pull = await ctx.app.inject({
      method: 'POST',
      url: `/api/downloads/${phoneItemId}/pull-to-pc`,
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: { preview: true },
    });
    expect(pull.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(phoneId);
    expect(sent[0].msg).toMatchObject({
      type: 'file.upload_request',
      catalogItemId: phoneItemId,
      desktopId,
      preview: true,
    });

    // Phone offline → clear error instead of a silent wait
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    const offline = await ctx.app.inject({
      method: 'POST',
      url: `/api/downloads/${phoneItemId}/pull-to-pc`,
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: {},
    });
    expect(offline.statusCode).toBe(503);

    // The phone answers with a preview upload: forwarded as preview, no catalog row added
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId || id === phoneId;
    const cmds: PcQuickCommand[] = [];
    ctx.hub.executePcCommandOnDesktop = async (_d: string, _f: string, cmd: PcQuickCommand) => {
      cmds.push(cmd);
      return {
        ok: true,
        data: { completed: true, savedPath: 'C:\Temp\jisr-preview\IMG_0001.jpg', savedName: 'IMG_0001.jpg', size: 3, mime: 'image/jpeg' },
      };
    };
    const countBefore = (ctx.db.prepare('SELECT COUNT(*) AS n FROM downloads_catalog').get() as { n: number }).n;
    const up = await ctx.app.inject({
      method: 'POST',
      url: '/api/downloads/upload-to-pc',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {
        uploadId: 'u_preview_1',
        name: 'IMG_0001.jpg',
        mime: 'image/jpeg',
        offset: 0,
        b64: Buffer.from('abc').toString('base64'),
        eof: true,
        desktopId,
        preview: true,
        destFolder: 'Desktop',
      },
    });
    expect(up.statusCode).toBe(200);
    expect(cmds[0]).toMatchObject({ kind: 'write_file_chunk', preview: true, destFolder: undefined });
    const countAfter = (ctx.db.prepare('SELECT COUNT(*) AS n FROM downloads_catalog').get() as { n: number }).n;
    expect(countAfter).toBe(countBefore);
  });
});
