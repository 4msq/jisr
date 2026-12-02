import { describe, it, expect, vi } from 'vitest';
import { getCurrentTimeInfo } from '../src/assistant/webTools.js';
import { PC_TOOL_DECLARATIONS, executePcTool, type PcToolContext } from '../src/assistant/pcTools.js';
import { analyzeWakeTranscript, evaluateWakeDecision } from '../src/live/wakeRoute.js';
import type { PcQuickCommand } from '@jisr/shared';

function makeMockCtx(onPcCmd: (cmd: PcQuickCommand) => void): PcToolContext {
  return {
    accountId: 'acc-test',
    config: {} as PcToolContext['config'],
    db: {} as PcToolContext['db'],
    directDesktopId: 'desk-1',
    hub: {
      executePcCommandOnDesktop: vi.fn(async (_deskId: string, _phoneId: string, cmd: PcQuickCommand) => {
        onPcCmd(cmd);
        return { ok: true, data: { mocked: true, kind: cmd.kind } };
      }),
    } as unknown as PcToolContext['hub'],
  };
}

describe('Voice & Assistant Precision + No-Auto-Browser Tools', () => {
  it('get_current_time returns exact Riyadh Arabic time & Hijri/Gregorian date without touching PC browser', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    const res = await executePcTool(ctx, 'get_current_time', { timezone: 'Asia/Riyadh' });
    expect(res.ok).toBe(true);
    const data = res.result as ReturnType<typeof getCurrentTimeInfo>;
    expect(data.timezone).toBe('Asia/Riyadh');
    expect(data.time24).toMatch(/^\d{2}:\d{2}$/);
    expect(data.time12Ar).toMatch(/(صباحًا|مساءً)/);
    expect(data.spokenSummaryAr).toContain('الساعة الآن');
    expect(pcCommands).toHaveLength(0);
  });

  it('web_search searches server-side and NEVER sends open_url to the PC browser', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    const res = await executePcTool(ctx, 'web_search', { query: 'الرياض' });
    expect(res.ok).toBe(true);
    const data = res.result as { query: string; spokenHint: string; results: unknown[] };
    expect(data.query).toBe('الرياض');
    expect(data.spokenHint).toContain('لا تفتح المتصفح');
    // Crucial assertion: web_search must NOT open any browser on the PC!
    expect(pcCommands).toHaveLength(0);
  });

  it('open_url opens the PC browser ONLY when explicitly invoked', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    const res = await executePcTool(ctx, 'open_url', { url: 'youtube.com' });
    expect(res.ok).toBe(true);
    expect(pcCommands).toHaveLength(1);
    expect(pcCommands[0]).toMatchObject({ kind: 'open_url', url: 'https://youtube.com' });
  });

  it('forwards precision PC control parameters (targetWindow, pressEnter, coordSpace, ui_inspect, ui_click)', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));

    await executePcTool(ctx, 'type_text', { text: 'مرحبا جسر', targetWindow: 'notepad', pressEnter: true });
    await executePcTool(ctx, 'key_combo', { keys: ['ctrl', 's'], targetWindow: 'notepad' });
    await executePcTool(ctx, 'mouse_action', { action: 'click', x: 640, y: 360, monitor: 1 });
    await executePcTool(ctx, 'ui_inspect', { windowTitle: 'Chrome', maxElements: 20 });
    await executePcTool(ctx, 'ui_click', { elementName: 'Search', windowTitle: 'Chrome', action: 'click' });

    expect(pcCommands[0]).toMatchObject({
      kind: 'type_text',
      text: 'مرحبا جسر',
      targetWindow: 'notepad',
      pressEnter: true,
    });
    expect(pcCommands[1]).toMatchObject({
      kind: 'key_combo',
      keys: ['ctrl', 's'],
      targetWindow: 'notepad',
    });
    expect(pcCommands[2]).toMatchObject({
      kind: 'mouse_action',
      action: 'click',
      x: 640,
      y: 360,
      coordSpace: 'screenshot',
    });
    expect(pcCommands[3]).toMatchObject({
      kind: 'ui_inspect',
      windowTitle: 'Chrome',
      maxElements: 20,
    });
    expect(pcCommands[4]).toMatchObject({
      kind: 'ui_click',
      elementName: 'Search',
      windowTitle: 'Chrome',
      action: 'click',
    });
  });

  it('declares all required precision & direct-answer tools cleanly for Gemini', () => {
    const names = new Set(PC_TOOL_DECLARATIONS.map((t) => t.name));
    expect(names.has('get_current_time')).toBe(true);
    expect(names.has('get_weather')).toBe(true);
    expect(names.has('web_search')).toBe(true);
    expect(names.has('ui_inspect')).toBe(true);
    expect(names.has('ui_click')).toBe(true);
    expect(names.has('open_url')).toBe(true);
    expect(names.has('end_voice_call')).toBe(true);
    const openUrlDecl = PC_TOOL_DECLARATIONS.find((t) => t.name === 'open_url');
    expect(openUrlDecl?.description).toContain('NEVER call open_url');
  });

  it('end_voice_call returns graceful hangup payload without sending any PC browser command', async () => {
    const pcCommands: PcQuickCommand[] = [];
    const ctx = makeMockCtx((c) => pcCommands.push(c));
    const res = await executePcTool(ctx, 'end_voice_call', { reason: 'طلب المستخدم إغلاق المكالمة' });
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      action: 'end_voice_call',
      reason: 'طلب المستخدم إغلاق المكالمة',
    });
    expect(pcCommands).toHaveLength(0);
  });

  it('wake-word double-lock rejects normal speech & hallucinations and ONLY triggers when "جسر" is genuinely called', () => {
    // 1. Model hallucinates calledJisr=true on ordinary Arabic speech without "جسر" -> MUST BE REJECTED
    expect(
      evaluateWakeDecision({
        transcript: 'السلام عليكم كيف حالك اليوم',
        calledJisr: true,
        confidence: 0.99,
      }).triggered
    ).toBe(false);

    // 2. Similar sounding words (جرس، قسر، كسر، جالس) -> MUST BE REJECTED
    expect(
      evaluateWakeDecision({
        transcript: 'رن الجرس وانا جالس عند القصر',
        calledJisr: true,
        confidence: 0.95,
      }).triggered
    ).toBe(false);

    // 3. Low confidence even with word -> MUST BE REJECTED
    expect(
      evaluateWakeDecision({
        transcript: 'جسر',
        calledJisr: true,
        confidence: 0.55,
      }).triggered
    ).toBe(false);

    // 4. Casual mention of a bridge late in a long sentence (>3 words before) -> MUST BE REJECTED
    expect(
      evaluateWakeDecision({
        transcript: 'رحنا اليوم بالسيارة ومرينا من عند جسر الملك فهد',
        calledJisr: true,
        confidence: 0.92,
      }).triggered
    ).toBe(false);

    // 5. Explicit genuine call "يا جسر" -> TRIGGERS!
    expect(
      evaluateWakeDecision({
        transcript: 'يا جسر',
        calledJisr: true,
        confidence: 0.96,
      })
    ).toMatchObject({ triggered: true, command: '' });

    // 6. Explicit genuine call with immediate command "يا جسر كم الساعة الحين" -> TRIGGERS with command!
    expect(
      evaluateWakeDecision({
        transcript: 'يا جسر كم الساعة الحين',
        calledJisr: true,
        confidence: 0.94,
      })
    ).toMatchObject({ triggered: true, command: 'كم الساعة الحين', hasVocative: true });

    // 7. Physical bridge phrases & mid-sentence bare "جسر" -> MUST BE REJECTED!
    expect(analyzeWakeTranscript('جسر الملك فهد زحمة اليوم').matched).toBe(false);
    expect(analyzeWakeTranscript('مرينا فوق جسر طويل').matched).toBe(false);
    expect(analyzeWakeTranscript('رحنا على الجسر').matched).toBe(false);
    expect(analyzeWakeTranscript('عندي جسر أسنان').matched).toBe(false);
    expect(analyzeWakeTranscript('هذا جسر جديد').matched).toBe(false);
    expect(analyzeWakeTranscript('أبغى أروح جسر البحرين').matched).toBe(false);

    // 8. Joined Arabic "ياجسر" + command -> ACCEPTED!
    expect(
      evaluateWakeDecision({
        transcript: 'ياجسر افتح يوتيوب',
        calledJisr: true,
        confidence: 0.91,
      })
    ).toMatchObject({ triggered: true, command: 'افتح يوتيوب', hasVocative: true });

    // 9. Unclear/noise audio flag -> ALWAYS REJECTED even if model returned text!
    expect(
      evaluateWakeDecision({
        transcript: 'يا جسر',
        calledJisr: true,
        confidence: 0.99,
        isClearSpeech: false,
      }).triggered
    ).toBe(false);

    // 10. Bare leading "جسر" requires higher confidence (>= 0.90) and is rejected in strictVocative mode
    expect(
      evaluateWakeDecision({
        transcript: 'جسر كم الساعة',
        calledJisr: true,
        confidence: 0.87,
      }).triggered
    ).toBe(false);
    expect(
      evaluateWakeDecision({
        transcript: 'جسر كم الساعة',
        calledJisr: true,
        confidence: 0.93,
      })
    ).toMatchObject({ triggered: true, command: 'كم الساعة', hasVocative: false });
    expect(
      evaluateWakeDecision({
        transcript: 'جسر كم الساعة',
        calledJisr: true,
        confidence: 0.98,
        strictVocative: true,
      }).triggered
    ).toBe(false);
  });
});
