import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashToken, newId } from '../src/crypto.js';
import { PC_TOOL_DECLARATIONS, executePcTool } from '../src/assistant/pcTools.js';
import { formatMemoriesForSystemPrompt } from '../src/routes/memories.js';
import type { PcQuickCommand, WsServerMessage } from '@jisr/shared';

function makeTempConfig() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-pro-test-'));
  const config = loadConfig({
    port: 0,
    databasePath: path.join(tmpDir, 'test.sqlite'),
    mobileDistDir: path.join(tmpDir, 'dist-empty'),
    publicUrl: 'http://127.0.0.1:3456',
    lanUrl: 'https://192.168.100.111:3457',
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

  ctx.db.prepare(`INSERT INTO accounts (id, settings_json, created_at) VALUES (?, '{}', ?)`).run(accountId, nowIso);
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

describe('Jisr Pro Features Suite (Clipboard, Memory, Content Search, Briefing, Alerts, iOS Shortcuts)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('declares all new AI tools (remember_fact, forget_fact, list_memories, search_file_content, get_daily_briefing)', () => {
    const names = new Set(PC_TOOL_DECLARATIONS.map((t) => t.name));
    expect(names.has('remember_fact')).toBe(true);
    expect(names.has('forget_fact')).toBe(true);
    expect(names.has('list_memories')).toBe(true);
    expect(names.has('search_file_content')).toBe(true);
    expect(names.has('get_daily_briefing')).toBe(true);
  });

  it('Universal Clipboard: syncs phone -> PC (calling clipboard_set), pulls PC clipboard -> phone, and deduplicates', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { desktopId, phoneToken } = seedPairedAccount(ctx);
    let currentPcClip = 'initial-pc-text';
    const otherDeviceMsgs: WsServerMessage[] = [];

    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    ctx.hub.sendToAccountOtherDevices = (_acc, _ex, msg) => otherDeviceMsgs.push(msg);
    ctx.hub.executePcCommandForAccount = async (_acc, cmd: PcQuickCommand) => {
      if (cmd.kind === 'clipboard_set') {
        currentPcClip = cmd.text;
        return { ok: true, desktopName: 'EYAD-PC', data: { length: cmd.text.length } };
      }
      if (cmd.kind === 'clipboard_get') {
        return { ok: true, desktopName: 'EYAD-PC', data: { text: currentPcClip } };
      }
      return { ok: false, error: 'unexpected' };
    };

    // Phone syncs text -> lands on PC clipboard immediately
    const rPush = await ctx.app.inject({
      method: 'POST',
      url: '/api/clipboard/sync',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: { text: 'https://jisr.local/demo-code-123' },
    });
    expect(rPush.statusCode).toBe(200);
    expect(rPush.json()).toMatchObject({ ok: true, changed: true, pushedToPc: true });
    expect(currentPcClip).toBe('https://jisr.local/demo-code-123');
    expect(otherDeviceMsgs.some((m) => m.type === 'clipboard.updated')).toBe(true);

    // Duplicate sync does not re-insert
    const rDup = await ctx.app.inject({
      method: 'POST',
      url: '/api/clipboard/sync',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: { text: 'https://jisr.local/demo-code-123' },
    });
    expect(rDup.json()).toMatchObject({ ok: true, changed: false });

    // PC copies something new -> phone pulls live PC clipboard
    currentPcClip = 'كود تفعيل من الويندوز 9988';
    const rPull = await ctx.app.inject({
      method: 'POST',
      url: '/api/clipboard/pull-pc',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(rPull.statusCode).toBe(200);
    expect(rPull.json()).toMatchObject({ ok: true, text: 'كود تفعيل من الويندوز 9988' });
  });

  it('Long-Term Personal Memory: saves, formats into system prompt, lists, and forgets memories', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, phoneToken } = seedPairedAccount(ctx);
    const toolCtx = { hub: ctx.hub, db: ctx.db, accountId, config };

    const saveRes = await executePcTool(toolCtx, 'remember_fact', {
      content: 'مجلد مشاريعي الأساسي هو C:\\Users\\4msq\\Desktop\\Project',
      category: 'folder',
      key: 'main_project_folder',
    });
    expect(saveRes.ok).toBe(true);

    const promptBlock = formatMemoriesForSystemPrompt(ctx.db, accountId);
    expect(promptBlock).toContain('الذاكرة الشخصية الدائمة');
    expect(promptBlock).toContain('C:\\Users\\4msq\\Desktop\\Project');

    const apiList = await ctx.app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(apiList.statusCode).toBe(200);
    expect((apiList.json() as { items: unknown[] }).items).toHaveLength(1);

    const forgetRes = await executePcTool(toolCtx, 'forget_fact', { query: 'main_project_folder' });
    expect(forgetRes.ok).toBe(true);
    expect(forgetRes.result).toEqual({ deleted: 1 });
    expect(formatMemoriesForSystemPrompt(ctx.db, accountId)).toBe('');
  });

  it('File Content Search: forwards search_file_content command to Desktop cleanly', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId } = seedPairedAccount(ctx);
    const sent: PcQuickCommand[] = [];
    ctx.hub.executePcCommandForAccount = async (_acc, cmd: PcQuickCommand) => {
      sent.push(cmd);
      return {
        ok: true,
        desktopName: 'EYAD-PC',
        data: {
          query: 'شركة النور',
          scannedCount: 12,
          matchCount: 1,
          matches: [
            {
              fullPath: 'C:\\Users\\Eyad\\Documents\\contract-2026.docx',
              name: 'contract-2026.docx',
              ext: '.docx',
              size: 42000,
              snippet: '...اتفاقية توريد مع شركة النور للتقنية...',
            },
          ],
        },
      };
    };

    const res = await executePcTool(
      { hub: ctx.hub, db: ctx.db, accountId, config },
      'search_file_content',
      { query: 'شركة النور', extensions: ['.pdf', '.docx'] }
    );
    expect(res.ok).toBe(true);
    expect(sent[0]).toMatchObject({
      kind: 'search_file_content',
      query: 'شركة النور',
      extensions: ['.pdf', '.docx'],
    });
    expect((res.result as { matchCount: number }).matchCount).toBe(1);
  });

  it('Smart PC Alerts & Daily Briefing: emits alert to phone, reflects unread count in briefing, and marks read', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { desktopId, desktopToken, phoneToken } = seedPairedAccount(ctx);
    const phoneMsgs: WsServerMessage[] = [];
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    ctx.hub.sendToAccountPhones = (_acc, msg) => phoneMsgs.push(msg);

    const emitRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/alerts/emit',
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: {
        kind: 'download_done',
        severity: 'info',
        title: 'اكتمل تحميل ملف كبير',
        body: 'تم تحميل «video-4k.mp4» (120 ميجابايت)',
      },
    });
    expect(emitRes.statusCode).toBe(200);
    expect(phoneMsgs.some((m) => m.type === 'pc.alert')).toBe(true);

    // Daily briefing reflects unread alert & online desktop
    const briefRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/briefing?tz=Asia/Riyadh',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(briefRes.statusCode).toBe(200);
    const brief = briefRes.json() as {
      pcStatus: { online: boolean; unreadAlerts: number };
      spokenSummaryAr: string;
    };
    expect(brief.pcStatus.online).toBe(true);
    expect(brief.pcStatus.unreadAlerts).toBe(1);
    expect(brief.spokenSummaryAr).toContain('EYAD-PC');

    // Mark alerts read
    const readRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/alerts/mark-read',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {},
    });
    expect(readRes.statusCode).toBe(200);
    const listRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/alerts',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect((listRes.json() as { unreadCount: number }).unreadCount).toBe(0);
  });

  it('iOS Shortcuts & Siri API: mints key, rejects bad key (401), executes lock & clipboard_send & plain-text briefing', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { desktopId, phoneToken } = seedPairedAccount(ctx);
    const executedCmds: PcQuickCommand[] = [];
    ctx.hub.isDeviceOnline = (id: string) => id === desktopId;
    ctx.hub.executePcCommandForAccount = async (_acc, cmd: PcQuickCommand) => {
      executedCmds.push(cmd);
      return { ok: true, desktopName: 'EYAD-PC', data: { done: true } };
    };

    const statusRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/shortcuts/status',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    const status = statusRes.json() as { key: string; endpointUrl: string; presets: unknown[] };
    expect(status.key).toMatch(/^jisr_sc_/);
    expect(status.endpointUrl).toBe('https://192.168.100.111:3457/api/shortcuts/run');
    expect(status.presets.length).toBeGreaterThanOrEqual(4);

    // Invalid key rejected
    const badRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': 'invalid_key' },
      payload: { action: 'lock' },
    });
    expect(badRes.statusCode).toBe(401);

    // Valid key executes lock PC
    const lockRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { action: 'lock' },
    });
    expect(lockRes.statusCode).toBe(200);
    expect(lockRes.json()).toMatchObject({ ok: true });
    expect(executedCmds[0]).toMatchObject({ kind: 'power', action: 'lock' });

    // Valid key sends clipboard to PC
    const clipRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { action: 'clipboard_send', text: 'نص من اختصار سيري' },
    });
    expect(clipRes.statusCode).toBe(200);
    expect(executedCmds[1]).toMatchObject({ kind: 'clipboard_set', text: 'نص من اختصار سيري' });

    // Plain-text format for Apple Shortcuts "Speak Text"
    const textRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run?format=text',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { action: 'briefing' },
    });
    expect(textRes.statusCode).toBe(200);
    expect(textRes.headers['content-type']).toContain('text/plain');
    expect(textRes.body).toContain('الساعة الآن');

    // Direct contact dialing with surgical Arabic extraction
    const callContactRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { text: 'اتصل على أحمد في جهات الاتصال', sessionId: 'siri-1' },
    });
    expect(callContactRes.statusCode).toBe(200);
    expect(callContactRes.json()).toMatchObject({
      ok: true,
      endCall: true,
      iphoneAction: 'call_contact',
      contactQuery: 'أحمد',
      phoneNumber: '',
    });

    // Direct phone number dialing (including Arabic-Indic digits)
    const callNumRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { text: 'دق على ٠٥٥١٢٣٤٥٦٧', sessionId: 'siri-1' },
    });
    expect(callNumRes.statusCode).toBe(200);
    expect(callNumRes.json()).toMatchObject({
      ok: true,
      endCall: true,
      iphoneAction: 'call_contact',
      contactQuery: '',
      phoneNumber: '0551234567',
    });

    // Instant voice hangup stops Shortcut Repeat loop cleanly
    const hangupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/shortcuts/run',
      headers: { 'x-jisr-shortcut-key': status.key },
      payload: { text: 'انهي المكالمة', sessionId: 'siri-1' },
    });
    expect(hangupRes.statusCode).toBe(200);
    expect(hangupRes.json()).toMatchObject({
      ok: true,
      endCall: true,
      endCallText: 'yes',
      iphoneAction: 'none',
    });

    // Downloadable Jisr.shortcut plist contains exact URL, key, contact calling, and hangup exit
    const dlRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/shortcuts/download?key=${encodeURIComponent(status.key)}`,
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers['content-disposition']).toContain('Jisr.shortcut');
    expect(dlRes.body).toContain('<plist version="1.0">');
    expect(dlRes.body).toContain('https://192.168.100.111:3457/api/shortcuts/run');
    expect(dlRes.body).toContain(status.key);
    expect(dlRes.body).toContain('com.apple.mobilephone.call');
    expect(dlRes.body).toContain('is.workflow.actions.filter.contacts');
    expect(dlRes.body).toContain('endCallText');
  });
});
