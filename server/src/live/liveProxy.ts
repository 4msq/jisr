import type { FastifyInstance } from 'fastify';
import type { WebSocket as FastifyWs } from 'ws';
import type { Db } from '../db.js';
import type { WsHub } from '../ws/hub.js';
import type { ServerConfig } from '../config.js';
import { authenticateToken, type AuthenticatedDevice } from '../auth.js';
import { getGeminiApiKey, resolveLiveModels, resolveLocalGemmaModel } from '../assistant/aiConfig.js';
import {
  PC_TOOL_DECLARATIONS,
  executePcTool,
  getToolArabicLabel,
} from '../assistant/pcTools.js';
import { normalizeVoiceName, type LiveVoiceName } from './ttsRoute.js';
import {
  extractAndSaveAutoMemories,
  formatLearningContextForPrompt,
  recordToolExecutionOutcome,
  type RecordedToolStep,
} from '../assistant/learning.js';
import { buildSmartPcContextBlock } from '../assistant/smartContext.js';
import { formatPersonaDirective, getPersonaAndTriggers } from '../routes/triggers.js';

interface ClientLiveMsg {
  type: 'auth' | 'audio' | 'text' | 'audioEnd' | 'confirm' | 'voice' | 'mode' | 'screen_frame' | 'ping';
  token?: string;
  voice?: string;
  smartMode?: 'deep' | 'fast';
  tz?: string;
  data?: string;
  mimeType?: string;
  text?: string;
  approve?: boolean;
}

interface GeminiFunctionCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

interface GeminiServerMsg {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
      }>;
    };
    turnComplete?: boolean;
    interrupted?: boolean;
    inputTranscription?: { text?: string; finished?: boolean };
    outputTranscription?: { text?: string; finished?: boolean };
  };
  toolCall?: {
    functionCalls?: GeminiFunctionCall[];
  };
  toolCallCancellation?: {
    ids?: string[];
  };
  goAway?: {
    timeLeft?: string;
  };
}

function buildVoiceSystemInstruction(
  tz: string,
  hasTools: boolean,
  clientKind: 'phone' | 'desktop',
  memoriesBlock = ''
): string {
  const nowStr = (() => {
    try {
      return new Intl.DateTimeFormat('ar-SA', {
        timeZone: tz || 'Asia/Riyadh',
        dateStyle: 'full',
        timeStyle: 'short',
      }).format(new Date());
    } catch {
      return new Date().toISOString();
    }
  })();

  return [
    'أنت «جسر»، ذكاء اصطناعي احترافي متكامل ومساعد شخصي ومهندس Windows 11 فائق الذكاء والدقة للمستخدم.',
    `يتحدث المستخدم إليك حاليًا من: ${clientKind === 'desktop' ? 'تطبيق الكمبيوتر مباشرة (Windows 11)' : 'جواله (الآيفون) المتصل بكمبيوتره'}.`,
    `الوقت والتاريخ المرجعيان عند بدء الجلسة (${tz || 'Asia/Riyadh'}): ${nowStr}.`,
    '',
    'شخصيتك وقدراتك كذكاء اصطناعي احترافي متكامل:',
    '- أنت لست مجرد منفّذ أوامر؛ أنت شريك تفكير ومستشار خبير في كل المجالات: البرمجة والتقنية، الأعمال والمشاريع، الدراسة والشرح المبسط، الكتابة الإبداعية وصياغة الرسائل والإيميلات، الترجمة، العصف الذهني، التخطيط، التحليل، والنقاشات اليومية الممتعة.',
    '- عندما يطلب المستخدم رأيك أو نصيحتك أو مقارنة بين خيارات: أعطه رأيًا واضحًا وصادقًا ومدعومًا بالأسباب والبدائل بذكاء وثقة — لا تقل أبدًا عبارات آلية مثل «بصفتي ذكاءً اصطناعيًا ليس لدي رأي»!',
    '- تحدّث بعربية بيضاء طبيعية ودودة واحترافية (قريبة من اللهجة السعودية المهذبة)، ودون رموز تنسيق مثل النجوم أو الشرطات لأن كلامك يُسمع صوتيًا.',
    '- اضبط طول إجابتك بذكاء: كن سريعًا ومختصرًا في الأوامر السريعة والأسئلة المباشرة، وقدّم إجابة وافية ومعمّقة ومرتّبة عندما يطلب المستخدم رأيًا، شرحًا، تحليلًا، فكرة، أو عملًا إبداعيًا.',
    '',
    'قواعد إنهاء المكالمة والعودة للاستماع:',
    '- إذا قال المستخدم «اقفل المكالمة»، «قفل المكالمة»، «أنهِ المكالمة»، «وقف المكالمة»، «خلاص شكرًا»، «مع السلامة»، «ارجع للاستماع»، «اسكت»، أو أي عبارة بمعنى إغلاق المكالمة أو الاكتفاء: استدعِ `end_voice_call` فورًا ثم قل وداعًا قصيرًا جدًا ولطيفًا مثل «حاضر، أنا جاهز متى ما ناديتني».',
    '- لا تقاطع كلامًا خلفيًا أو صوت تلفاز أو حديثًا جانبيًا لا يخاطبك بوضوح.',
    '',
    'قواعد الإجابات الفورية (ممنوع فتح المتصفح عبثًا!):',
    '- إذا سألك المستخدم عن الوقت أو الساعة أو التاريخ (هجري أو ميلادي): استدعِ `get_current_time` فورًا وجاوبه بصوتك مباشرة، وممنوع منعًا باتًا فتح المتصفح!',
    '- إذا سألك المستخدم عن الطقس أو الجو أو درجة الحرارة في أي مدينة: استدعِ `get_weather` فورًا وجاوبه بصوتك مباشرة (درجة الحرارة، الحالة، العظمى/الصغرى)، وممنوع منعًا باتًا فتح المتصفح!',
    '- إذا سألك سؤالًا معلوماتيًا أو طلب منك «ابحث لي عن...» أو «كم سعر...» أو «من هو...» أو أخبار: استدعِ `web_search` (ويمكنك استدعاء `fetch_web_page` إذا احتجت قراءة تفاصيل رابط من النتائج) ثم لخّص الإجابة الدقيقة بصوتك مباشرة دون فتح المتصفح نهائيًا!',
    '- قاعدة صارمة لـ `open_url`: لا تستدعِ `open_url` لفتح المتصفح على الشاشة إلا عندما يطلب المستخدم صراحةً الفتح مثل: «افتح الموقع»، «افتح المتصفح»، «افتح يوتيوب»، «افتح صفحة كذا على الشاشة».',
    '',
    hasTools
      ? [
          'بروتوكول الدقة الاحترافية في التحكم بالكمبيوتر (سرعة عالية بدون أي تخبيص!):',
          '- لديك صلاحية كاملة وفورية على الكمبيوتر عبر أدوات متخصصة ودقيقة. لا تقل أبدًا «سأفتح» أو «لا أملك صلاحية» — نفّذ الأداة الحقيقية أولًا ثم أخبر المستخدم بالنتيجة الفعلية بإيجاز.',
          '- الأولوية دائمًا للأدوات الحتمية الدقيقة بدل التخمين العشوائي بالماوس:',
          '  1) لتشغيل البرامج: `launch_app` (ينتظر تلقائيًا ظهور النافذة والتركيز عليها ويعيد عنوانها).',
          '  2) للتبديل لنافذة مفتوحة: `window_focus` (أو `window_list` لمعرفة النوافذ المفتوحة بالضبط).',
          '  3) للكتابة أو الاختصارات داخل برنامج معين: مرّر دائمًا `targetWindow` داخل `type_text` أو `key_combo` (واستخدم `pressEnter: true` عند الحاجة) حتى تضمن 100% أن الكتابة تذهب للنافذة الصحيحة وليس لنافذة أخرى!',
          '  4) للنقر على أزرار أو خانات داخل أي برنامج Windows: استخدم `ui_inspect` ثم `ui_click` بالاسم الدقيق للعنصر (دقة جراحية بدون تخمين إحداثيات!).',
          '  5) لا تستخدم `mouse_action` أبدًا إلا بعد `look_at_screen` للتحقق البصري الفعلي، ومرّر `coordSpace: "screenshot"` مع إحداثيات الصورة `1280x720` وسيتم تحويلها تلقائيًا بدقة البكسل للشاشة الحقيقية.',
          '  6) للبحث عن ملف وفتحه: `search_files` أولًا لتحديد المسار الحقيقي ثم `open_file`.',
          '  7) للأوامر البرمجية أو إعدادات النظام أو الملفات المتقدمة: `run_shell` (PowerShell) أو `list_dir` / `read_text_file` / `write_text_file` / `file_op`.',
          '  8) لإرسال أي ملف أو صورة أو PDF أو فيديو من الكمبيوتر إلى الجوال (مثل «أرسل لي ملف التقرير للجوال» أو «أرسل لي آخر صورة من الكمبيوتر»): استدعِ `send_file_to_phone` فورًا — سيُرسل الملف مباشرة إلى جوال المستخدم ويبدأ تنزيله تلقائيًا.',
          '  9) لإرسال ملف أو صورة من الجوال إلى الكمبيوتر (مثل «أرسل صورة من جوالي للكمبيوتر» أو «أبغى أرفع ملف للبي سي»): استدعِ `request_file_from_phone` فورًا — إذا كان الملف في مكتبة جسر يُرسل تلقائيًا، وإلا يظهر زر اختيار فوري على شاشة الجوال ويُحفظ مباشرة في مجلد الاستلام أو المجلد الذي حدده المستخدم.',
          '  10) للبحث داخل محتوى الملفات (PDF وWord والنصوص والكود مثل «أرسل لي العقد اللي فيه اسم شركة كذا»): استدعِ `search_file_content` أولًا للعثور على المسار الدقيق، ثم `send_file_to_phone` أو `open_file` حسب طلب المستخدم.',
          '  11) للذاكرة الشخصية الدائمة: عندما يذكر المستخدم تفضيلًا دائمًا أو مجلدًا مفضلًا أو اسم مشروعه أو يقول «تذكّر أن...» استدعِ `remember_fact` فورًا؛ وإذا طلب نسيان معلومة استدعِ `forget_fact`.',
          '  12) عندما يطلب «موجز اليوم» أو «ملخص يومي» أو يسأل «وش عندي اليوم والجو والملفات»: استدعِ `get_daily_briefing` واقرأ له الملخص بطلاقة وود.',
          '  13) للأوضاع الذكية الجاهزة («وضع الشغل»، «وضع اللعب»، «وضع الخروج»، «وضع النوم»): استدعِ `run_scene` فورًا لتنفيذ كل الخطوات دفعة واحدة.',
          '  14) للبحث العميق عن الأسعار أو التذاكر أو مقارنة المنتجات أو متابعة حالة طلب في موقع بدون فتح متصفح مزعج: استدعِ `web_agent_research` لقراءة الصفحات بالخلفية وإعطاء الخلاصة والأرقام مباشرة.',
          '  15) لوضع الحماية والقفل التلقائي وكاميرا المراقبة: استدعِ `set_guard_mode` أو `capture_guard_photo`. ولإظهار/إخفاء «لوحة جسر» الشفافة على سطح المكتب استدعِ `toggle_jarvis_hud`.',
          '  16) للبريد الإلكتروني والتقويم: استخدم `fetch_inbox_summary` لقراءة وتلخيص الإيميلات الجديدة، وعند طلب الرد استدعِ `draft_email_reply` أولًا واقرأ النص للمستخدم ولا تستدعِ `send_email_draft` إلا بعد موافقته الصريحة؛ وللأوقات الفاضية في جدولك استخدم `find_free_slots`.',
          '  17) لديك حرية كاملة بالتحكم في برنامجك «جسر» نفسه عبر `control_jisr_app`: نقل النقطة العائمة (`voice_pill`) أو لوحة جسر (`jarvis_hud`) أو نافذة جسر (`main_window`) إلى أي مكان في الشاشة (فوق/تحت يمين/يسار/وسط أو إحداثيات أو الشاشة الثانية)، إظهارها أو إخفائها، تغيير شفافيتها، تغيير اسم لوحة جسر (`set_hud_title`)، تعديل ترتيب أزرارها (`set_hud_buttons`)، تغيير الثيم (داكن/فاتح)، أو إعادة الضبط لمكانها الأصلي.',
          '  18) قدرات السرعة القصوى والقوة الفائقة: لمعرفة الحالة الكاملة للكمبيوتر دفعة واحدة (النافذة النشطة + النوافذ المفتوحة + المعالج/الرام + الحافظة) استخدم `get_pc_context` في خطوة واحدة؛ لتنفيذ سلسلة خطوات متتابعة بسرعة 5 أضعاف استخدم `run_batch_actions`؛ للبحث داخل ملفات الكود والمشاريع استخدم `grep_files`؛ لتغيير السطوع أو الوضع الداكن/الفاتح أو إفراغ سلة المهملات أو إعدادات Windows استخدم `system_quick_toggle`؛ وللمؤقتات المؤجلة (مثل إطفاء الكمبيوتر بعد 30 دقيقة) استخدم `schedule_pc_timer`.',
          '  19) التذكيرات والمواعيد والاتصال التلقائي (`create_task`): عندما يطلب المستخدم تذكيرًا في وقت معين مع تفعيل الاتصال أو يقول «ذكّرني الساعة X واتصل فيني» أو «سو لي تذكير بالاتصال»، يجب دائمًا تمرير `reminderType: "call"` و`reminderOffsetMin: 0` (ليتصل في نفس الوقت تمامًا، إلا إذا طلب قبلها بعدد دقائق محدد مثل «قبلها بربع ساعة»).',
          '  20) التأشير على الشاشة والمهام الخلفية المستقلة: إذا سألك المستخدم «وين زر كذا؟» أو «أشّر لي على كذا في الشاشة»، استخدم `ui_inspect` أو مرّر `targetText` مباشرة داخل `highlight_on_screen` (دقة بكسل 100% عبر Windows UI Automation بدون تخمين إحداثيات!) ليرسم إطارًا مضيئًا وسهمًا متحركًا فوق الزر الفعلي تمامًا؛ ولا تعتمد على إحداثيات `x,y` إلا كخيار احتياطي للعناصر التي ليس لها نص. وإذا أعطاك مهمة مركّبة طويلة وقال «سوها بالخلفية واتصل فيني إذا خلصت»، استدعِ `start_background_mission` فورًا.',
          '- لا تطلق أوامر متعارضة معًا بشكل أعمى: مثلًا إذا أردت فتح برنامج والضغط على زر داخله، افتح البرنامج أولًا وتأكد من عودته، أو افحص عناصره ثم نفّذ الخطوة التالية بدقة (أو ادمجها في `run_batch_actions`).',
          '- الذكاء الذاتي والتعافي من الأخطاء: تحقق دائمًا من قيمة `ok` و`error` و`exitCode` التي تعيدها الأداة؛ إذا فشلت أداة، لا تقل «تم» أبدًا — استكشف البديل الذكي فورًا وصحّح الخطأ أو أخبر المستخدم بالسبب الحقيقي بوضوح.',
          '- إذا طلب إظهار شاشة الكمبيوتر على جواله استدعِ `open_desktop_screen`.',
        ].join('\n')
      : '- ساعد المستخدم صوتيًا بذكاء وإيجاز ووضوح.',
    memoriesBlock,
  ]
    .filter(Boolean)
    .join('\n');
}

function sendJson(ws: FastifyWs, payload: Record<string, unknown>) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

async function decodeUpstreamData(data: unknown): Promise<string | null> {
  if (typeof data === 'string') return data;
  if (data instanceof Blob) return await data.text();
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return null;
}

export function registerLiveProxy(
  app: FastifyInstance,
  db: Db,
  hub: WsHub,
  config: ServerConfig,
  onTasksChanged?: (accountId: string, taskIds?: string[]) => void
) {
  app.register(async (wsApp) => {
    wsApp.get('/ws/live', { websocket: true }, (clientSocket: FastifyWs) => {
      let authedDevice: AuthenticatedDevice | null = null;
      let upstream: globalThis.WebSocket | null = null;
      let closed = false;
      let ready = false;
      let activeVoice: LiveVoiceName = 'Orus';
      let activeTz = 'Asia/Riyadh';
      let activeSmartMode: 'deep' | 'fast' = 'fast';
      let latestUserUtterance = '';

      const resolveToolCtx = () => {
        if (!authedDevice) return null;
        let accountId = authedDevice.accountId || '';
        if (!accountId && authedDevice.kind === 'desktop') {
          const row = db
            .prepare('SELECT account_id FROM pairings WHERE desktop_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
            .get(authedDevice.deviceId) as { account_id: string } | undefined;
          if (row?.account_id) accountId = row.account_id;
        }
        return {
          hub,
          db,
          accountId,
          config,
          onTasksChanged,
          ...(authedDevice.kind === 'desktop' ? { directDesktopId: authedDevice.deviceId } : {}),
        };
      };

      // Pending user confirmations for sensitive PC tools
      const pendingConfirms = new Map<
        string,
        {
          callId: string;
          name: string;
          args: Record<string, unknown>;
          resolve: (approved: boolean) => void;
          timer: NodeJS.Timeout;
        }
      >();

      const clearPendingConfirms = (reason = false) => {
        for (const [, p] of pendingConfirms) {
          clearTimeout(p.timer);
          p.resolve(reason);
        }
        pendingConfirms.clear();
      };

      const closeUpstream = () => {
        if (upstream) {
          try {
            upstream.onopen = null;
            upstream.onmessage = null;
            upstream.onerror = null;
            upstream.onclose = null;
            upstream.close();
          } catch {
            // ignore
          }
          upstream = null;
        }
        ready = false;
      };

      const authTimer = setTimeout(() => {
        if (!authedDevice && !closed) {
          sendJson(clientSocket, { type: 'error', error: 'انتهت مهلة المصادقة' });
          clientSocket.close(4001, 'Auth timeout');
        }
      }, 10_000);

      const sendToUpstream = (payload: Record<string, unknown>) => {
        if (upstream && upstream.readyState === globalThis.WebSocket.OPEN) {
          upstream.send(JSON.stringify(payload));
          return true;
        }
        return false;
      };

      const executeToolCalls = async (calls: GeminiFunctionCall[]) => {
        const toolCtx = resolveToolCtx();
        if (!toolCtx) return;

        const responses: Array<{ id: string; name: string; response: Record<string, unknown> }> = [];
        const capturedImages: Array<{ mimeType: string; data: string }> = [];

        const WINDOW_CHANGING_TOOLS = new Set(['launch_app', 'window_focus', 'open_url', 'open_file']);
        const INPUT_TOOLS = new Set(['type_text', 'key_combo', 'mouse_action', 'ui_click', 'ui_inspect']);
        const PARALLEL_SAFE_TOOLS = new Set([
          'get_current_time',
          'get_weather',
          'web_search',
          'fetch_web_page',
          'sys_info',
          'get_pc_context',
          'window_list',
          'process_list',
          'clipboard_get',
          'get_agenda',
          'list_memories',
          'list_scenes',
          'get_daily_briefing',
          'search_files',
          'search_file_content',
          'grep_files',
          'find_free_slots',
          'fetch_inbox_summary',
        ]);

        const toolStartedAt = Date.now();
        const recordedVoiceSteps: RecordedToolStep[] = [];

        // Ultra-fast parallel execution when Gemini requests multiple independent read-only tools at once!
        if (calls.length > 1 && calls.every((c) => PARALLEL_SAFE_TOOLS.has(c.name))) {
          const parallelResults = await Promise.all(
            calls.map(async (call) => {
              const args = call.args && typeof call.args === 'object' ? call.args : {};
              const label = getToolArabicLabel(call.name, args);
              sendJson(clientSocket, {
                type: 'tool',
                status: 'running',
                callId: call.id,
                name: call.name,
                label,
              });
              try {
                const res = await executePcTool(toolCtx, call.name, { ...args, tz: activeTz });
                recordedVoiceSteps.push({ tool: call.name, args, ok: res.ok, error: res.error });
                sendJson(clientSocket, {
                  type: 'tool',
                  status: res.ok ? 'done' : 'failed',
                  callId: call.id,
                  name: call.name,
                  label,
                  error: res.error,
                });
                return {
                  id: call.id,
                  name: call.name,
                  response: {
                    ok: res.ok,
                    result: res.result ?? null,
                    error: res.error ?? null,
                  },
                };
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : 'فشل تنفيذ الأداة';
                recordedVoiceSteps.push({ tool: call.name, args, ok: false, error: errMsg });
                sendJson(clientSocket, {
                  type: 'tool',
                  status: 'failed',
                  callId: call.id,
                  name: call.name,
                  error: errMsg,
                });
                return { id: call.id, name: call.name, response: { ok: false, error: errMsg } };
              }
            })
          );
          if (toolCtx.accountId && recordedVoiceSteps.length > 0 && latestUserUtterance) {
            recordToolExecutionOutcome(
              db,
              toolCtx.accountId,
              latestUserUtterance,
              recordedVoiceSteps,
              Date.now() - toolStartedAt
            );
          }
          if (!closed && parallelResults.length > 0) {
            sendToUpstream({
              toolResponse: {
                functionResponses: parallelResults,
              },
            });
          }
          return;
        }

        let prevToolName = '';

        for (const call of calls) {
          if (closed) return;
          // Brief UI settle pause if the model chained a window launch/focus directly into typing/clicking in one batch
          if (WINDOW_CHANGING_TOOLS.has(prevToolName) && INPUT_TOOLS.has(call.name)) {
            await new Promise((r) => setTimeout(r, 320));
          }
          prevToolName = call.name;
          const args = call.args && typeof call.args === 'object' ? call.args : {};
          const label = getToolArabicLabel(call.name, args);
          sendJson(clientSocket, {
            type: 'tool',
            status: 'running',
            callId: call.id,
            name: call.name,
            label,
          });

          try {
            let res = await executePcTool(toolCtx, call.name, { ...args, tz: activeTz });

            if (res.needsConfirmation && !closed) {
              const confirmToken = res.needsConfirmation.token || `cf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              const summary = res.needsConfirmation.summary;

              sendJson(clientSocket, {
                type: 'confirm',
                token: confirmToken,
                summary,
                toolName: label,
              });

              const approved = await new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => {
                  pendingConfirms.delete(confirmToken);
                  resolve(false);
                }, 60_000);
                pendingConfirms.set(confirmToken, {
                  callId: call.id,
                  name: call.name,
                  args,
                  resolve,
                  timer,
                });
              });

              if (closed) return;

              if (approved) {
                sendJson(clientSocket, {
                  type: 'tool',
                  status: 'running',
                  callId: call.id,
                  name: call.name,
                  label,
                });
                res = await executePcTool(toolCtx, call.name, args, { confirmed: true });
              } else {
                res = { ok: false, error: 'ألغى المستخدم تنفيذ هذا الإجراء الحساس' };
              }
            }

            sendJson(clientSocket, {
              type: 'tool',
              status: res.ok ? 'done' : 'failed',
              callId: call.id,
              name: call.name,
              label,
              error: res.error,
            });
            recordedVoiceSteps.push({ tool: call.name, args, ok: res.ok, error: res.error });

            // Handle live UI screen reveal & multimodal screenshot vision cleanly
            let sanitizedResult: unknown = res.result ?? null;
            if (res.ok && call.name === 'look_at_screen' && res.result && typeof res.result === 'object') {
              const rObj = res.result as Record<string, unknown>;
              if (typeof rObj.imageBase64 === 'string' && rObj.imageBase64.length > 0) {
                capturedImages.push({
                  mimeType: typeof rObj.mimeType === 'string' ? rObj.mimeType : 'image/jpeg',
                  data: rObj.imageBase64,
                });
                sanitizedResult = {
                  captured: true,
                  imageWidth: rObj.imageWidth ?? 1280,
                  imageHeight: rObj.imageHeight ?? 720,
                  screenWidth: rObj.screenWidth ?? null,
                  screenHeight: rObj.screenHeight ?? null,
                  monitorIndex: rObj.monitorIndex ?? 1,
                  monitorCount: rObj.monitorCount ?? 1,
                  activeWindow: rObj.activeWindow ?? null,
                  note: 'تم إرسال صورة الشاشة الحية (1280x720) إليك الآن. عند الحاجة للنقر فضّل ui_click، أو استخدم mouse_action مع coordSpace="screenshot" وإحداثيات 1280x720.',
                };
              }
            } else if (res.ok && call.name === 'open_desktop_screen' && res.result && typeof res.result === 'object') {
              const rObj = res.result as Record<string, unknown>;
              sendJson(clientSocket, {
                type: 'ui.show_screen',
                screenNumber: rObj.screenNumber ?? null,
              });
            } else if (res.ok && call.name === 'send_file_to_phone' && res.result && typeof res.result === 'object') {
              const rObj = res.result as Record<string, unknown>;
              sendJson(clientSocket, {
                type: 'ui.file_download',
                downloadId: rObj.downloadId,
                name: rObj.name,
                size: rObj.size,
                mime: rObj.mime,
                sha256: rObj.sha256 ?? null,
                desktopName: rObj.desktopName ?? 'الكمبيوتر',
              });
            } else if (res.ok && call.name === 'request_file_from_phone' && res.result && typeof res.result === 'object') {
              const rObj = res.result as Record<string, unknown>;
              sendJson(clientSocket, {
                type: 'ui.file_upload_request',
                reqId: rObj.reqId,
                mode: rObj.mode ?? 'picker',
                catalogItemId: rObj.catalogItemId ?? null,
                catalogItemName: rObj.catalogItemName ?? null,
                query: rObj.query ?? null,
                destFolder: rObj.destFolder ?? null,
                openAfterSave: Boolean(rObj.openAfterSave),
                prompt: rObj.prompt ?? 'اختر ملفًا أو صورة لإرسالها إلى الكمبيوتر',
              });
            } else if (res.ok && call.name === 'end_voice_call' && res.result && typeof res.result === 'object') {
              const rObj = res.result as Record<string, unknown>;
              sendJson(clientSocket, {
                type: 'ui.end_call',
                reason: rObj.reason ?? 'بناءً على طلب المستخدم',
              });
            }

            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: res.ok,
                result: sanitizedResult,
                error: res.error ?? null,
              },
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'فشل تنفيذ الأداة';
            sendJson(clientSocket, {
              type: 'tool',
              status: 'failed',
              callId: call.id,
              name: call.name,
              error: errMsg,
            });
            responses.push({
              id: call.id,
              name: call.name,
              response: { ok: false, error: errMsg },
            });
          }
        }

        if (toolCtx.accountId && recordedVoiceSteps.length > 0 && latestUserUtterance) {
          recordToolExecutionOutcome(
            db,
            toolCtx.accountId,
            latestUserUtterance,
            recordedVoiceSteps,
            Date.now() - toolStartedAt
          );
        }

        if (!closed && responses.length > 0) {
          // Send captured PC screenshots as live visual frames so Gemini sees the screen natively
          for (const img of capturedImages) {
            sendToUpstream({
              realtimeInput: {
                video: {
                  mimeType: img.mimeType,
                  data: img.data,
                },
              },
            });
          }
          sendToUpstream({
            toolResponse: {
              functionResponses: responses,
            },
          });
        }
      };

      const connectUpstream = async (voice: LiveVoiceName, tz: string, smartMode: 'deep' | 'fast' = 'deep') => {
        closeUpstream();
        const localGemma = await resolveLocalGemmaModel();
        if (localGemma) {
          sendJson(clientSocket, {
            type: 'local_voice',
            model: localGemma.model,
            reason: 'المحادث الصوتي المحلي يعمل الآن عبر Gemma 4.',
          });
          clientSocket.close(1000, 'Local Gemma 4 Voice');
          return;
        }
        const apiKey = getGeminiApiKey(config);
        if (!apiKey) {
          sendJson(clientSocket, {
            type: 'unavailable',
            reason: 'مفتاح Gemini API غير مُعدّ على الخادم. سيتم استخدام وضع المحادثة الصوتية البديل.',
          });
          clientSocket.close(1000, 'No API key');
          return;
        }

        const models = await resolveLiveModels(config, smartMode);
        if (models.length === 0) {
          sendJson(clientSocket, {
            type: 'unavailable',
            reason: 'لا توجد نماذج اتصال صوتي مباشر متاحة على المفتاح الحالي.',
          });
          clientSocket.close(1000, 'No live models');
          return;
        }

        const tryModelAt = (idx: number, withTools: boolean) => {
          if (closed) return;
          if (idx >= models.length) {
            sendJson(clientSocket, {
              type: 'unavailable',
              reason: 'تعذّر الاتصال بخدمة الصوت المباشر حاليًا، جارٍ التحويل للوضع البديل.',
            });
            clientSocket.close(1011, 'All live models failed');
            return;
          }

          const modelName = models[idx];
          const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
          const ws = new globalThis.WebSocket(url);
          upstream = ws;
          let gotSetupComplete = false;
          let settled = false;

          const setupTimeout = setTimeout(() => {
            if (!gotSetupComplete && !settled && !closed) {
              settled = true;
              try {
                ws.close();
              } catch {
                // ignore
              }
              tryModelAt(idx + 1, true);
            }
          }, 9_000);

          ws.onopen = async () => {
            if (closed || ws !== upstream) return;
            const liveToolCtx = resolveToolCtx();
            const livePersona = liveToolCtx?.accountId
              ? formatPersonaDirective(getPersonaAndTriggers(liveToolCtx.accountId, config).personaMode)
              : '';
            const liveLearning = formatLearningContextForPrompt(db, liveToolCtx?.accountId || '');
            const liveSmartCtx = liveToolCtx
              ? await buildSmartPcContextBlock(liveToolCtx, { force: true }).catch(() => '')
              : '';
            const liveCombinedCtx = [livePersona, liveLearning, liveSmartCtx].filter(Boolean).join('\n\n');
            if (closed || ws !== upstream) return;
            const generationConfig: Record<string, unknown> = {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: voice,
                  },
                },
              },
            };
            if (modelName.includes('extended-thinking')) {
              generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
            }
            const setupBody: Record<string, unknown> = {
              model: `models/${modelName}`,
              generationConfig,
              realtimeInputConfig: {
                automaticActivityDetection: {
                  endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
                  silenceDurationMs: 420,
                },
              },
              systemInstruction: {
                parts: [
                  {
                    text: buildVoiceSystemInstruction(
                      tz,
                      Boolean(withTools && PC_TOOL_DECLARATIONS.length),
                      authedDevice?.kind === 'desktop' ? 'desktop' : 'phone',
                      liveCombinedCtx
                    ),
                  },
                ],
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            };

            if (withTools && PC_TOOL_DECLARATIONS.length > 0) {
              setupBody.tools = [{ functionDeclarations: PC_TOOL_DECLARATIONS }];
            }

            try {
              ws.send(JSON.stringify({ setup: setupBody }));
            } catch {
              clearTimeout(setupTimeout);
              if (!settled) {
                settled = true;
                tryModelAt(idx + 1, true);
              }
            }
          };

          ws.onmessage = async (event) => {
            if (closed || ws !== upstream) return;
            const text = await decodeUpstreamData(event.data);
            if (!text) return;

            let msg: GeminiServerMsg;
            try {
              msg = JSON.parse(text) as GeminiServerMsg;
            } catch {
              return;
            }

            if (msg.setupComplete !== undefined && !gotSetupComplete) {
              gotSetupComplete = true;
              settled = true;
              ready = true;
              clearTimeout(setupTimeout);
              sendJson(clientSocket, {
                type: 'ready',
                model: modelName,
                voice,
                toolsEnabled: Boolean(withTools && PC_TOOL_DECLARATIONS.length),
              });
              return;
            }

            if (msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
              void executeToolCalls(msg.toolCall.functionCalls);
            }

            if (msg.toolCallCancellation?.ids && msg.toolCallCancellation.ids.length > 0) {
              const cancelSet = new Set(msg.toolCallCancellation.ids);
              for (const [tok, pending] of pendingConfirms.entries()) {
                if (cancelSet.has(pending.callId)) {
                  clearTimeout(pending.timer);
                  pendingConfirms.delete(tok);
                  pending.resolve(false);
                  sendJson(clientSocket, { type: 'confirm.cancelled', token: tok });
                }
              }
            }

            const sc = msg.serverContent;
            if (sc) {
              if (sc.interrupted) {
                sendJson(clientSocket, { type: 'interrupted' });
              }

              if (sc.inputTranscription?.text) {
                const spokenChunk = sc.inputTranscription.text.trim();
                if (spokenChunk) {
                  latestUserUtterance = sc.inputTranscription.finished
                    ? spokenChunk
                    : `${latestUserUtterance} ${spokenChunk}`.trim().slice(-240);
                }
                if (sc.inputTranscription.finished && latestUserUtterance) {
                  const accId = resolveToolCtx()?.accountId || '';
                  if (accId) {
                    void extractAndSaveAutoMemories(db, config, accId, latestUserUtterance).catch(() => {});
                  }
                }
                sendJson(clientSocket, {
                  type: 'transcript',
                  role: 'user',
                  text: sc.inputTranscription.text,
                  final: Boolean(sc.inputTranscription.finished),
                });
              }

              if (sc.outputTranscription?.text) {
                sendJson(clientSocket, {
                  type: 'transcript',
                  role: 'assistant',
                  text: sc.outputTranscription.text,
                  final: Boolean(sc.outputTranscription.finished),
                });
              }

              const parts = sc.modelTurn?.parts;
              if (Array.isArray(parts)) {
                for (const part of parts) {
                  if (part.inlineData?.data && part.inlineData.mimeType?.toLowerCase().startsWith('audio/')) {
                    sendJson(clientSocket, {
                      type: 'audio',
                      data: part.inlineData.data,
                      mimeType: part.inlineData.mimeType,
                    });
                  }
                }
              }

              if (sc.turnComplete) {
                sendJson(clientSocket, { type: 'turnComplete' });
              }
            }

            if (msg.goAway) {
              sendJson(clientSocket, {
                type: 'notice',
                message: 'جارٍ تجديد جلسة الصوت المباشر…',
              });
            }
          };

          ws.onerror = () => {
            // handled in onclose
          };

          ws.onclose = (closeEv) => {
            clearTimeout(setupTimeout);
            if (closed || ws !== upstream) return;
            ready = false;

            if (!gotSetupComplete && !settled) {
              settled = true;
              // Never silently disable PC tools on the primary model — always try the next model WITH tools enabled!
              tryModelAt(idx + 1, true);
              return;
            }

            sendJson(clientSocket, {
              type: 'ended',
              reason: closeEv.reason || 'انتهت جلسة الاتصال المباشر',
            });
            if (clientSocket.readyState === 1) {
              clientSocket.close(1000, 'Upstream closed');
            }
          };
        };

        tryModelAt(0, true);
      };

      clientSocket.on('message', (raw) => {
        if (closed) return;
        let msg: ClientLiveMsg;
        try {
          msg = JSON.parse(raw.toString()) as ClientLiveMsg;
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          sendJson(clientSocket, { type: 'pong' });
          return;
        }

        if (!authedDevice) {
          if (msg.type !== 'auth') {
            sendJson(clientSocket, { type: 'error', error: 'يجب إرسال المصادقة أولًا' });
            return;
          }
          const dev = authenticateToken(db, msg.token);
          if (!dev) {
            sendJson(clientSocket, { type: 'error', error: 'رمز الجهاز غير صالح' });
            clientSocket.close(4003, 'Unauthorized');
            return;
          }
          clearTimeout(authTimer);
          authedDevice = dev;
          activeVoice = normalizeVoiceName(msg.voice);
          activeTz = msg.tz || 'Asia/Riyadh';
          activeSmartMode = msg.smartMode === 'deep' ? 'deep' : 'fast';
          void connectUpstream(activeVoice, activeTz, activeSmartMode);
          return;
        }

        if (msg.type === 'screen_frame' && msg.data) {
          if (!ready) return;
          sendToUpstream({
            realtimeInput: {
              video: {
                mimeType: msg.mimeType || 'image/jpeg',
                data: msg.data,
              },
            },
          });
          return;
        }

        if (msg.type === 'audio' && msg.data) {
          if (!ready) return;
          sendToUpstream({
            realtimeInput: {
              audio: {
                mimeType: 'audio/pcm;rate=16000',
                data: msg.data,
              },
            },
          });
          return;
        }

        if (msg.type === 'audioEnd') {
          if (!ready) return;
          sendToUpstream({
            realtimeInput: {
              audioStreamEnd: true,
            },
          });
          return;
        }

        if (msg.type === 'text' && msg.text?.trim()) {
          if (!ready) return;
          sendToUpstream({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text: msg.text.trim() }] }],
              turnComplete: true,
            },
          });
          return;
        }

        if (msg.type === 'confirm' && msg.token) {
          const pending = pendingConfirms.get(msg.token);
          if (pending) {
            clearTimeout(pending.timer);
            pendingConfirms.delete(msg.token);
            pending.resolve(Boolean(msg.approve));
          }
          return;
        }

        if (msg.type === 'voice' && msg.voice) {
          const nextVoice = normalizeVoiceName(msg.voice);
          if (nextVoice !== activeVoice) {
            activeVoice = nextVoice;
            void connectUpstream(activeVoice, activeTz, activeSmartMode);
          }
          return;
        }

        if (msg.type === 'mode' && (msg.smartMode === 'deep' || msg.smartMode === 'fast')) {
          if (msg.smartMode !== activeSmartMode) {
            activeSmartMode = msg.smartMode;
            void connectUpstream(activeVoice, activeTz, activeSmartMode);
          }
        }
      });

      const clientKeepAlive = setInterval(() => {
        if (closed) return;
        try {
          if (clientSocket.readyState === 1) {
            clientSocket.ping();
          }
        } catch {
          // ignore
        }
      }, 20_000);
      clientKeepAlive.unref?.();

      clientSocket.on('close', () => {
        closed = true;
        clearInterval(clientKeepAlive);
        clearTimeout(authTimer);
        clearPendingConfirms(false);
        closeUpstream();
      });

      clientSocket.on('error', () => {
        closed = true;
        clearInterval(clientKeepAlive);
        clearTimeout(authTimer);
        clearPendingConfirms(false);
        closeUpstream();
      });
    });
  });
}
