import { describe, it, expect, afterEach } from 'vitest';
import { DateTime } from 'luxon';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashToken, newId } from '../src/crypto.js';
import { PC_TOOL_DECLARATIONS, executePcTool } from '../src/assistant/pcTools.js';
import { ProactiveJarvisScheduler } from '../src/proactive/scheduler.js';
import { decodeMimeWord } from '../src/mail/mailClient.js';
import { PushService } from '../src/push.js';
import type { PcQuickCommand, WsServerMessage } from '@jisr/shared';

function makeTempConfig() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jisr-jarvis-test-'));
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

  ctx.db.prepare(`INSERT INTO accounts (id, timezone, settings_json, created_at) VALUES (?, 'Asia/Riyadh', '{}', ?)`).run(accountId, nowIso);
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

describe('Jarvis Full Suite (Scenes, Proactive, Guard Camera, Mail/Calendar Copilot, Web Agent, HUD)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('declares all 10 new Jarvis AI tools cleanly', () => {
    const names = new Set(PC_TOOL_DECLARATIONS.map((t) => t.name));
    for (const tool of [
      'run_scene',
      'list_scenes',
      'web_agent_research',
      'set_guard_mode',
      'capture_guard_photo',
      'toggle_jarvis_hud',
      'fetch_inbox_summary',
      'draft_email_reply',
      'send_email_draft',
      'find_free_slots',
    ]) {
      expect(names.has(tool)).toBe(true);
    }
  });

  it('Jarvis Scenes: seeds 4 builtin Arabic scenes and executes "وضع الشغل" across PC commands', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, desktopId, phoneToken } = seedPairedAccount(ctx);
    const cmds: PcQuickCommand[] = [];
    ctx.hub.isDeviceOnline = (id) => id === desktopId;
    ctx.hub.executePcCommandForAccount = async (_acc, cmd) => {
      cmds.push(cmd);
      return { ok: true, desktopName: 'EYAD-PC', data: { ok: true } };
    };

    const listRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/scenes',
      headers: { authorization: `Bearer ${phoneToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    const scenes = (listRes.json() as { items: Array<{ slug: string }> }).items;
    expect(scenes.map((s) => s.slug)).toEqual(expect.arrayContaining(['work', 'gaming', 'away', 'sleep']));

    // Trigger via voice/AI tool using Arabic phrase "وضع الشغل"
    const runRes = await executePcTool({ hub: ctx.hub, db: ctx.db, accountId, config }, 'run_scene', {
      scene: 'وضع الشغل',
    });
    expect(runRes.ok).toBe(true);
    expect(cmds.map((c) => c.kind)).toEqual(expect.arrayContaining(['launch_app', 'volume', 'toggle_jarvis_hud']));
  });

  it('Proactive Jarvis: announces meeting 15m ahead & executes suggested process_kill action on culprit alert', async () => {
    const { config, tmpDir } = makeTempConfig();
    const fixedNow = DateTime.fromISO('2026-12-02T10:00:00', { zone: 'Asia/Riyadh' }).toJSDate();
    const ctx = await createApp(config, { logger: false, startScheduler: false, now: () => fixedNow });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId, desktopId, desktopToken, phoneToken } = seedPairedAccount(ctx);
    const allMsgs: WsServerMessage[] = [];
    const pcCmds: PcQuickCommand[] = [];

    ctx.hub.isDeviceOnline = (id) => id === desktopId;
    ctx.hub.sendToAccountAllDevices = (_acc, msg) => allMsgs.push(msg);
    ctx.hub.executePcCommandForAccount = async (_acc, cmd) => {
      pcCmds.push(cmd);
      return { ok: true, desktopName: 'EYAD-PC', data: { killed: true } };
    };

    // Insert appointment at 10:15 (exactly 15 minutes from fixedNow)
    const createRes = await executePcTool(
      { hub: ctx.hub, db: ctx.db, accountId, config },
      'create_task',
      {
        title: 'اجتماع الفريق الأسبوعي',
        kind: 'appointment',
        date: '2026-12-02',
        startTime: '10:15',
        durationMin: 30,
        tz: 'Asia/Riyadh',
      }
    );
    expect(createRes.ok).toBe(true);

    const pro = new ProactiveJarvisScheduler(ctx.db, ctx.hub, new PushService(ctx.db, config), () => fixedNow);
    await pro.tick();

    const meetingAlert = allMsgs.find((m) => m.type === 'pc.alert' && m.alert.kind === 'meeting_soon');
    expect(meetingAlert).toBeDefined();

    // Emit culprit RAM alert with suggestedAction -> user taps act -> kills process on PC!
    const emitRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/alerts/emit',
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: {
        kind: 'ram_high',
        severity: 'warning',
        title: 'امتلاء الذاكرة (RAM)',
        body: 'استهلاك الرام وصل إلى 94% بسبب chrome — تبيني أقفله؟',
        suggestedAction: {
          label: 'إغلاق chrome الآن',
          kind: 'process_kill',
          payload: { name: 'chrome' },
        },
      },
    });
    const alertId = (emitRes.json() as { alert: { id: string } }).alert.id;

    const actRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/alerts/${alertId}/act`,
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {},
    });
    expect(actRes.statusCode).toBe(200);
    expect(pcCmds[0]).toMatchObject({ kind: 'process_kill', name: 'chrome' });
  });

  it('Auto-Lock & Camera Guard: arms guard, records webcam intrusion snapshot, and pushes critical alert with image', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { desktopId, desktopToken, phoneToken } = seedPairedAccount(ctx);
    const phoneMsgs: WsServerMessage[] = [];
    const pcCmds: PcQuickCommand[] = [];
    ctx.hub.isDeviceOnline = (id) => id === desktopId;
    ctx.hub.sendToAccountPhones = (_acc, msg) => phoneMsgs.push(msg);
    ctx.hub.executePcCommandForAccount = async (_acc, cmd) => {
      pcCmds.push(cmd);
      if (cmd.kind === 'capture_webcam') {
        return {
          ok: true,
          desktopName: 'EYAD-PC',
          data: { imageDataUrl: 'data:image/jpeg;base64,AAAA', source: 'webcam' },
        };
      }
      return { ok: true, desktopName: 'EYAD-PC', data: {} };
    };

    const armRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/guard/settings',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: { armed: true, autoLockOnDisconnect: true, captureOnActivity: true },
    });
    expect(armRes.statusCode).toBe(200);
    expect(pcCmds.some((c) => c.kind === 'set_guard_state' && c.armed)).toBe(true);

    const evRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/guard/event',
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: {
        kind: 'guard_intrusion',
        message: 'تم رصد حركة على الجهاز',
        imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      },
    });
    expect(evRes.statusCode).toBe(200);
    const pushedAlert = phoneMsgs.find((m) => m.type === 'pc.alert' && m.alert.kind === 'guard_intrusion');
    expect(pushedAlert).toBeDefined();
    if (pushedAlert && pushedAlert.type === 'pc.alert') {
      expect(pushedAlert.alert.imageUrl).toBe('data:image/jpeg;base64,/9j/4AAQ');
    }

    // On-demand capture
    const capRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/guard/capture',
      headers: { authorization: `Bearer ${phoneToken}` },
      payload: {},
    });
    expect(capRes.statusCode).toBe(200);
    expect(capRes.json()).toMatchObject({ ok: true, source: 'webcam' });
  });

  it('Inbox & Calendar Copilot + Jarvis HUD: decodes Arabic MIME, creates draft awaiting approval, finds free slots, toggles HUD', async () => {
    const { config, tmpDir } = makeTempConfig();
    const ctx = await createApp(config, { logger: false, startScheduler: false });
    cleanups.push(async () => {
      await ctx.app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { accountId } = seedPairedAccount(ctx);
    const pcCmds: PcQuickCommand[] = [];
    ctx.hub.executePcCommandForAccount = async (_acc, cmd) => {
      pcCmds.push(cmd);
      return { ok: true, desktopName: 'EYAD-PC', data: { visible: true } };
    };

    // RFC2047 UTF-8 Base64 Arabic subject decoding
    const encodedAr = `=?UTF-8?B?${Buffer.from('اجتماع مهم غدًا', 'utf8').toString('base64')}?=`;
    expect(decodeMimeWord(encodedAr)).toBe('اجتماع مهم غدًا');

    const toolCtx = { hub: ctx.hub, db: ctx.db, accountId, config };
    const draftRes = await executePcTool(toolCtx, 'draft_email_reply', {
      to: 'ali@example.com',
      subject: 'رد: موعد الاجتماع',
      body: 'أهلاً علي، سأكون متاحًا الساعة 4 مساءً بإذن الله.',
    });
    expect(draftRes.ok).toBe(true);
    expect((draftRes.result as { draft: { status: string } }).draft.status).toBe('pending');

    const slotsRes = await executePcTool(toolCtx, 'find_free_slots', { date: '2026-12-03', durationMin: 60 });
    expect(slotsRes.ok).toBe(true);
    expect((slotsRes.result as { freeSlots: unknown[] }).freeSlots.length).toBeGreaterThan(0);

    const hudRes = await executePcTool(toolCtx, 'toggle_jarvis_hud', { visible: true });
    expect(hudRes.ok).toBe(true);
    expect(pcCmds[0]).toMatchObject({ kind: 'toggle_jarvis_hud', visible: true });

    // Full self-control over voice_pill, jarvis_hud, and reset_layout
    const movePill = await executePcTool(toolCtx, 'control_jisr_app', {
      target: 'voice_pill',
      action: 'move',
      position: 'bottom-left',
      monitor: 2,
    });
    expect(movePill.ok).toBe(true);
    expect(pcCmds[1]).toMatchObject({
      kind: 'control_jisr_app',
      target: 'voice_pill',
      action: 'move',
      position: 'bottom-left',
      monitor: 2,
    });

    const hudOp = await executePcTool(toolCtx, 'control_jisr_app', {
      target: 'jarvis_hud',
      action: 'set_opacity',
      opacity: 0.65,
    });
    expect(hudOp.ok).toBe(true);
    expect(pcCmds[2]).toMatchObject({
      kind: 'control_jisr_app',
      target: 'jarvis_hud',
      action: 'set_opacity',
      opacity: 0.65,
    });

    const renameHud = await executePcTool(toolCtx, 'control_jisr_app', {
      target: 'jarvis_hud',
      action: 'set_hud_title',
      title: 'لوحة جسر',
    });
    expect(renameHud.ok).toBe(true);
    expect(pcCmds[3]).toMatchObject({
      kind: 'control_jisr_app',
      target: 'jarvis_hud',
      action: 'set_hud_title',
      title: 'لوحة جسر',
    });

    const reorderBtns = await executePcTool(toolCtx, 'control_jisr_app', {
      target: 'jarvis_hud',
      action: 'set_hud_buttons',
      buttons: ['gaming', 'work', 'sleep', 'away'],
    });
    expect(reorderBtns.ok).toBe(true);
    expect(pcCmds[4]).toMatchObject({
      kind: 'control_jisr_app',
      target: 'jarvis_hud',
      action: 'set_hud_buttons',
      buttons: ['gaming', 'work', 'sleep', 'away'],
    });
  });
});
