export interface OllamaToolDeclaration {
  name: string;
  description?: string;
  parameters?: object;
}

interface GeminiPartLike {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  inlineData?: { mimeType: string; data: string };
  inline_data?: { mime_type: string; data: string };
  [key: string]: unknown;
}

interface GeminiContentLike {
  role: 'user' | 'model';
  parts: GeminiPartLike[];
}

export interface OllamaStatus {
  available: boolean;
  baseUrl: string;
  models: string[];
  activeModel: string | null;
}

const DEFAULT_OLLAMA_URL = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const DEFAULT_LOCAL_MODEL = process.env.OLLAMA_MODEL || 'gemma4:e2b';

let cachedStatus: { fetchedAt: number; key: string; value: OllamaStatus } | null = null;
const STATUS_TTL_MS = 20_000;

export function clearOllamaStatusCache(): void {
  cachedStatus = null;
}

export async function getOllamaStatus(
  baseUrl = DEFAULT_OLLAMA_URL,
  preferredModel = DEFAULT_LOCAL_MODEL
): Promise<OllamaStatus> {
  if (process.env.VITEST === 'true' && process.env.JISR_TEST_OLLAMA !== '1') {
    return { available: false, baseUrl, models: [], activeModel: null };
  }
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const cacheKey = `${cleanUrl}|${preferredModel}`;
  if (cachedStatus && cachedStatus.key === cacheKey && Date.now() - cachedStatus.fetchedAt < STATUS_TTL_MS) {
    return cachedStatus.value;
  }

  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    let res: Response;
    try {
      res = await fetch(`${cleanUrl}/api/tags`, { signal: ac.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const value: OllamaStatus = { available: false, baseUrl: cleanUrl, models: [], activeModel: null };
      cachedStatus = { fetchedAt: Date.now(), key: cacheKey, value };
      return value;
    }
    const body = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const models = (body.models || [])
      .map((m) => (m.name || m.model || '').trim())
      .filter(Boolean);

    const exact = models.find((m) => m === preferredModel || m === `${preferredModel}:latest`);
    const prefix = models.find((m) => m.startsWith(preferredModel.split(':')[0] + ':'));
    const gemma4Any = models.find((m) => m.toLowerCase().startsWith('gemma4'));
    const activeModel = exact || prefix || gemma4Any || null;

    const value: OllamaStatus = {
      available: Boolean(activeModel),
      baseUrl: cleanUrl,
      models,
      activeModel,
    };
    cachedStatus = { fetchedAt: Date.now(), key: cacheKey, value };
    return value;
  } catch {
    const value: OllamaStatus = { available: false, baseUrl: cleanUrl, models: [], activeModel: null };
    cachedStatus = { fetchedAt: Date.now(), key: cacheKey, value };
    return value;
  }
}

function compactDescription(desc: unknown, maxLen: number): string | undefined {
  if (typeof desc !== 'string') return undefined;
  const clean = desc.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function normalizeSchemaNode(node: unknown, depth = 0): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeSchemaNode(item, depth + 1));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const obj = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else if (k === 'description' && typeof v === 'string') {
      const shortDesc = compactDescription(v, depth <= 1 ? 80 : 55);
      if (shortDesc) out[k] = shortDesc;
    } else {
      out[k] = normalizeSchemaNode(v, depth + 1);
    }
  }
  return out;
}

const CORE_LOCAL_TOOLS = new Set([
  'get_current_time',
  'get_weather',
  'remember_fact',
  'list_memories',
  'create_task',
  'get_agenda',
  'open_app',
  'open_url',
  'web_search',
  'sys_info',
]);

const TOOL_DOMAIN_RULES: Array<{ re: RegExp; tools: string[] }> = [
  {
    re: /تذكر|ذاكر|احفظ\s+معلوم|وش\s+تعرف\s+عني|اسمي|أحب|احب|مفضل|معلوماتي|انس|احذف\s+ذاكر|remember|memory/i,
    tools: ['remember_fact', 'list_memories', 'forget_memory', 'list_learned_knowledge'],
  },
  {
    re: /شاش|صور|لقط|وش\s+قدامي|وش\s+مفتوح|أشر|اشر|وين\s+زر|مربع|لوح|نافذ|نوافذ|screen|window|highlight|hud|overlay/i,
    tools: ['look_at_screen', 'ui_inspect', 'window_list', 'window_focus', 'open_desktop_screen', 'highlight_screen_region', 'show_dynamic_island', 'control_jisr_ui'],
  },
  {
    re: /صوت|سطوع|موسيقى|اغني|أغني|يوتيوب|شغل|اقفل|قفل|سكون|نوم|طفي|بطاري|حرارة|معالج|رام|عمليات|برنامج|تطبيق|اضغط|انقر|اكتب|اختصار|volume|brightness|media|lock|click|type|shell|cmd|powershell/i,
    tools: ['volume_set', 'brightness_set', 'media_control', 'lock_pc', 'sleep_pc', 'mouse_click', 'type_text', 'hotkey', 'process_list', 'process_kill', 'run_shell', 'get_pc_context'],
  },
  {
    re: /ملف|مجلد|تنزيل|تحميل|ارسل|أرسل|جوال|ابحث\s+في|اقرأ|اكتب\s+ملف|pdf|file|folder|download|send/i,
    tools: ['list_dir', 'read_text_file', 'write_text_file', 'search_file_content', 'grep_files', 'send_file_to_phone', 'request_file_from_phone', 'organize_downloads'],
  },
  {
    re: /حافظ|نسخ|لصق|اكمل|أكمل|رابط|clipboard|handoff/i,
    tools: ['clipboard_get', 'clipboard_set', 'handoff_to_phone'],
  },
  {
    re: /مهم|موعد|تذكير|اتصل|مكالم|موجز|يومي|ايميل|إيميل|بريد|تقويم|وضع\s+|مشهد|خلفية|task|remind|call|briefing|mail|scene|mission/i,
    tools: ['create_task', 'get_agenda', 'get_daily_briefing', 'schedule_call_reminder', 'list_scenes', 'run_scene', 'start_background_mission', 'fetch_inbox_summary', 'find_free_slots'],
  },
  {
    re: /ابحث|بحث|انترنت|إنترنت|موقع|صفحة|اخبار|أخبار|سعر|طقس|search|web|weather/i,
    tools: ['web_search', 'fetch_web_page', 'web_agent_research', 'get_weather'],
  },
];

export function selectRelevantToolsForLocalGemma(
  userText: string,
  declarations: OllamaToolDeclaration[],
  maxTools = 18
): OllamaToolDeclaration[] {
  if (declarations.length <= maxTools) return declarations;
  const wanted = new Set<string>(CORE_LOCAL_TOOLS);
  for (const rule of TOOL_DOMAIN_RULES) {
    if (rule.re.test(userText)) {
      for (const t of rule.tools) wanted.add(t);
    }
  }
  const byName = new Map(declarations.map((d) => [d.name, d]));
  const picked: OllamaToolDeclaration[] = [];
  for (const name of wanted) {
    const decl = byName.get(name);
    if (decl) picked.push(decl);
    if (picked.length >= maxTools) break;
  }
  return picked;
}

export function convertGeminiToolsToOllama(declarations: OllamaToolDeclaration[]) {
  return declarations.map((d) => ({
    type: 'function',
    function: {
      name: d.name,
      description: compactDescription(d.description || '', 110) || '',
      parameters: d.parameters
        ? (normalizeSchemaNode(d.parameters, 0) as Record<string, unknown>)
        : { type: 'object', properties: {} },
    },
  }));
}

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown>;
    };
  }>;
  tool_name?: string;
}

export function convertGeminiContentsToOllama(
  systemText: string,
  contents: GeminiContentLike[]
): OllamaMessage[] {
  const messages: OllamaMessage[] = [];
  if (systemText.trim()) {
    messages.push({ role: 'system', content: systemText.trim() });
  }

  for (const c of contents) {
    if (c.role === 'model') {
      const textParts: string[] = [];
      const toolCalls: Array<{ function: { name: string; arguments: Record<string, unknown> } }> = [];
      for (const p of c.parts) {
        if (typeof p.text === 'string' && !p.thought && p.text.trim()) {
          textParts.push(p.text.trim());
        }
        if (p.functionCall) {
          toolCalls.push({
            function: {
              name: p.functionCall.name,
              arguments: (p.functionCall.args && typeof p.functionCall.args === 'object'
                ? p.functionCall.args
                : {}) as Record<string, unknown>,
            },
          });
        }
      }
      messages.push({
        role: 'assistant',
        content: textParts.join('\n'),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    // role === 'user': may contain plain text, inline images, and/or functionResponse parts
    const textParts: string[] = [];
    const images: string[] = [];
    const toolResponses: Array<{ name: string; response: Record<string, unknown> }> = [];

    for (const p of c.parts) {
      if (typeof p.text === 'string' && p.text.trim()) {
        textParts.push(p.text.trim());
      }
      const imgData = p.inline_data?.data || p.inlineData?.data;
      if (typeof imgData === 'string' && imgData.length > 0) {
        images.push(imgData);
      }
      if (p.functionResponse) {
        toolResponses.push(p.functionResponse);
      }
    }

    for (const tr of toolResponses) {
      messages.push({
        role: 'tool',
        tool_name: tr.name,
        content: JSON.stringify(tr.response ?? {}),
      });
    }

    if (textParts.length > 0 || images.length > 0) {
      messages.push({
        role: 'user',
        content: textParts.join('\n') || (images.length > 0 ? 'هذه لقطة الشاشة المطلوبة.' : ''),
        ...(images.length > 0 ? { images } : {}),
      });
    }
  }

  return messages;
}

export async function generateWithOllama(params: {
  baseUrl: string;
  model: string;
  systemText: string;
  contents: GeminiContentLike[];
  tools?: OllamaToolDeclaration[];
  temperature?: number;
  timeoutMs?: number;
}): Promise<{
  data: {
    candidates: Array<{
      content: { role: 'model'; parts: GeminiPartLike[] };
      finishReason?: string;
    }>;
  };
  model: string;
}> {
  const {
    baseUrl,
    model,
    systemText,
    contents,
    tools,
    temperature = 0.3,
    timeoutMs = 90_000,
  } = params;

  const messages = convertGeminiContentsToOllama(systemText, contents);
  const body: Record<string, unknown> = {
    model,
    messages,
    stream: false,
    think: false,
    keep_alive: '20m',
    options: {
      temperature,
      num_ctx: 16384,
    },
  };
  if (tools && tools.length > 0) {
    body.tools = convertGeminiToolsToOllama(tools);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify(body),
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Ollama HTTP ${res.status} (${model}): ${errText.slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    message?: {
      content?: string;
      tool_calls?: Array<{
        function?: { name?: string; arguments?: Record<string, unknown> | string };
      }>;
    };
    done_reason?: string;
  };

  const parts: GeminiPartLike[] = [];
  const rawText = json.message?.content?.trim();
  if (rawText) {
    parts.push({ text: rawText });
  }
  const calls = json.message?.tool_calls || [];
  for (const call of calls) {
    const name = call.function?.name;
    if (!name) continue;
    let args: Record<string, unknown> = {};
    if (typeof call.function?.arguments === 'string') {
      try {
        args = JSON.parse(call.function.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
    } else if (call.function?.arguments && typeof call.function.arguments === 'object') {
      args = call.function.arguments;
    }
    parts.push({ functionCall: { name, args } });
  }

  return {
    data: {
      candidates: [
        {
          content: { role: 'model', parts },
          finishReason: json.done_reason || 'STOP',
        },
      ],
    },
    model: `ollama/${model}`,
  };
}

export async function analyzeAudioWithOllama(params: {
  baseUrl: string;
  model: string;
  audioBase64: string;
  mimeType?: string;
  prompt: string;
  timeoutMs?: number;
}): Promise<string> {
  const {
    baseUrl,
    model,
    audioBase64,
    mimeType = 'audio/wav',
    prompt,
    timeoutMs = 15_000,
  } = params;

  const format = mimeType.includes('mp3') || mimeType.includes('mpeg')
    ? 'mp3'
    : mimeType.includes('ogg')
      ? 'ogg'
      : mimeType.includes('webm')
        ? 'webm'
        : 'wav';

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'input_audio',
                input_audio: {
                  data: audioBase64,
                  format,
                },
              },
            ],
          },
        ],
      }),
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Ollama audio HTTP ${res.status} (${model}): ${errText.slice(0, 180)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (json.choices?.[0]?.message?.content || '').trim();
}
