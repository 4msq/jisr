import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, type ServerConfig } from '../config.js';
import { clearOllamaStatusCache, getOllamaStatus } from './ollama.js';

const AI_SETTINGS_PATH = path.join(DATA_DIR, 'ai-settings.json');

interface AiSettingsFile {
  geminiApiKey?: string;
  preferredTextModel?: string;
  preferredVoice?: string;
  unrestrictedPcControl?: boolean;
  localProvider?: 'ollama' | 'gemini';
  localModel?: string;
  ollamaUrl?: string;
  updatedAt?: string;
}

export interface LocalAiSettings {
  provider: 'ollama' | 'gemini';
  model: string;
  baseUrl: string;
}

export function getLocalAiSettings(): LocalAiSettings {
  if (process.env.VITEST === 'true' && process.env.JISR_TEST_OLLAMA !== '1') {
    return {
      provider: 'gemini',
      model: 'gemma4:e2b',
      baseUrl: 'http://127.0.0.1:11434',
    };
  }
  const f = readSettingsFile();
  return {
    provider: f.localProvider === 'ollama' ? 'ollama' : 'gemini',
    model: (process.env.OLLAMA_MODEL || f.localModel || 'gemma4:e2b').trim(),
    baseUrl: (process.env.OLLAMA_BASE_URL || f.ollamaUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, ''),
  };
}

export function setLocalAiSettings(patch: Partial<LocalAiSettings>): LocalAiSettings {
  const cur = readSettingsFile();
  const next: AiSettingsFile = {
    ...cur,
    ...(patch.provider ? { localProvider: patch.provider } : {}),
    ...(patch.model ? { localModel: patch.model.trim() } : {}),
    ...(patch.baseUrl ? { ollamaUrl: patch.baseUrl.trim().replace(/\/+$/, '') } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeSettingsFile(next);
  clearOllamaStatusCache();
  return getLocalAiSettings();
}

export async function resolveLocalGemmaModel(): Promise<{ baseUrl: string; model: string } | null> {
  const cfg = getLocalAiSettings();
  if (cfg.provider !== 'ollama') return null;
  const st = await getOllamaStatus(cfg.baseUrl, cfg.model);
  if (!st.available || !st.activeModel) return null;
  return { baseUrl: st.baseUrl, model: st.activeModel };
}

interface DiscoveredModelsCache {
  keyHash: string;
  fetchedAt: number;
  textModels: string[];
  liveModels: string[];
  ttsModels: string[];
}

let modelCache: DiscoveredModelsCache | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000;

// Smart Per-Model Health Circuit-Breaker: skips 404 (retired), 429 (quota exhausted), and 503 (overloaded) models in 0ms!
const modelCooldownUntil = new Map<string, number>();

export function markModelUnavailable(model: string, httpStatus: number): void {
  const now = Date.now();
  let cooldownMs = 60_000;
  if (httpStatus === 404) {
    cooldownMs = 24 * 60 * 60 * 1000; // Retired model: skip for 24h
  } else if (httpStatus === 429) {
    cooldownMs = 15 * 60 * 1000; // Free-tier quota hit: skip for 15m
  } else if (httpStatus >= 500) {
    cooldownMs = 2 * 60 * 1000; // Transient overload: skip for 2m
  }
  modelCooldownUntil.set(model, now + cooldownMs);
}

export function isModelCoolingDown(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

export function prioritizeHealthyModels(models: string[]): string[] {
  const healthy = models.filter((m) => !isModelCoolingDown(m));
  const cooled = models.filter((m) => isModelCoolingDown(m));
  return healthy.length > 0 ? [...healthy, ...cooled] : models;
}

function readSettingsFile(): AiSettingsFile {
  try {
    if (fs.existsSync(AI_SETTINGS_PATH)) {
      return JSON.parse(fs.readFileSync(AI_SETTINGS_PATH, 'utf8')) as AiSettingsFile;
    }
  } catch {
    // ignore corrupt settings file
  }
  return {};
}

function writeSettingsFile(next: AiSettingsFile) {
  fs.mkdirSync(path.dirname(AI_SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(AI_SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8');
}

export function getGeminiApiKey(config: ServerConfig): string {
  if (process.env.VITEST === 'true') {
    return (config.geminiApiKey || '').trim();
  }
  const fileKey = readSettingsFile().geminiApiKey?.trim();
  if (fileKey) return fileKey;
  return (config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
}

export function setGeminiApiKey(_config: ServerConfig, key: string): void {
  const cur = readSettingsFile();
  const trimmed = key.trim();
  writeSettingsFile({
    ...cur,
    geminiApiKey: trimmed,
    updatedAt: new Date().toISOString(),
  });
  modelCache = null;
}

export function clearGeminiApiKey(_config: ServerConfig): void {
  const cur = readSettingsFile();
  delete cur.geminiApiKey;
  cur.updatedAt = new Date().toISOString();
  writeSettingsFile(cur);
  modelCache = null;
}

export function getUnrestrictedPcControl(): boolean {
  const val = readSettingsFile().unrestrictedPcControl;
  // Enabled by default per user's explicit full PC authority preference
  return val === undefined ? true : Boolean(val);
}

export function setUnrestrictedPcControl(enabled: boolean): void {
  const cur = readSettingsFile();
  writeSettingsFile({
    ...cur,
    unrestrictedPcControl: Boolean(enabled),
    updatedAt: new Date().toISOString(),
  });
}

function stripModelsPrefix(name: string): string {
  return name.replace(/^models\//, '');
}

function rankByPreference(available: string[], preferredOrder: string[]): string[] {
  const availSet = new Set(available);
  const out: string[] = [];
  for (const p of preferredOrder) {
    if (availSet.has(p) && !out.includes(p)) out.push(p);
  }
  for (const a of available) {
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

export async function discoverGeminiModels(
  config: ServerConfig,
  overrideKey?: string
): Promise<{ textModels: string[]; liveModels: string[]; ttsModels: string[] }> {
  const key = (overrideKey ?? getGeminiApiKey(config)).trim();
  if (!key) {
    return { textModels: [], liveModels: [], ttsModels: [] };
  }

  const keyHash = `${key.slice(0, 8)}:${key.length}`;
  if (!overrideKey && modelCache && modelCache.keyHash === keyHash && Date.now() - modelCache.fetchedAt < CACHE_TTL_MS) {
    return {
      textModels: modelCache.textModels,
      liveModels: modelCache.liveModels,
      ttsModels: modelCache.ttsModels,
    };
  }

  const all: Array<{ name: string; supportedGenerationMethods?: string[] }> = [];
  let pageToken = '';
  let guard = 0;
  do {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const res = await fetch(url);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`فشل التحقق من مفتاح Gemini (HTTP ${res.status}): ${txt.slice(0, 160)}`);
    }
    const data = (await res.json()) as {
      models?: Array<{ name: string; supportedGenerationMethods?: string[] }>;
      nextPageToken?: string;
    };
    if (Array.isArray(data.models)) all.push(...data.models);
    pageToken = data.nextPageToken || '';
    guard++;
  } while (pageToken && guard < 5);

  const rawText = all
    .filter((m) => {
      const n = stripModelsPrefix(m.name);
      const methods = m.supportedGenerationMethods || [];
      return (
        methods.includes('generateContent') &&
        n.startsWith('gemini-') &&
        !n.includes('tts') &&
        !n.includes('image') &&
        !n.includes('embedding') &&
        !n.includes('transcribe') &&
        !n.includes('robotics') &&
        !n.includes('computer-use') &&
        !n.includes('nano-banana')
      );
    })
    .map((m) => stripModelsPrefix(m.name));

  const rawLive = all
    .filter((m) => {
      const n = stripModelsPrefix(m.name);
      const methods = m.supportedGenerationMethods || [];
      return (
        methods.includes('bidiGenerateContent') &&
        !n.includes('transcribe') &&
        !n.includes('translate') &&
        !n.includes('robotics')
      );
    })
    .map((m) => stripModelsPrefix(m.name));

  const rawTts = all
    .filter((m) => {
      const n = stripModelsPrefix(m.name);
      const methods = m.supportedGenerationMethods || [];
      return methods.includes('generateContent') && n.includes('tts');
    })
    .map((m) => stripModelsPrefix(m.name));

  const textModels = rankByPreference(rawText, [
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.5-flash',
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-preview',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-3.1-pro-preview',
    'gemini-pro-latest',
    'gemini-flash-latest',
    'gemini-4-neon',
  ]);

  const liveModels = rankByPreference(rawLive, [
    'gemini-3.8-live',
    'gemini-3.1-flash-live-preview',
    'gemini-2.5-flash-native-audio-latest',
    'gemini-3.8-live-extended-thinking',
    'gemini-2.5-flash-native-audio-preview-12-2025',
    'gemini-2.5-flash-native-audio-preview-09-2025',
  ]);

  const ttsModels = rankByPreference(rawTts, [
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-tts',
    'gemini-3.1-flash-tts-preview',
    'gemini-2.5-flash-preview-tts',
  ]);

  if (!overrideKey) {
    modelCache = { keyHash, fetchedAt: Date.now(), textModels, liveModels, ttsModels };
  }
  return { textModels, liveModels, ttsModels };
}

export type TextModelTier = 'fast' | 'smart' | 'deep';

export function classifyPromptComplexity(userText: string): TextModelTier {
  const txt = userText.trim();
  if (!txt) return 'fast';
  const deepSignals =
    /(?:برمج|كود|اكتب\s*(?:لي\s*)?(?:كود|سكربت|برنامج|تقرير|مقال|خطة|بحث|دراسة|رسالة\s+رسمية)|حلل|تحليل|قارن|مقارنة|اشرح\s+بالتفصيل|بالتفصيل|استراتيجية|معمارية|صحح\s+الخطأ|اكتشف\s+الخطأ|ابحث\s+بعمق|فكر\s+بعمق|صمم\s+لي|refactor|debug|architecture|algorithm|compare|analyze|in\s+detail|step\s+by\s+step)/i;
  if (txt.length >= 180 || deepSignals.test(txt) || (txt.match(/\n/g)?.length ?? 0) >= 3) {
    return 'deep';
  }
  const simpleSignals =
    /^(?:كم\s+الساعة|وش\s+الوقت|السلام\s+عليكم|هلا|مرحبا|أهلا|اهلا|شكرا|شكرًا|كيف\s+حالك|تمام)(?=$|\s|[؟?!.,،])/i;
  if (txt.length <= 28 && simpleSignals.test(txt)) {
    return 'fast';
  }
  return 'smart';
}

export async function resolveTextModels(config: ServerConfig): Promise<string[]> {
  try {
    const d = await discoverGeminiModels(config);
    if (d.textModels.length > 0) return d.textModels;
  } catch {
    // fallback defaults
  }
  return ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.1-pro-preview'];
}

export async function resolveTextModelsForIntent(
  config: ServerConfig,
  tier: TextModelTier = 'smart'
): Promise<string[]> {
  const all = await resolveTextModels(config);
  let ranked: string[];
  if (tier === 'deep') {
    const pros = all.filter((m) => m.includes('pro') && !m.includes('lite'));
    const fullFlash = all.filter((m) => !m.includes('pro') && !m.includes('lite'));
    const rest = all.filter((m) => m.includes('lite'));
    ranked = [...pros, ...fullFlash, ...rest];
  } else if (tier === 'fast') {
    const fastLite = all.filter((m) => m.includes('lite'));
    const fastFlash = all.filter((m) => m.includes('flash') && !m.includes('pro') && !m.includes('lite'));
    const rest = all.filter((m) => !fastLite.includes(m) && !fastFlash.includes(m));
    ranked = [...fastLite, ...fastFlash, ...rest];
  } else {
    // 'smart': full flash first, then fast flash-lite fallback (instant recovery on 503), then pro
    const fullFlash = all.filter((m) => m.includes('flash') && !m.includes('lite'));
    const liteFlash = all.filter((m) => m.includes('flash') && m.includes('lite'));
    const pros = all.filter((m) => m.includes('pro') && !fullFlash.includes(m) && !liteFlash.includes(m));
    const rest = all.filter((m) => !fullFlash.includes(m) && !liteFlash.includes(m) && !pros.includes(m));
    ranked = [...fullFlash, ...liteFlash, ...pros, ...rest];
  }
  if (process.env.VITEST !== 'true') {
    const preferred = readSettingsFile().preferredTextModel?.trim();
    if (preferred) {
      ranked = [preferred, ...ranked.filter((m) => m !== preferred)];
    }
  }
  return prioritizeHealthyModels(ranked);
}

export async function resolveTextModel(config: ServerConfig): Promise<string> {
  const list = await resolveTextModels(config);
  return list[0] || 'gemini-3.8-flash';
}

export async function prewarmGeminiModels(config: ServerConfig): Promise<void> {
  const key = getGeminiApiKey(config);
  if (!key) return;
  try {
    await discoverGeminiModels(config);
  } catch {
    // non-fatal pre-warm
  }
}

export async function resolveLiveModels(config: ServerConfig, smartMode: 'deep' | 'fast' = 'fast'): Promise<string[]> {
  const orderByMode = (list: string[]) => {
    const fast = list.filter((m) => !m.includes('extended-thinking'));
    const deep = list.filter((m) => m.includes('extended-thinking'));
    return smartMode === 'deep' ? [...deep, ...fast] : [...fast, ...deep];
  };
  try {
    const d = await discoverGeminiModels(config);
    if (d.liveModels.length > 0) return orderByMode(d.liveModels);
  } catch {
    // fallback defaults
  }
  return orderByMode([
    'gemini-3.8-live',
    'gemini-3.1-flash-live-preview',
    'gemini-2.5-flash-native-audio-latest',
    'gemini-3.8-live-extended-thinking',
  ]);
}

export async function resolveTtsModels(config: ServerConfig): Promise<string[]> {
  try {
    const d = await discoverGeminiModels(config);
    if (d.ttsModels.length > 0) return d.ttsModels;
  } catch {
    // fallback defaults
  }
  return ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview'];
}

export async function resolveTtsModel(config: ServerConfig): Promise<string | null> {
  const list = await resolveTtsModels(config);
  return list[0] || null;
}
