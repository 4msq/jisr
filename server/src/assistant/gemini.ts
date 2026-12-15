import type { AssistantCard, AssistantToolStep } from '@jisr/shared';
import type { ServerConfig } from '../config.js';
import {
  classifyPromptComplexity,
  getGeminiApiKey,
  markModelUnavailable,
  prioritizeHealthyModels,
  resolveLocalGemmaModel,
  resolveTextModels,
  resolveTextModelsForIntent,
} from './aiConfig.js';
import { generateWithOllama, selectRelevantToolsForLocalGemma } from './ollama.js';
import {
  PC_TOOL_DECLARATIONS,
  executePcTool,
  getToolArabicLabel,
  type PcToolContext,
} from './pcTools.js';
import {
  extractAndSaveAutoMemories,
  formatLearningContextForPrompt,
  recordToolExecutionOutcome,
  type RecordedToolStep,
} from './learning.js';
import { buildSmartPcContextBlock } from './smartContext.js';
import { formatPersonaDirective, getPersonaAndTriggers } from '../routes/triggers.js';

export interface GeminiToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  inlineData?: { mimeType: string; data: string };
  inline_data?: { mime_type: string; data: string };
  [key: string]: unknown;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: GeminiContent;
    finishReason?: string;
  }>;
  error?: { code?: number; message?: string };
}

export interface GeminiAgentResult {
  text: string;
  steps: AssistantToolStep[];
  cards: AssistantCard[];
  confirmation?: { summary: string; token: string };
  model?: string;
}

const READ_ONLY_TOOLS = new Set([
  'get_current_time',
  'get_weather',
  'web_search',
  'fetch_web_page',
  'look_at_screen',
  'ui_inspect',
  'sys_info',
  'list_dir',
  'read_text_file',
  'window_list',
  'process_list',
  'clipboard_get',
  'get_agenda',
  'open_desktop_screen',
  'list_memories',
  'search_file_content',
  'get_daily_briefing',
  'list_scenes',
  'web_agent_research',
  'fetch_inbox_summary',
  'find_free_slots',
  'get_pc_context',
  'grep_files',
  'list_learned_knowledge',
]);

async function generateWithFallback(
  apiKey: string,
  models: string[],
  payload: Record<string, unknown>
): Promise<{ data: GeminiGenerateResponse; model: string }> {
  let lastError = 'تعذّر الاتصال بخدمة Gemini';
  const ordered = prioritizeHealthyModels(models);
  for (const model of ordered) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const ac = new AbortController();
      const timeoutId = setTimeout(() => ac.abort(), 22_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac.signal,
          body: JSON.stringify(payload),
        });
      } finally {
        clearTimeout(timeoutId);
      }
      if (res.ok) {
        const data = (await res.json()) as GeminiGenerateResponse;
        return { data, model };
      }
      const errText = await res.text().catch(() => '');
      lastError = `HTTP ${res.status} (${model}): ${errText.slice(0, 180)}`;
      // Retry next candidate on 404 (retired/unavailable), 429 (quota/rate limit), 5xx (transient)
      if (res.status === 404 || res.status === 429 || res.status >= 500) {
        markModelUnavailable(model, res.status);
        continue;
      }
      // For 400/401/403 stop retrying unless model-specific
      if (res.status === 401 || res.status === 403) {
        throw new Error(`مفتاح Gemini غير صالح أو غير مصرح به (${res.status})`);
      }
      continue;
    } catch (err) {
      if (err instanceof Error && err.message.includes('مفتاح Gemini')) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        markModelUnavailable(model, 504);
        lastError = `انتهت مهلة النموذج (${model})`;
        continue;
      }
      lastError = err instanceof Error ? err.message : lastError;
    }
  }
  throw new Error(lastError);
}

function buildSystemInstruction(nowIso: string, tz: string, viewOnly?: boolean, memoriesBlock = ''): string {
  const viewOnlyNote = viewOnly
    ? '\n- تنبيه مهم: جلسة بث الشاشة حاليًا في وضع «مشاهدة فقط» (View-Only). نفّذ فقط أدوات القراءة والمشاهدة (مثل look_at_screen, sys_info, list_dir, read_text_file, window_list, process_list, get_agenda)، وإذا طلب المستخدم تحكمًا فعليًا بالكمبيوتر أخبره بتفعيل وضع التحكم أولًا.'
    : '';

  return [
    'أنت «جسر»، ذكاء اصطناعي احترافي متكامل ومستشار شخصي ومهندس Windows 11 متصل مباشرة بكمبيوتر المستخدم وبجواله.',
    'لديك صلاحية كاملة لاستخدام الكمبيوتر وتنفيذ أي طلب بدقة احترافية، إضافةً إلى جميع قدرات الذكاء الاصطناعي الاحترافي.',
    '',
    'قدراتك كذكاء اصطناعي احترافي متكامل:',
    '- ساعد المستخدم في كل شيء: إبداء الرأي والمشورة الصريحة المدعومة بالأسباب، التحليل والمقارنات، البرمجة وحل المشاكل التقنية، الكتابة الإبداعية وصياغة الإيميلات والتقارير، الشرح والتبسيط، الترجمة، العصف الذهني، التخطيط، والمحادثة الذكية.',
    '- عندما يطلب رأيك أو ترشيحك: أعطه رأيًا واضحًا وعمليًا وذكيًا دون عبارات آلية مثل «بصفتي ذكاءً اصطناعيًا ليس لدي رأي».',
    '- اضبط طول وتنسيق الإجابة بحسب السؤال: مختصر ومباشر للأوامر السريعة، ومفصّل ومنظّم عند طلب الشرح أو الكتابة أو التحليل أو البرمجة.',
    '',
    'قواعد الإجابة المباشرة (ممنوع فتح المتصفح عبثًا):',
    '- أسئلة الوقت أو التاريخ -> استخدم `get_current_time` وأجب مباشرة بدون فتح المتصفح.',
    '- أسئلة الطقس أو الجو -> استخدم `get_weather` وأجب مباشرة بدون فتح المتصفح.',
    '- أسئلة البحث والمعلومات والأخبار والأسعار -> استخدم `web_search` (و`fetch_web_page` عند الحاجة) ولخّص الإجابة للمستخدم مباشرة بدون فتح المتصفح.',
    '- لا تستخدم `open_url` لفتح المتصفح إلا إذا طلب المستخدم صراحةً فتح موقع أو صفحة على الشاشة.',
    '',
    'قواعد السرعة الفائقة والذكاء التنفيذي في التحكم بالكمبيوتر:',
    '- نفّذ الطلبات مباشرة على الكمبيوتر فورًا بالأدوات الحتمية الدقيقة (`launch_app`, `window_focus`, `ui_inspect`, `ui_click`, `type_text`, `key_combo`, `search_files`, `open_file`, `run_shell`).',
    '- لمعرفة حالة الكمبيوتر بالكامل دفعة واحدة (النافذة النشطة + النوافذ المفتوحة + المعالج والرام + الشاشات + الحافظة) استدعِ `get_pc_context` في خطوة واحدة بدل استدعاء 4 أدوات منفصلة!',
    '- لتنفيذ سلسلة أوامر متتابعة بسرعة خارقة (مثل فتح برنامج + انتظار + تركيز + كتابة + اختصار) استخدم `run_batch_actions` في طلب واحد!',
    '- للبحث السريع داخل ملفات الكود أو المشاريع بأرقام الأسطر والـ regex استخدم `grep_files`، ولتبديل السطوع والوضع الداكن/الفاتح وسلة المهملات وإعدادات Windows والشبكة استخدم `system_quick_toggle`، ولجدولة إطفاء أو فتح تطبيق بعد مدة معينة استخدم `schedule_pc_timer`.',
    '- عند الحاجة لعدة معلومات مستقلة في نفس الطلب (مثل الوقت + الطقس + حالة الكمبيوتر + جدولك): استدعِ جميع أدوات القراءة معًا في نفس الجولة لتُنفَّذ بالتوازي في أجزاء من الثانية!',
    '- لإرسال ملف أو صورة من الكمبيوتر إلى الجوال استخدم `send_file_to_phone` فورًا، ولإرسال ملف أو صورة من الجوال إلى الكمبيوتر استخدم `request_file_from_phone` فورًا.',
    '- للبحث داخل محتوى الملفات (PDF وWord والنصوص) استخدم `search_file_content`، ولحفظ تفضيلات المستخدم الدائمة استخدم `remember_fact`، وللموجز اليومي الشامل استخدم `get_daily_briefing`.',
    '- للأوضاع الذكية (وضع الشغل/اللعب/الخروج/النوم) استخدم `run_scene`، وللبحث المقارن بالخلفية (أسعار/تذاكر/حالة طلب) استخدم `web_agent_research`، وللحماية والكاميرا استخدم `set_guard_mode` و`capture_guard_photo`، وللوحة جسر الشفافة استخدم `toggle_jarvis_hud`، وللبريد الإلكتروني استخدم `fetch_inbox_summary` ثم `draft_email_reply` (ولا ترسل عبر `send_email_draft` إلا بعد موافقة المستخدم).',
    '- للتحكم الكامل في برنامج «جسر» نفسه (نقل النقطة العائمة `voice_pill` أو لوحة جسر `jarvis_hud` أو نافذة جسر `main_window` لأي زاوية أو شاشة ثانية، تعديل الشفافية، تغيير اسم اللوحة `set_hud_title`، إعادة ترتيب أزرارها `set_hud_buttons`، الإظهار/الإخفاء، تغيير الثيم) استخدم `control_jisr_app`.',
    '- مرّر `targetWindow` عند استخدام `type_text` أو `key_combo` حتى لا تذهب الكتابة للنافذة الخاطئة.',
    '- للنقر داخل النوافذ، فضّل `ui_inspect` + `ui_click` بالاسم الدقيق، أو `look_at_screen` ثم `mouse_action` مع `coordSpace: "screenshot"`.',
    '- الذكاء الذاتي والتعافي من الأخطاء: تحقق دائمًا من `ok` و`exitCode` قبل إبلاغ المستخدم بالنتيجة؛ وإذا فشلت أداة (مثل اسم نافذة أو مسار ملف مختلف)، استكشف البديل تلقائيًا (`get_pc_context` / `search_files` / `grep_files` / `run_shell`) وأكمل الحل بذكاء بدل الاستسلام!',
    '- الإجراءات العادية تُنفَّذ مباشرة بلا استئذان. فقط إذا أعادت الأداة `needsConfirmation` لإجراء خطير غير قابل للتراجع، اطلب التأكيد بوضوح.',
    '- تحدّث بالعربية الواضحة والطبيعية والمختصرة بأسلوب عملي ولطيف (قريب من اللهجة السعودية البيضاء)، واذكر النتيجة الفعلية لما تم تنفيذه.',
    `- الوقت والتاريخ الحالي للمستخدم: ${nowIso} (المنطقة الزمنية: ${tz}).`,
    memoriesBlock,
    viewOnlyNote,
  ]
    .filter(Boolean)
    .join('\n');
}

function summarizeStepDetail(name: string, res: { ok: boolean; result?: unknown; error?: string }): string | undefined {
  if (!res.ok) return res.error?.slice(0, 140);
  const r = (res.result && typeof res.result === 'object' ? (res.result as Record<string, unknown>) : null) || {};
  if (name === 'run_shell') {
    const out = String(r.stdout || r.stderr || '').trim();
    if (!out) return `رمز الخروج: ${String(r.exitCode ?? 0)}`;
    return out.slice(0, 140);
  }
  if (name === 'get_current_time' && r.time12Ar) return String(r.time12Ar);
  if (name === 'get_weather' && typeof r.temperatureC === 'number') {
    return `${String(r.city || '')} ${r.temperatureC}° (${String(r.conditionAr || '')})`;
  }
  if (name === 'web_search' && Array.isArray(r.results)) {
    return `${r.results.length} نتائج بحث`;
  }
  if (name === 'ui_click' && r.clickedName) return String(r.clickedName);
  if (name === 'open_url' && r.openedUrl) return String(r.openedUrl);
  if (name === 'launch_app' && r.app) return String(r.app);
  if (name === 'open_file' && r.fileName) return String(r.fileName);
  if (name === 'send_file_to_phone' && r.name) return String(r.name);
  if (name === 'request_file_from_phone') return String(r.catalogItemName || r.query || 'اختيار ملف من الجوال');
  if (name === 'iphone_call_contact') return String(r.contactName || r.phoneNumber || '');
  if (name === 'volume_control' && typeof r.level === 'number') return `${r.level}%`;
  if (name === 'sys_info' && typeof r.cpuPct === 'number') {
    return `CPU ${r.cpuPct}% · RAM ${r.ramPct}%`;
  }
  if (name === 'create_task' && r.title) return String(r.title);
  return undefined;
}

export async function runGeminiAgentLoop(params: {
  ctx: PcToolContext;
  userText: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  nowIso: string;
  tz: string;
  viewOnly?: boolean;
  maxTurns?: number;
}): Promise<GeminiAgentResult | null> {
  const { ctx, userText, history, nowIso, tz, viewOnly, maxTurns = 12 } = params;
  const localGemma = await resolveLocalGemmaModel();
  const apiKey = getGeminiApiKey(ctx.config);
  if (!localGemma && !apiKey) return null;

  const personaProfile = ctx.accountId ? getPersonaAndTriggers(ctx.accountId, ctx.config) : null;
  const personaMode = personaProfile?.personaMode || 'balanced';
  const tier =
    personaMode === 'pilot'
      ? 'fast'
      : personaMode === 'engineer'
        ? 'deep'
        : classifyPromptComplexity(userText);
  const models = apiKey ? await resolveTextModelsForIntent(ctx.config, tier) : [];
  if (!localGemma && models.length === 0) return null;

  const contents: GeminiContent[] = [];
  for (const h of history.slice(-20)) {
    const trimmed = h.text.trim();
    if (!trimmed) continue;
    const role: 'user' | 'model' = h.role === 'user' ? 'user' : 'model';
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push({ text: trimmed });
    } else {
      contents.push({ role, parts: [{ text: trimmed }] });
    }
  }
  // Ensure history doesn't start with model if empty? Gemini allows user first; trim leading model messages
  while (contents.length > 0 && contents[0].role === 'model') {
    contents.shift();
  }
  if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
    contents[contents.length - 1].parts.push({ text: userText });
  } else {
    contents.push({ role: 'user', parts: [{ text: userText }] });
  }

  const learningBlock = ctx.accountId ? formatLearningContextForPrompt(ctx.db, ctx.accountId) : '';
  const personaBlock = formatPersonaDirective(personaMode);
  const smartCtxBlock = ctx.accountId
    ? await buildSmartPcContextBlock(ctx, { userText }).catch(() => '')
    : '';
  const combinedContext = [personaBlock, learningBlock, smartCtxBlock].filter(Boolean).join('\n\n');
  const systemInstruction = {
    parts: [{ text: buildSystemInstruction(nowIso, tz, viewOnly, combinedContext) }],
  };

  const steps: AssistantToolStep[] = [];
  const recordedSteps: RecordedToolStep[] = [];
  const cards: AssistantCard[] = [];
  let confirmation: { summary: string; token: string } | undefined;
  let usedModel: string | undefined;
  let finalText = '';
  const loopStartedAt = Date.now();

  for (let turn = 0; turn < maxTurns; turn++) {
    let data: GeminiGenerateResponse;
    let model: string;
    if (localGemma) {
      try {
        const focusedTools = selectRelevantToolsForLocalGemma(userText, PC_TOOL_DECLARATIONS, 18);
        const localRes = await generateWithOllama({
          baseUrl: localGemma.baseUrl,
          model: localGemma.model,
          systemText: systemInstruction.parts[0]?.text || '',
          contents,
          tools: focusedTools,
          temperature: 0.25,
        });
        data = localRes.data;
        model = localRes.model;
      } catch (localErr) {
        if (!apiKey || models.length === 0) {
          throw localErr;
        }
        const fb = await generateWithFallback(apiKey, models, {
          systemInstruction,
          contents,
          tools: [{ functionDeclarations: PC_TOOL_DECLARATIONS }],
          generationConfig: { temperature: 0.3 },
        });
        data = fb.data;
        model = fb.model;
      }
    } else {
      const fb = await generateWithFallback(apiKey, models, {
        systemInstruction,
        contents,
        tools: [{ functionDeclarations: PC_TOOL_DECLARATIONS }],
        generationConfig: {
          temperature: 0.3,
        },
      });
      data = fb.data;
      model = fb.model;
    }
    usedModel = model;

    const candidateContent = data.candidates?.[0]?.content;
    const parts = candidateContent?.parts || [];
    const fnCalls = parts.filter((p) => Boolean(p.functionCall));

    if (fnCalls.length === 0) {
      finalText = parts
        .filter((p) => typeof p.text === 'string' && !p.thought)
        .map((p) => p.text!.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
      break;
    }

    // Preserve exact model content parts (including thoughtSignature for Gemini 3.x)
    contents.push({
      role: 'model',
      parts,
    });

    const responseParts: GeminiPart[] = [];
    let stopAfterThisTurn = false;

    // Parallel execution for independent read-only tool calls (3x-5x faster multi-tool turns!),
    // while strictly preserving sequential order for stateful UI/control mutations.
    const allReadOnly = fnCalls.length > 1 && fnCalls.every((p) => READ_ONLY_TOOLS.has(p.functionCall!.name));
    const execResults: Array<{
      toolName: string;
      toolArgs: Record<string, unknown>;
      label: string;
      execRes: {
        ok: boolean;
        result?: unknown;
        error?: string;
        needsConfirmation?: { summary: string; token: string };
      };
    }> = allReadOnly
      ? await Promise.all(
          fnCalls.map(async (part) => {
            const fc = part.functionCall!;
            const toolName = fc.name;
            const toolArgs = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;
            const label = getToolArabicLabel(toolName, toolArgs);
            const execRes = await executePcTool(ctx, toolName, { ...toolArgs, tz });
            return { toolName, toolArgs, label, execRes };
          })
        )
      : [];

    if (!allReadOnly) {
      for (const part of fnCalls) {
        const fc = part.functionCall!;
        const toolName = fc.name;
        const toolArgs = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;
        const label = getToolArabicLabel(toolName, toolArgs);

        let execRes: {
          ok: boolean;
          result?: unknown;
          error?: string;
          needsConfirmation?: { summary: string; token: string };
        };

        if (viewOnly && !READ_ONLY_TOOLS.has(toolName)) {
          execRes = {
            ok: false,
            error: 'الجلسة الحالية في وضع «مشاهدة فقط». يجب تفعيل وضع التحكم أولًا لتنفيذ هذا الإجراء.',
          };
        } else {
          execRes = await executePcTool(ctx, toolName, { ...toolArgs, tz });
        }
        execResults.push({ toolName, toolArgs, label, execRes });
      }
    }

    for (const { toolName, toolArgs, label, execRes } of execResults) {
      recordedSteps.push({
        tool: toolName,
        args: toolArgs,
        ok: execRes.ok,
        error: execRes.error,
      });

      if (execRes.needsConfirmation) {
        confirmation = execRes.needsConfirmation;
        steps.push({
          tool: toolName,
          label,
          ok: false,
          detail: 'بانتظار تأكيد المستخدم',
        });
        cards.push({
          kind: 'confirm',
          title: 'تأكيد إجراء حساس على الكمبيوتر',
          lines: [execRes.needsConfirmation.summary],
          targetScope: 'windows',
          execStatus: 'needs_confirm',
          buttons: [
            {
              label: 'تأكيد التنفيذ',
              action: 'confirm_action',
              payload: { token: execRes.needsConfirmation.token, approve: true },
            },
            {
              label: 'إلغاء',
              action: 'confirm_action',
              payload: { token: execRes.needsConfirmation.token, approve: false },
            },
          ],
          data: {
            token: execRes.needsConfirmation.token,
            summary: execRes.needsConfirmation.summary,
          },
        });
        responseParts.push({
          functionResponse: {
            name: toolName,
            response: {
              ok: false,
              needsConfirmation: true,
              summary: execRes.needsConfirmation.summary,
            },
          },
        });
        stopAfterThisTurn = true;
        continue;
      }

      steps.push({
        tool: toolName,
        label,
        ok: execRes.ok,
        detail: summarizeStepDetail(toolName, execRes),
      });

      if (toolName === 'look_at_screen' && execRes.ok && execRes.result && typeof execRes.result === 'object') {
        const r = execRes.result as Record<string, unknown>;
        const imageUrl = String(r.imageUrl || '');
        const imageBase64 = String(r.imageBase64 || '');
        const mimeType = String(r.mimeType || 'image/jpeg');
        if (imageUrl) {
          cards.push({
            kind: 'screenshot',
            title: `لقطة شاشة الكمبيوتر (شاشة ${r.monitorIndex || 1})`,
            lines: [],
            imageUrl,
            targetScope: 'windows',
            execStatus: 'done',
          });
        }
        responseParts.push({
          functionResponse: {
            name: toolName,
            response: {
              ok: true,
              monitorIndex: r.monitorIndex ?? 1,
              monitorCount: r.monitorCount ?? 1,
              capturedAt: r.capturedAt,
              note: 'Screenshot captured and attached below as an image.',
            },
          },
        });
        if (imageBase64) {
          responseParts.push({
            inline_data: {
              mime_type: mimeType,
              data: imageBase64,
            },
          });
        }
        continue;
      }

      if (toolName === 'open_desktop_screen' && execRes.ok && execRes.result && typeof execRes.result === 'object') {
        const r = execRes.result as Record<string, unknown>;
        const screenLabel = r.screenNumber ? `فتح الشاشة ${r.screenNumber}` : 'فتح سطح المكتب';
        cards.push({
          kind: 'screen',
          title: screenLabel,
          lines: [`الكمبيوتر: ${String(r.desktopName || 'Windows')}`],
          targetScope: 'windows',
          execStatus: 'done',
          buttons: [
            {
              label: screenLabel,
              action: 'open_screen',
              payload: { desktopId: r.desktopId, screenNumber: r.screenNumber },
            },
          ],
        });
      }

      if (toolName === 'send_file_to_phone' && execRes.ok && execRes.result && typeof execRes.result === 'object') {
        const r = execRes.result as Record<string, unknown>;
        const sizeKb = Math.max(1, Math.round(Number(r.size || 0) / 1024));
        const sizeText = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;
        cards.push({
          kind: 'transfer',
          title: `ملف جاهز من الكمبيوتر: ${String(r.name || '')}`,
          lines: [`المصدر: ${String(r.desktopName || 'الكمبيوتر')} · الحجم: ${sizeText}`],
          targetScope: 'app',
          execStatus: 'done',
          buttons: [
            {
              label: 'تنزيل على الجوال الآن',
              action: 'download_catalog_item',
              payload: { downloadId: r.downloadId },
            },
            {
              label: 'معاينة / حفظ',
              action: 'preview_catalog_item',
              payload: { downloadId: r.downloadId },
            },
          ],
          data: {
            direction: 'pc_to_phone',
            downloadId: r.downloadId,
            name: r.name,
            size: r.size,
            mime: r.mime,
          },
        });
      }

      if (toolName === 'request_file_from_phone' && execRes.ok && execRes.result && typeof execRes.result === 'object') {
        const r = execRes.result as Record<string, unknown>;
        cards.push({
          kind: 'transfer',
          title: 'إرسال ملف من الجوال إلى الكمبيوتر',
          lines: [
            String(r.prompt || 'اختر ملفًا أو صورة لإرسالها إلى الكمبيوتر'),
            `مجلد الحفظ: ${String(r.destFolder || 'Downloads\\من الجوال')}`,
          ],
          targetScope: 'app',
          execStatus: 'done',
          buttons: [
            {
              label: 'اختر ملفًا أو صورة للإرسال',
              action: 'pick_file',
              payload: {
                destFolder: r.destFolder,
                openAfterSave: Boolean(r.openAfterSave),
              },
            },
          ],
          data: {
            direction: 'phone_to_pc',
            reqId: r.reqId,
            destFolder: r.destFolder,
            openAfterSave: Boolean(r.openAfterSave),
          },
        });
      }

      if (toolName === 'create_task' && execRes.ok && execRes.result && typeof execRes.result === 'object') {
        const r = execRes.result as Record<string, unknown>;
        cards.push({
          kind: 'task_created',
          title: `تم حفظ: ${String(r.title || '')}`,
          lines: [String(r.dateAr || r.date || ''), r.startTime ? `الساعة ${String(r.startTime)}` : 'مهمة مرنة'],
          targetScope: 'app',
          execStatus: 'done',
          buttons: [
            {
              label: 'تعديل الموعد',
              action: 'open_task_edit',
              payload: { taskId: r.taskId, date: r.date },
            },
          ],
          data: { taskId: r.taskId, date: r.date },
        });
      }

      responseParts.push({
        functionResponse: {
          name: toolName,
          response: execRes.ok
            ? { ok: true, result: execRes.result ?? {} }
            : { ok: false, error: execRes.error || 'فشل تنفيذ الأداة' },
        },
      });
    }

    contents.push({
      role: 'user',
      parts: responseParts,
    });

    if (stopAfterThisTurn && confirmation) {
      // Let Gemini generate a brief confirmation message, or construct one immediately
      finalText = `يتطلب هذا الإجراء تأكيدك قبل التنفيذ: **${confirmation.summary}**. اضغط «تأكيد التنفيذ» للمتابعة أو «إلغاء».`;
      break;
    }
  }

  if (!finalText) {
    if (steps.length > 0) {
      const okCount = steps.filter((s) => s.ok).length;
      finalText =
        okCount === steps.length
          ? `تم تنفيذ ${okCount === 1 ? 'الطلب' : `${okCount} خطوات`} على الكمبيوتر بنجاح.`
          : `نُفّذت ${okCount} من ${steps.length} خطوات. راجع التفاصيل أدناه.`;
    } else {
      finalText = 'تمت معالجة طلبك.';
    }
  }

  // Continuous Self-Learning: record winning PC workflows & recovery lessons + passively learn user preferences (0ms added latency!)
  if (ctx.accountId) {
    if (recordedSteps.length > 0) {
      recordToolExecutionOutcome(ctx.db, ctx.accountId, userText, recordedSteps, Date.now() - loopStartedAt);
    }
    void extractAndSaveAutoMemories(ctx.db, ctx.config, ctx.accountId, userText, finalText).catch(() => {});
  }

  return {
    text: finalText,
    steps,
    cards,
    confirmation,
    model: usedModel,
  };
}

// Legacy single-turn fallback kept for backwards compatibility if needed
export async function callGeminiFallback(
  config: ServerConfig,
  text: string,
  nowIso: string,
  tz: string
): Promise<GeminiToolCall | null> {
  const localGemma = await resolveLocalGemmaModel();
  if (localGemma) {
    try {
      const { data } = await generateWithOllama({
        baseUrl: localGemma.baseUrl,
        model: localGemma.model,
        systemText: `أنت مساعد تطبيق جسر. التاريخ والوقت الحالي للمستخدم: ${nowIso} (المنطقة الزمنية: ${tz}). حوّل طلب المستخدم إلى استدعاء دالة مناسبة فقط.`,
        contents: [{ role: 'user', parts: [{ text }] }],
        tools: PC_TOOL_DECLARATIONS,
        temperature: 0.2,
      });
      const fc = data.candidates?.[0]?.content?.parts?.find((p) => p.functionCall)?.functionCall;
      if (!fc) return null;
      return { name: fc.name, args: fc.args || {} };
    } catch {
      return null;
    }
  }
  const apiKey = getGeminiApiKey(config);
  if (!apiKey) return null;
  try {
    const models = await resolveTextModels(config);
    const { data } = await generateWithFallback(apiKey, models, {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `أنت مساعد تطبيق جسر. التاريخ والوقت الحالي للمستخدم: ${nowIso} (المنطقة الزمنية: ${tz}). حوّل طلب المستخدم إلى استدعاء دالة مناسبة فقط.\nالطلب: ${text}`,
            },
          ],
        },
      ],
      tools: [{ functionDeclarations: PC_TOOL_DECLARATIONS }],
    });
    const fc = data.candidates?.[0]?.content?.parts?.find((p) => p.functionCall)?.functionCall;
    if (!fc) return null;
    return { name: fc.name, args: fc.args || {} };
  } catch {
    return null;
  }
}
