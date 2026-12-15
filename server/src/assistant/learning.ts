import type { AssistantMemoryCategory } from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import { newId } from '../crypto.js';
import {
  formatMemoriesForSystemPrompt,
  listAccountMemories,
  upsertAccountMemory,
} from '../routes/memories.js';
import {
  getGeminiApiKey,
  markModelUnavailable,
  prioritizeHealthyModels,
  resolveLocalGemmaModel,
  resolveTextModels,
} from './aiConfig.js';
import { generateWithOllama } from './ollama.js';

export interface RecordedToolStep {
  tool: string;
  args?: Record<string, unknown>;
  ok: boolean;
  error?: string;
}

export interface LearnedProcedureDto {
  id: string;
  slug: string;
  triggerPhrase: string;
  summaryAr: string;
  steps: Array<{ tool: string; args?: Record<string, unknown> }>;
  successCount: number;
  failCount: number;
  avgDurationMs: number;
  lastUsedAt: string;
}

export interface ExecutionLessonDto {
  id: string;
  toolName: string;
  contextKey: string;
  lessonAr: string;
  hitCount: number;
  updatedAt: string;
}

function makeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 56) || `skill_${Date.now().toString(36)}`
  );
}

function sanitizeArgsForStorage(args?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'tz' || k === 'imageBase64' || k === 'audioBase64') continue;
    if (typeof v === 'string') {
      out[k] = v.length > 160 ? v.slice(0, 160) : v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 8);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function safeTableExists(db: Db, tableName: string): boolean {
  try {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(tableName) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

/**
 * Explicitly save a user-taught skill or reusable multi-step procedure.
 */
export function saveExplicitLearnedSkill(
  db: Db,
  accountId: string,
  input: {
    triggerPhrase: string;
    summaryAr: string;
    steps: Array<{ tool: string; args?: Record<string, unknown> }>;
  }
): LearnedProcedureDto | null {
  if (!accountId || !safeTableExists(db, 'learned_procedures')) return null;
  const triggerPhrase = input.triggerPhrase.trim().slice(0, 140);
  const summaryAr = input.summaryAr.trim().slice(0, 260);
  if (!triggerPhrase || !summaryAr) return null;

  const slug = makeSlug(triggerPhrase);
  const nowIso = new Date().toISOString();
  const cleanSteps = input.steps
    .slice(0, 10)
    .map((s) => ({ tool: String(s.tool || '').trim(), args: sanitizeArgsForStorage(s.args) }))
    .filter((s) => s.tool);
  const stepsJson = JSON.stringify(cleanSteps);

  const existing = db
    .prepare('SELECT id, success_count FROM learned_procedures WHERE account_id = ? AND slug = ?')
    .get(accountId, slug) as { id: string; success_count: number } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE learned_procedures
       SET trigger_phrase = ?, summary_ar = ?, steps_json = ?, success_count = success_count + 1, last_used_at = ?
       WHERE id = ?`
    ).run(triggerPhrase, summaryAr, stepsJson, nowIso, existing.id);
    return {
      id: existing.id,
      slug,
      triggerPhrase,
      summaryAr,
      steps: cleanSteps,
      successCount: existing.success_count + 1,
      failCount: 0,
      avgDurationMs: 0,
      lastUsedAt: nowIso,
    };
  }

  const id = newId();
  db.prepare(
    `INSERT INTO learned_procedures
     (id, account_id, slug, trigger_phrase, summary_ar, steps_json, success_count, fail_count, avg_duration_ms, last_used_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?)`
  ).run(id, accountId, slug, triggerPhrase, summaryAr, stepsJson, nowIso, nowIso);

  return {
    id,
    slug,
    triggerPhrase,
    summaryAr,
    steps: cleanSteps,
    successCount: 1,
    failCount: 0,
    avgDurationMs: 0,
    lastUsedAt: nowIso,
  };
}

/**
 * Automatically learns from EVERY PC tool execution:
 * 1) Records & reinforces winning PC workflows into `learned_procedures`
 * 2) Extracts failure -> recovery lessons into `execution_lessons` so Jisr never repeats a mistake!
 */
export function recordToolExecutionOutcome(
  db: Db,
  accountId: string,
  userText: string,
  steps: RecordedToolStep[],
  durationMs = 0
): void {
  if (!accountId || steps.length === 0) return;
  if (!safeTableExists(db, 'learned_procedures') || !safeTableExists(db, 'execution_lessons')) return;

  const nowIso = new Date().toISOString();
  const cleanIntent = userText.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!cleanIntent) return;

  const IGNORED_TOOLS = new Set([
    'get_current_time',
    'get_weather',
    'remember_fact',
    'forget_fact',
    'list_memories',
    'list_learned_knowledge',
    'end_voice_call',
  ]);
  const meaningful = steps.filter((s) => !IGNORED_TOOLS.has(s.tool));
  if (meaningful.length === 0) return;

  const succeeded = meaningful.filter((s) => s.ok);
  const failed = meaningful.filter((s) => !s.ok);

  try {
    // 1. Record winning procedure if >= 1 meaningful action succeeded
    if (succeeded.length > 0 && cleanIntent.length >= 6) {
      const slug = makeSlug(cleanIntent);
      const compactSteps = succeeded.slice(0, 8).map((s) => ({
        tool: s.tool,
        args: sanitizeArgsForStorage(s.args),
      }));
      const summaryAr = `تنفيذ «${cleanIntent.slice(0, 70)}» عبر: ${compactSteps.map((s) => s.tool).join(' ← ')}`;
      const existing = db
        .prepare('SELECT id, success_count, avg_duration_ms FROM learned_procedures WHERE account_id = ? AND slug = ?')
        .get(accountId, slug) as { id: string; success_count: number; avg_duration_ms: number } | undefined;

      if (existing) {
        const nextCount = existing.success_count + 1;
        const nextAvg =
          durationMs > 0
            ? Math.round((existing.avg_duration_ms * existing.success_count + durationMs) / nextCount)
            : existing.avg_duration_ms;
        db.prepare(
          `UPDATE learned_procedures
           SET steps_json = ?, summary_ar = ?, success_count = ?, avg_duration_ms = ?, last_used_at = ?
           WHERE id = ?`
        ).run(JSON.stringify(compactSteps), summaryAr, nextCount, nextAvg, nowIso, existing.id);
      } else {
        db.prepare(
          `INSERT INTO learned_procedures
           (id, account_id, slug, trigger_phrase, summary_ar, steps_json, success_count, fail_count, avg_duration_ms, last_used_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
        ).run(
          newId(),
          accountId,
          slug,
          cleanIntent,
          summaryAr,
          JSON.stringify(compactSteps),
          Math.max(0, Math.round(durationMs)),
          nowIso,
          nowIso
        );
      }
    }

    // 2. Record recovery lessons whenever an attempt failed and a later step succeeded (or pure failure warning)
    for (const f of failed.slice(0, 3)) {
      const errSnippet = String(f.error || 'فشل التنفيذ').slice(0, 120);
      const recovery = succeeded.length > 0 ? succeeded[succeeded.length - 1] : null;
      const contextKey = makeSlug(`${f.tool}_${cleanIntent.slice(0, 40)}`);
      const lessonAr = recovery
        ? `عند «${cleanIntent.slice(0, 50)}»: فشل ${f.tool} (${errSnippet})، والبديل الناجح كان ${recovery.tool}${recovery.args ? ` (${JSON.stringify(sanitizeArgsForStorage(recovery.args)).slice(0, 80)})` : ''}.`
        : `تجنّب فشل ${f.tool} عند «${cleanIntent.slice(0, 50)}»: السبب السابق (${errSnippet}).`;

      db.prepare(
        `INSERT INTO execution_lessons (id, account_id, tool_name, context_key, lesson_ar, hit_count, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(account_id, tool_name, context_key) DO UPDATE SET
           lesson_ar = excluded.lesson_ar,
           hit_count = execution_lessons.hit_count + 1,
           updated_at = excluded.updated_at`
      ).run(newId(), accountId, f.tool, contextKey, lessonAr, nowIso);
    }
  } catch {
    // Non-fatal learning persistence error
  }
}

const LEARNABLE_SIGNAL_REGEX =
  /(?:اسمي|أنا اسمي|انا اسمي|نادني|أحب|احب|أفضل|افضل|ما أحب|ما احب|دايم|دائمًا|دايما|عادة|مجلد|مشروع|مشروعي|شركتي|عملي|وظيفتي|مدينتي|ساكن في|أسكن في|تذكر|تذكّر|لا تنسى|احفظ|لما أقول|اذا قلت|إذا قلت|كل يوم|روتيني|رقمي|إيميلي|ايميلي|برنامجي|المفضل|المفضلة|my name|i prefer|i like|always|remember|my project|my folder)/i;

/**
 * Deterministic instant preference extractor (0ms, 0 API calls) for explicit Arabic self-facts.
 */
export function extractDeterministicMemories(
  userText: string
): Array<{ category: AssistantMemoryCategory; keySlug: string; content: string }> {
  const txt = userText.replace(/\s+/g, ' ').trim();
  if (txt.length < 6) return [];
  const out: Array<{ category: AssistantMemoryCategory; keySlug: string; content: string }> = [];

  const nameMatch = txt.match(/(?:اسمي|أنا اسمي|انا اسمي|نادني)\s+([\p{L}]{2,24})/u);
  if (nameMatch?.[1]) {
    out.push({
      category: 'person',
      keySlug: 'user_name',
      content: `اسم المستخدم هو ${nameMatch[1]}`,
    });
  }

  const cityMatch = txt.match(/(?:ساكن في|أسكن في|اسكن في|مدينتي هي|مدينتي)\s+([\p{L}\s]{2,24}?)(?=$|[،,.!؟])/u);
  if (cityMatch?.[1]) {
    const city = cityMatch[1].trim();
    if (city.length >= 2) {
      out.push({
        category: 'preference',
        keySlug: 'user_city',
        content: `مدينة المستخدم هي ${city}`,
      });
    }
  }

  const prefMatch = txt.match(/(?:دايمًا|دايما|دائمًا|أفضل|افضل)\s+(.{6,110}?)(?=$|[،.!؟])/u);
  if (prefMatch?.[1]) {
    const pref = prefMatch[1].trim();
    out.push({
      category: 'preference',
      keySlug: makeSlug(`pref_${pref.slice(0, 35)}`),
      content: `يفضّل المستخدم: ${pref}`,
    });
  }

  const ruleMatch = txt.match(/(?:لما أقول|لما اقول|إذا قلت|اذا قلت)\s+(.{6,140})$/u);
  if (ruleMatch?.[1]) {
    const rule = ruleMatch[1].trim();
    out.push({
      category: 'routine',
      keySlug: makeSlug(`rule_${rule.slice(0, 35)}`),
      content: `قاعدة مخصصة للمستخدم: عندما يقول ${rule}`,
    });
  }

  return out;
}

/**
 * Passive background learner: runs asynchronously AFTER responding (0ms user latency!)
 * to extract durable personal facts, preferences, projects, folders, and corrections.
 */
export async function extractAndSaveAutoMemories(
  db: Db,
  config: ServerConfig,
  accountId: string,
  userText: string,
  assistantReply = ''
): Promise<number> {
  if (!accountId || !userText || userText.trim().length < 6) return 0;
  let savedCount = 0;

  // 1. Instant deterministic extraction (0ms, 0 API calls)
  const deterministic = extractDeterministicMemories(userText);
  for (const item of deterministic) {
    try {
      upsertAccountMemory(db, accountId, {
        category: item.category,
        key: item.keySlug,
        content: item.content,
      });
      savedCount++;
    } catch {
      // ignore
    }
  }

  // 2. Smart lightweight background LLM extraction ONLY when learnable personal signals appear
  if (userText.trim().length < 18 || !LEARNABLE_SIGNAL_REGEX.test(userText)) {
    return savedCount;
  }

  const localGemma = await resolveLocalGemmaModel();
  const apiKey = getGeminiApiKey(config);
  if (!localGemma && !apiKey) return savedCount;

  const extractPrompt = [
    'استخرج فقط الحقائق والتفضيلات الدائمة عن المستخدم أو كمبيوتره أو مشاريعه أو أسلوبه المفضل من هذه المحادثة.',
    'لا تستخرج أوامر مؤقتة عابرة مثل "كم الساعة" أو "افتح يوتيوب الآن".',
    'أعد JSON فقط بهذا الشكل (أو مصفوفة فارغة إذا لم توجد حقيقة دائمة):',
    '{"facts":[{"category":"preference|project|folder|person|routine|general","keySlug":"short_slug","content":"جملة عربية مختصرة جدًا"}]}',
    `كلام المستخدم: ${userText.slice(0, 400)}`,
    assistantReply ? `رد المساعد: ${assistantReply.slice(0, 200)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const saveFactsFromRaw = (raw: string): number => {
    const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()) as {
      facts?: Array<{ category?: string; keySlug?: string; content?: string }>;
    };
    const validCats = new Set(['preference', 'project', 'folder', 'person', 'routine', 'general']);
    let added = 0;
    for (const f of (parsed.facts || []).slice(0, 4)) {
      const content = String(f.content || '').trim();
      if (content.length < 5) continue;
      const cat = (validCats.has(String(f.category)) ? f.category : 'general') as AssistantMemoryCategory;
      const slug = makeSlug(String(f.keySlug || content.slice(0, 32)));
      upsertAccountMemory(db, accountId, {
        category: cat,
        key: slug,
        content,
      });
      added++;
    }
    return added;
  };

  if (localGemma) {
    try {
      const res = await generateWithOllama({
        baseUrl: localGemma.baseUrl,
        model: localGemma.model,
        systemText: 'أعد JSON صالحًا فقط بدون أي شرح إضافي.',
        contents: [{ role: 'user', parts: [{ text: extractPrompt }] }],
        temperature: 0,
        timeoutMs: 12_000,
      });
      const raw =
        res.data.candidates?.[0]?.content?.parts
          ?.filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text || '')
          .join('')
          .trim() || '';
      if (raw) {
        savedCount += saveFactsFromRaw(raw);
      }
      return savedCount;
    } catch {
      return savedCount;
    }
  }

  try {
    const allModels = await resolveTextModels(config);
    const fastModels = prioritizeHealthyModels([
      ...allModels.filter((m) => m.includes('3.5-flash-lite') || m.includes('flash-lite-latest')),
      ...allModels.filter((m) => m.includes('lite')),
    ]).slice(0, 2);

    for (const model of fastModels) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: extractPrompt }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 220,
              responseMimeType: 'application/json',
            },
          }),
        });
        if (!res.ok) {
          if (res.status === 404 || res.status === 429 || res.status >= 500) {
            markModelUnavailable(model, res.status);
          }
          continue;
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const raw =
          data.candidates?.[0]?.content?.parts
            ?.filter((p) => typeof p.text === 'string' && !p.thought)
            .map((p) => p.text || '')
            .join('')
            .trim() || '';
        if (!raw) break;
        savedCount += saveFactsFromRaw(raw);
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  } catch {
    // non-fatal background extraction
  }

  return savedCount;
}

export function listLearnedKnowledge(db: Db, accountId: string): {
  memories: ReturnType<typeof listAccountMemories>;
  procedures: LearnedProcedureDto[];
  lessons: ExecutionLessonDto[];
} {
  const memories = listAccountMemories(db, accountId);
  const procedures: LearnedProcedureDto[] = [];
  const lessons: ExecutionLessonDto[] = [];

  if (safeTableExists(db, 'learned_procedures')) {
    const rows = db
      .prepare(
        `SELECT id, slug, trigger_phrase, summary_ar, steps_json, success_count, fail_count, avg_duration_ms, last_used_at
         FROM learned_procedures
         WHERE account_id = ?
         ORDER BY success_count DESC, last_used_at DESC
         LIMIT 25`
      )
      .all(accountId) as Array<{
      id: string;
      slug: string;
      trigger_phrase: string;
      summary_ar: string;
      steps_json: string;
      success_count: number;
      fail_count: number;
      avg_duration_ms: number;
      last_used_at: string;
    }>;
    for (const r of rows) {
      let steps: Array<{ tool: string; args?: Record<string, unknown> }> = [];
      try {
        steps = JSON.parse(r.steps_json || '[]') as Array<{ tool: string; args?: Record<string, unknown> }>;
      } catch {
        // ignore
      }
      procedures.push({
        id: r.id,
        slug: r.slug,
        triggerPhrase: r.trigger_phrase,
        summaryAr: r.summary_ar,
        steps,
        successCount: r.success_count,
        failCount: r.fail_count,
        avgDurationMs: r.avg_duration_ms,
        lastUsedAt: r.last_used_at,
      });
    }
  }

  if (safeTableExists(db, 'execution_lessons')) {
    const rows = db
      .prepare(
        `SELECT id, tool_name, context_key, lesson_ar, hit_count, updated_at
         FROM execution_lessons
         WHERE account_id = ?
         ORDER BY updated_at DESC
         LIMIT 15`
      )
      .all(accountId) as Array<{
      id: string;
      tool_name: string;
      context_key: string;
      lesson_ar: string;
      hit_count: number;
      updated_at: string;
    }>;
    for (const r of rows) {
      lessons.push({
        id: r.id,
        toolName: r.tool_name,
        contextKey: r.context_key,
        lessonAr: r.lesson_ar,
        hitCount: r.hit_count,
        updatedAt: r.updated_at,
      });
    }
  }

  return { memories, procedures, lessons };
}

/**
 * Formats personal memories + proven learned PC procedures + past execution lessons
 * into a crisp, high-signal Arabic system prompt block so Jisr gets smarter every single turn!
 */
export function formatLearningContextForPrompt(db: Db, accountId: string): string {
  if (!accountId) return '';
  const blocks: string[] = [];

  const memBlock = formatMemoriesForSystemPrompt(db, accountId);
  if (memBlock) blocks.push(memBlock.trim());

  if (safeTableExists(db, 'learned_procedures')) {
    const procs = db
      .prepare(
        `SELECT trigger_phrase, summary_ar, steps_json, success_count
         FROM learned_procedures
         WHERE account_id = ?
         ORDER BY success_count DESC, last_used_at DESC
         LIMIT 10`
      )
      .all(accountId) as Array<{
      trigger_phrase: string;
      summary_ar: string;
      steps_json: string;
      success_count: number;
    }>;
    if (procs.length > 0) {
      const lines = procs.map(
        (p) => `- «${p.trigger_phrase}» (نجح ${p.success_count}×): ${p.summary_ar} | خطوات: ${p.steps_json.slice(0, 180)}`
      );
      blocks.push(`مهارات وإجراءات ناجحة تعلّمتها من استخدامك السابق (استفد منها لتنفيذ أسرع وأدق):\n${lines.join('\n')}`);
    }
  }

  if (safeTableExists(db, 'execution_lessons')) {
    const lessons = db
      .prepare(
        `SELECT lesson_ar
         FROM execution_lessons
         WHERE account_id = ?
         ORDER BY updated_at DESC
         LIMIT 8`
      )
      .all(accountId) as Array<{ lesson_ar: string }>;
    if (lessons.length > 0) {
      blocks.push(`دروس تنفيذية سابقة (تجنّب تكرار هذه الأخطاء واستخدم الحل الأنجح مباشرة):\n${lessons.map((l) => `- ${l.lesson_ar}`).join('\n')}`);
    }
  }

  return blocks.length > 0 ? `\n${blocks.join('\n\n')}` : '';
}
