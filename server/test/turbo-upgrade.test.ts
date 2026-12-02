import { describe, it, expect, vi } from 'vitest';
import type { PcQuickCommand } from '@jisr/shared';
import { classifyPromptComplexity, resolveTextModelsForIntent } from '../src/assistant/aiConfig.js';
import { matchInstantFastPath, tryInstantFastPath } from '../src/assistant/fastPath.js';
import { PC_TOOL_DECLARATIONS, executePcTool, type PcToolContext } from '../src/assistant/pcTools.js';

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
});
