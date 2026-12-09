import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DateTime } from 'luxon';
import type { PcQuickCommand } from '@jisr/shared';
import { REPO_ROOT } from '../src/config.js';
import { openDatabase, runMigrations } from '../src/db.js';
import { CallScheduler } from '../src/calls/scheduler.js';
import { PushService } from '../src/push.js';
import { buildSmartPcContextBlock, needsSmartPcContext } from '../src/assistant/smartContext.js';
import { saveClipboardEntry } from '../src/routes/clipboard.js';
import { listAccountMissions } from '../src/assistant/missionRunner.js';
import {
  evaluateSmartTriggersForAlert,
  formatPersonaDirective,
} from '../src/routes/triggers.js';
import { classifyPromptComplexity, resolveTextModelsForIntent } from '../src/assistant/aiConfig.js';
import { matchInstantFastPath, tryInstantFastPath } from '../src/assistant/fastPath.js';
import {
  extractDeterministicMemories,
  formatLearningContextForPrompt,
  listLearnedKnowledge,
  recordToolExecutionOutcome,
  saveExplicitLearnedSkill,
} from '../src/assistant/learning.js';
import { PC_TOOL_DECLARATIONS, executePcTool, type PcToolContext } from '../src/assistant/pcTools.js';
import { analyzeWakeTranscript } from '../src/live/wakeRoute.js';
import {
  buildInteractiveCallUrl,
  cancelPendingRingPulses,
  dispatchFreeInteractiveCall,
  normalizeBarkEndpoint,
  normalizeTelegramUsername,
} from '../src/calls/freeCallProvider.js';

function makeMockCtx(onPcCmd: (cmd: PcQuickCommand) => void): PcToolContext {
  return {
    accountId: 'acc-turbo',
    config: {} as PcToolContext['config'],
    db: {} as PcToolContext['db'],
    directDesktopId: 'desk-turbo',
    hub: {
      executePcCommandOnDesktop: vi.fn(async (_deskId: string, _phoneId: string, cmd: PcQuickCommand) => {
        onPcCmd(cmd);
        if (cmd.kind === 'sys_info') {
          return { ok: true, data: { cpuPct: 18, ramPct: 42 } };
        }
        return { ok: true, data: { mocked: true, kind: cmd.kind } };
      }),
    } as unknown as PcToolContext['hub'],
  };
}

describe('Jisr Turbo Upgrade (100x Smarter, Faster, More Powerful)', () => {
  it('routes complex/coding/analysis prompts to deep Pro tier and simple ones to fast/smart Flash tier', async () => {
    expect(classifyPromptComplexity('اكتب لي كود TypeScript وحلل المعمارية بالتفصيل')).toBe('deep');
    expect(classifyPromptComplexity('قارن بين React و Vue من ناحية الأداء والمعمارية')).toBe('deep');
    expect(classifyPromptComplexity('كم الساعة')).toBe('fast');
    expect(classifyPromptComplexity('افتح مجلد التنزيلات وشوف آخر ملف')).toBe('smart');

    const emptyCfg = { geminiApiKey: '' } as PcToolContext['config'];
    const deepOrder = await resolveTextModelsForIntent(emptyCfg, 'deep');
    const smartOrder = await resolveTextModelsForIntent(emptyCfg, 'smart');

    // Pro model MUST lead in 'deep' tier, and full non-lite Flash MUST lead in 'smart' tier!
    expect(deepOrder[0]).toContain('pro');
    expect(smartOrder[0]).toContain('flash');
    expect(smartOrder[0]).not.toContain('lite');
  });

  it('executes unambiguous instant commands via Zero-LLM Fast-Path in milliseconds while leaving compound commands to AI', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    // Compound command MUST NOT be hijacked by fast-path
    expect(matchInstantFastPath('افتح كروم وابحث عن أخبار الذكاء الاصطناعي', 'Asia/Riyadh')).toBeNull();
    expect(matchInstantFastPath('افتح يوتيوب ثم ارفع الصوت', 'Asia/Riyadh')).toBeNull();

    // Instant time query (0 PC calls, 0 LLM calls)
    const timeRes = await tryInstantFastPath({ ctx, userText: 'يا جسر كم الساعة؟', tz: 'Asia/Riyadh' });
    expect(timeRes).not.toBeNull();
    expect(timeRes!.model).toBe('jisr-instant-fastpath');
    expect(timeRes!.text).toContain('الساعة الآن');
    expect(pcCommands).toHaveLength(0);

    // Instant volume set (Arabic digits supported!)
    const volRes = await tryInstantFastPath({ ctx, userText: 'خل الصوت ٦٥', tz: 'Asia/Riyadh' });
    expect(volRes?.text).toContain('65%');
    expect(pcCommands[0]).toMatchObject({ kind: 'volume', action: 'set', level: 65 });

    // Instant brightness & dark theme toggles
    const brRes = await tryInstantFastPath({ ctx, userText: 'خل السطوع 80%', tz: 'Asia/Riyadh' });
    expect(brRes?.text).toContain('80%');
    expect(pcCommands[1]).toMatchObject({ kind: 'system_quick_toggle', action: 'set_brightness', value: 80 });

    const darkRes = await tryInstantFastPath({ ctx, userText: 'فعل الوضع الداكن', tz: 'Asia/Riyadh' });
    expect(darkRes?.text).toContain('الوضع الداكن');
    expect(pcCommands[2]).toMatchObject({ kind: 'system_quick_toggle', action: 'set_theme_dark' });

    // Respects viewOnly for control actions while still allowing read-only sys_info
    const blocked = await tryInstantFastPath({ ctx, userText: 'افتح كروم', tz: 'Asia/Riyadh', viewOnly: true });
    expect(blocked?.text).toContain('مشاهدة فقط');
    expect(pcCommands).toHaveLength(3);

    const sysOk = await tryInstantFastPath({ ctx, userText: 'حالة الكمبيوتر', tz: 'Asia/Riyadh', viewOnly: true });
    expect(sysOk?.text).toContain('18%');
    expect(pcCommands).toHaveLength(4);
  });

  it('declares and executes all new super-power tools (get_pc_context, system_quick_toggle, grep_files, run_batch_actions, schedule_pc_timer)', async () => {
    const names = new Set(PC_TOOL_DECLARATIONS.map((t) => t.name));
    expect(names.has('get_pc_context')).toBe(true);
    expect(names.has('system_quick_toggle')).toBe(true);
    expect(names.has('grep_files')).toBe(true);
    expect(names.has('run_batch_actions')).toBe(true);
    expect(names.has('schedule_pc_timer')).toBe(true);

    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    await executePcTool(ctx, 'get_pc_context', { includeClipboard: true });
    await executePcTool(ctx, 'system_quick_toggle', { action: 'open_settings', value: 'bluetooth' });
    await executePcTool(ctx, 'grep_files', { query: 'warmPsWorker', dirPath: 'C:\\Users\\4msq\\Desktop\\Project', extensions: ['.ts'] });
    await executePcTool(ctx, 'run_batch_actions', {
      steps: [
        { kind: 'launch_app', app: 'notepad' },
        { kind: 'wait', ms: 300 },
        { kind: 'type_text', text: 'مرحبًا من جسر تيربو', pressEnter: true, targetWindow: 'notepad' },
      ],
    });

    expect(pcCommands[0]).toMatchObject({ kind: 'get_pc_context', includeClipboard: true });
    expect(pcCommands[1]).toMatchObject({ kind: 'system_quick_toggle', action: 'open_settings', value: 'bluetooth' });
    expect(pcCommands[2]).toMatchObject({ kind: 'grep_files', query: 'warmPsWorker', extensions: ['.ts'] });
    expect(pcCommands[3]).toMatchObject({
      kind: 'run_batch_actions',
      steps: [
        { kind: 'cmd', cmd: { kind: 'launch_app', app: 'notepad' } },
        { kind: 'wait', ms: 300 },
        { kind: 'cmd', cmd: { kind: 'type_text', text: 'مرحبًا من جسر تيربو', pressEnter: true, targetWindow: 'notepad' } },
      ],
    });

    // schedule_pc_timer -> list -> cancel lifecycle
    const sched = await executePcTool(ctx, 'schedule_pc_timer', { action: 'lock', delayMinutes: 30 });
    expect(sched.ok).toBe(true);
    const timerId = (sched.result as { timerId: string }).timerId;
    expect(timerId).toBeTruthy();

    const listed = await executePcTool(ctx, 'schedule_pc_timer', { action: 'list' });
    expect((listed.result as { count: number }).count).toBeGreaterThanOrEqual(1);

    const cancelled = await executePcTool(ctx, 'schedule_pc_timer', { action: 'cancel', target: timerId });
    expect(cancelled.ok).toBe(true);
    expect((cancelled.result as { cancelled: number }).cancelled).toBe(1);
  });

  it('Continuous Self-Learning Engine learns memories, winning PC procedures, recovery lessons, and custom skills', async () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    const accId = 'acc-learn-1';
    const nowIso = new Date().toISOString();
    db.prepare('INSERT INTO accounts (id, timezone, created_at) VALUES (?, ?, ?)').run(accId, 'Asia/Riyadh', nowIso);

    // 1. Instant deterministic self-fact extraction (0ms, 0 API calls)
    const facts = extractDeterministicMemories('اسمي إياد وأفضل الرد المختصر السريع ولما أقول جهز البث افتح OBS');
    expect(facts.some((f) => f.keySlug === 'user_name' && f.content.includes('إياد'))).toBe(true);
    expect(facts.some((f) => f.category === 'preference')).toBe(true);
    expect(facts.some((f) => f.category === 'routine')).toBe(true);

    // 2. Automatic procedure & failure->recovery lesson learning from PC tool execution
    recordToolExecutionOutcome(
      db,
      accId,
      'افتح مشروع جسر في VS Code',
      [
        { tool: 'launch_app', args: { app: 'code-bad' }, ok: false, error: 'التطبيق غير موجود' },
        { tool: 'launch_app', args: { app: 'vscode' }, ok: true },
      ],
      420
    );
    // Running again reinforces success_count
    recordToolExecutionOutcome(
      db,
      accId,
      'افتح مشروع جسر في VS Code',
      [{ tool: 'launch_app', args: { app: 'vscode' }, ok: true }],
      280
    );

    // 3. Explicit user-taught skill via saveExplicitLearnedSkill
    const skill = saveExplicitLearnedSkill(db, accId, {
      triggerPhrase: 'جهز البث',
      summaryAr: 'فتح OBS ويوتيوب وضبط الصوت على 60%',
      steps: [
        { tool: 'launch_app', args: { app: 'obs' } },
        { tool: 'volume_control', args: { action: 'set', level: 60 } },
      ],
    });
    expect(skill?.slug).toBeTruthy();

    const knowledge = listLearnedKnowledge(db, accId);
    expect(knowledge.procedures.length).toBeGreaterThanOrEqual(2);
    expect(knowledge.procedures.find((p) => p.triggerPhrase.includes('VS Code'))?.successCount).toBe(2);
    expect(knowledge.lessons.length).toBe(1);
    expect(knowledge.lessons[0].lessonAr).toContain('launch_app');

    // 4. Prompt injection includes learned procedures & execution lessons
    const promptBlock = formatLearningContextForPrompt(db, accId);
    expect(promptBlock).toContain('جهز البث');
    expect(promptBlock).toContain('دروس تنفيذية سابقة');

    // 5. New wake-word variants match accurately while rejecting non-wake speech
    expect(analyzeWakeTranscript('جسر').matched).toBe(true);
    expect(analyzeWakeTranscript('ي جسر افتح كروم').matched).toBe(true);
    expect(analyzeWakeTranscript('jesr').matched).toBe(true);
    expect(analyzeWakeTranscript('جسر الملك فهد').matched).toBe(false);
    expect(analyzeWakeTranscript('السلام عليكم').matched).toBe(false);

    db.close();
  });

  it('Free Interactive Call builds ?autocall=1 live AI link, normalizes Telegram usernames, and dispatches incoming.call', async () => {
    expect(normalizeTelegramUsername('https://t.me/eyad_test')).toBe('@eyad_test');
    expect(normalizeTelegramUsername('eyad_test')).toBe('@eyad_test');
    expect(normalizeTelegramUsername('@eyad_test')).toBe('@eyad_test');

    const url = buildInteractiveCallUrl('https://100.75.105.37:3457/', 'اجتماع الفريق بعد 15 دقيقة', 'alert');
    expect(url).toContain('https://100.75.105.37:3457/?autocall=1');
    expect(url).toContain('reason=alert');

    const sentWs: unknown[] = [];
    const mockHub = {
      sendToAccountPhones: vi.fn((_acc: string, msg: unknown) => sentWs.push(msg)),
    } as unknown as PcToolContext['hub'];

    const res = await dispatchFreeInteractiveCall({
      accountId: 'acc-1',
      topic: 'موعد الطبيب الساعة 5',
      reason: 'reminder',
      config: { tailscaleUrl: 'https://100.75.105.37:3457', publicUrl: 'https://example.com' } as PcToolContext['config'],
      hub: mockHub,
      settingsOverride: {
        telegramUsername: '',
        barkKey: '',
        enableForReminders: true,
        enableForAlerts: true,
        preferredAppUrl: 'https://100.75.105.37:3457',
        nativeRingPulses: 3,
      },
    });
    expect(res.ok).toBe(true);
    expect(res.channels.inAppWs).toBe(true);
    expect(sentWs).toHaveLength(1);
    expect(sentWs[0]).toMatchObject({ type: 'incoming.call', topic: 'موعد الطبيب الساعة 5', reason: 'reminder' });
    expect(PC_TOOL_DECLARATIONS.some((t) => t.name === 'call_me_now')).toBe(true);

    // Smart Bark endpoint parser: accepts key, URL, and full curl snippet; rejects YOUR_KEY placeholder
    expect(normalizeBarkEndpoint('MPk6ykTaQJ8enHDqr').endpoint).toBe('https://api.day.app/MPk6ykTaQJ8enHDqr');
    expect(
      normalizeBarkEndpoint("curl -X GET 'https://api.day.app/MPk6ykTaQJ8enHDqr/title/body?group=test'").endpoint
    ).toBe('https://api.day.app/MPk6ykTaQJ8enHDqr');
    expect(normalizeBarkEndpoint("curl -X GET 'https://api.day.app/YOUR_KEY/title/body'").endpoint).toBeNull();
    expect(cancelPendingRingPulses('nonexistent')).toBe(0);

    // 24/7 Cloud Deployment kit files exist & wire DATA_DIR=/data + /api/health
    for (const rel of ['Dockerfile', '.dockerignore', 'render.yaml', 'fly.toml']) {
      const full = path.join(REPO_ROOT, rel);
      expect(fs.existsSync(full)).toBe(true);
    }
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('ENV DATA_DIR=/data');
    expect(dockerfile).toContain('/api/health');
  });

  it('create_task clamps short-horizon reminderOffsetMin, triggers CallScheduler, and fires call via free interactive channel', async () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    const accId = 'acc-call-rem';
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO accounts (id, timezone, created_at) VALUES (?, 'Asia/Riyadh', ?)`).run(accId, nowIso);
    db.prepare(`INSERT INTO call_settings (account_id, calls_enabled, allow_anytime) VALUES (?, 1, 1)`).run(accId);
    db.prepare(
      `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, created_at) VALUES ('phone-1', ?, 'phone', 'iPhone', 'pk-test', 'hash', ?)`
    ).run(accId, nowIso);

    const sentWs: unknown[] = [];
    const mockHub = {
      sendToAccountAllDevices: vi.fn(),
      sendToAccountPhones: vi.fn((_acc: string, msg: unknown) => sentWs.push(msg)),
      isDeviceOnline: vi.fn((id: string) => id === 'phone-1'),
    } as unknown as PcToolContext['hub'];

    const cfg = {
      defaultTimezone: 'Asia/Riyadh',
      publicUrl: 'https://example.com',
      tailscaleUrl: 'https://100.75.105.37:3457',
      dataDir: path.join(REPO_ROOT, 'data-test-nonexistent'),
    } as unknown as PcToolContext['config'];

    let currentNow = new Date();
    const provider = {
      name: 'mock' as const,
      startOtp: vi.fn(async () => ({ ok: true, devOtp: '000000' })),
      verifyOtp: vi.fn(async () => ({ ok: true })),
      placeCall: vi.fn(async () => ({ providerCallId: 'mock-1' })),
    };
    const push = new PushService(db, cfg);
    const scheduler = new CallScheduler(db, cfg, provider, push, () => currentNow, mockHub);

    // Create a reminder 2 minutes in the future with reminderOffsetMin=15 (which would be 13 min in the past!)
    const targetDt = DateTime.fromJSDate(currentNow).setZone('Asia/Riyadh').plus({ minutes: 2 });
    const createRes = await executePcTool(
      {
        accountId: accId,
        db,
        hub: mockHub,
        config: cfg,
        onTasksChanged: (aid, ids) => scheduler.reconcileAccountTasks(aid, ids),
      },
      'create_task',
      {
        title: 'تذكير بالاتصال لاجتماع سريع',
        date: targetDt.toISODate(),
        startTime: targetDt.toFormat('HH:mm'),
        reminderOffsetMin: 15,
        tz: 'Asia/Riyadh',
      }
    );

    expect(createRes.ok).toBe(true);
    expect((createRes.result as Record<string, unknown>).reminderType).toBe('call');
    expect((createRes.result as Record<string, unknown>).reminderOffsetMin).toBe(0);
    expect((createRes.result as Record<string, unknown>).callScheduled).toBe(true);

    // Verify a call_job was immediately scheduled in SQLite
    const jobs = db.prepare('SELECT * FROM call_jobs WHERE account_id = ?').all(accId) as Array<{
      id: string;
      status: string;
      scheduled_at: string;
    }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('scheduled');

    // Advance clock to scheduled time and tick scheduler -> fires free interactive call!
    currentNow = new Date(Date.parse(jobs[0].scheduled_at) + 5_000);
    await scheduler.tick();

    const updated = db.prepare('SELECT status, provider FROM call_jobs WHERE id = ?').get(jobs[0].id) as {
      status: string;
      provider: string;
    };
    expect(updated.status).toBe('completed');
    expect(updated.provider).toBe('free_interactive');
    expect(sentWs.some((m) => (m as Record<string, unknown>).type === 'incoming.call')).toBe(true);

    db.close();
  });

  it('Smart Context Awareness detects deictic prompts and builds live PC + files + clipboard context block', async () => {
    expect(needsSmartPcContext('أرسل هذا الملف لجوالي')).toBe(true);
    expect(needsSmartPcContext('لخّص هذا')).toBe(true);
    expect(needsSmartPcContext('وش فاتح على الشاشة الحين؟')).toBe(true);
    expect(needsSmartPcContext('كم الساعة الآن؟')).toBe(false);

    const db = openDatabase(':memory:');
    runMigrations(db);
    const accId = 'acc-smart-ctx';
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO accounts (id, timezone, created_at) VALUES (?, 'Asia/Riyadh', ?)`).run(accId, nowIso);
    db.prepare(
      `INSERT INTO devices (id, account_id, kind, name, public_key, token_hash, created_at) VALUES ('desk-1', ?, 'desktop', 'PC', 'pk', 'th', ?)`
    ).run(accId, nowIso);
    db.prepare(
      `INSERT INTO downloads_catalog (id, account_id, device_id, device_name, device_kind, name, mime, size, sha256, source, local_ref, completed_at, updated_at)
       VALUES ('dl-1', ?, 'desk-1', 'PC', 'desktop', 'تقرير_المشروع.pdf', 'application/pdf', 12000, 'abc', 'win_downloads', 'C:\\Docs\\تقرير_المشروع.pdf', ?, ?)`
    ).run(accId, nowIso, nowIso);

    const mockHub = {
      executePcCommandForAccount: vi.fn(async () => ({
        ok: true,
        data: {
          activeWindow: { title: 'تقرير_المشروع.pdf - Edge', process: 'msedge' },
          openWindows: [{ title: 'تقرير_المشروع.pdf - Edge', process: 'msedge' }],
          clipboard: 'ملخص الميزانية للربع الرابع',
        },
      })),
    } as unknown as PcToolContext['hub'];

    const block = await buildSmartPcContextBlock(
      { accountId: accId, db, hub: mockHub, config: {} as PcToolContext['config'] },
      { userText: 'لخّص هذا الملف' }
    );
    expect(block).toContain('تقرير_المشروع.pdf');
    expect(block).toContain('ملخص الميزانية للربع الرابع');
    db.close();
  });

  it('Jarvis 2.0: highlight_on_screen overlay tool, Autonomous Background Missions DB/tool, and Clipboard Time-Machine pinning & classification', async () => {
    expect(PC_TOOL_DECLARATIONS.some((t) => t.name === 'highlight_on_screen')).toBe(true);
    expect(PC_TOOL_DECLARATIONS.some((t) => t.name === 'start_background_mission')).toBe(true);

    const cmds: PcQuickCommand[] = [];
    const db = openDatabase(':memory:');
    runMigrations(db);
    const accId = 'acc-jarvis-2';
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO accounts (id, timezone, created_at) VALUES (?, 'Asia/Riyadh', ?)`).run(accId, nowIso);

    const mockHub = {
      executePcCommandOnDesktop: vi.fn(async (_d: string, _p: string, cmd: PcQuickCommand) => {
        cmds.push(cmd);
        return { ok: true, data: { mocked: true } };
      }),
      executePcCommandForAccount: vi.fn(async (_a: string, cmd: PcQuickCommand) => {
        cmds.push(cmd);
        return { ok: true, data: { mocked: true } };
      }),
      sendToAccountAllDevices: vi.fn(),
      sendToAccountPhones: vi.fn(),
    } as unknown as PcToolContext['hub'];

    // 1. Transparent click-through overlay highlight command
    const hlRes = await executePcTool(
      { accountId: accId, db, hub: mockHub, config: {} as PcToolContext['config'], directDesktopId: 'desk-1' },
      'highlight_on_screen',
      { action: 'highlight', x: 920, y: 140, width: 120, height: 48, label: 'زر التصدير هنا' }
    );
    expect(hlRes.ok).toBe(true);
    expect(cmds.some((c) => c.kind === 'screen_overlay' && c.action === 'highlight' && c.label === 'زر التصدير هنا')).toBe(true);

    // 2. Background mission creation & SQLite persistence
    const mRes = await executePcTool(
      { accountId: accId, db, hub: mockHub, config: {} as PcToolContext['config'] },
      'start_background_mission',
      { goal: 'رتّب مجلد التنزيلات ولخّص ملفات اليوم', notifyByCall: true }
    );
    expect(mRes.ok).toBe(true);
    const missions = listAccountMissions(db, accId);
    expect(missions).toHaveLength(1);
    expect(missions[0].goal).toContain('التنزيلات');
    expect(missions[0].notifyByCall).toBe(true);

    // 3. Clipboard Time-Machine classification & pinning
    const c1 = saveClipboardEntry(db, {
      accountId: accId,
      sourceDeviceId: 'phone-1',
      sourceDeviceName: 'iPhone',
      sourceKind: 'phone',
      text: 'https://jisr.app/docs',
    });
    expect(c1.entry.kind).toBe('url');
    const c2 = saveClipboardEntry(db, {
      accountId: accId,
      sourceDeviceId: 'desk-1',
      sourceDeviceName: 'PC',
      sourceKind: 'desktop',
      text: 'const x = 1;\nfunction run() { return x; }',
    });
    expect(c2.entry.kind).toBe('code');
    db.prepare('UPDATE clipboard_entries SET pinned = 1 WHERE id = ?').run(c1.entry.id);
    const pinnedRow = db.prepare('SELECT pinned FROM clipboard_entries WHERE id = ?').get(c1.entry.id) as { pinned: number };
    expect(pinnedRow.pinned).toBe(1);

    // 4. Persona Modes & Smart Triggers ("إذا صار كذا <- سو كذا")
    expect(PC_TOOL_DECLARATIONS.some((t) => t.name === 'set_persona_mode')).toBe(true);
    expect(formatPersonaDirective('pilot')).toContain('الطيار السريع');
    expect(formatPersonaDirective('engineer')).toContain('المهندس');

    const cfg = {
      publicUrl: 'https://example.com',
      tailscaleUrl: 'https://100.75.105.37:3457',
      dataDir: path.join(REPO_ROOT, 'data-test-nonexistent'),
    } as unknown as PcToolContext['config'];

    const batRes = await evaluateSmartTriggersForAlert({
      db,
      hub: mockHub,
      config: cfg,
      accountId: accId,
      alert: { kind: 'battery_low', title: 'البطارية 15%', body: 'شحن اللابتوب 15%' },
    });
    expect(batRes.matchedIds).toContain('trg_battery_15');
    expect(cmds.some((c) => c.kind === 'run_shell' && c.command.includes('powercfg'))).toBe(true);

    const pdfRes = await evaluateSmartTriggersForAlert({
      db,
      hub: mockHub,
      config: cfg,
      accountId: accId,
      alert: { kind: 'download_done', title: 'تم تنزيل invoice.pdf', body: 'invoice.pdf جاهز' },
    });
    expect(pdfRes.matchedIds).toContain('trg_pdf_download');

    const buildRes = await evaluateSmartTriggersForAlert({
      db,
      hub: mockHub,
      config: cfg,
      accountId: accId,
      alert: { kind: 'build_done', title: 'اكتمل البناء', body: 'Build succeeded' },
    });
    expect(buildRes.matchedIds).toContain('trg_build_or_dl_call');

    db.close();
  });
});
