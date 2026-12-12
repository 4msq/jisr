import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type LocalAiPhase =
  | 'not_installed'
  | 'service_stopped'
  | 'model_missing'
  | 'installing_ollama'
  | 'starting_service'
  | 'pulling_model'
  | 'connecting'
  | 'ready'
  | 'error';

export interface LocalAiStatus {
  phase: LocalAiPhase;
  ollamaInstalled: boolean;
  serviceRunning: boolean;
  connectedToJisr: boolean;
  baseUrl: string;
  activeModel: string | null;
  models: string[];
  percent?: number;
  message: string;
  checkedAt: string;
}

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_GEMMA4_MODEL = 'gemma4:e2b';
const OLLAMA_SETUP_URL = 'https://ollama.com/download/OllamaSetup.exe';

export function findOllamaExe(): string | null {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
    'C:\\Program Files\\Ollama\\ollama.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function fetchOllamaModels(baseUrl = DEFAULT_OLLAMA_URL): Promise<{ running: boolean; models: string[] }> {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1800);
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/tags`, { signal: ac.signal });
    } finally {
      clearTimeout(t);
    }
    if (!res.ok) return { running: false, models: [] };
    const body = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const models = (body.models || [])
      .map((m) => (m.name || m.model || '').trim())
      .filter(Boolean);
    return { running: true, models };
  } catch {
    return { running: false, models: [] };
  }
}

export async function detectLocalAiStatus(
  serverBaseUrl = 'http://127.0.0.1:3456',
  preferredModel = DEFAULT_GEMMA4_MODEL
): Promise<LocalAiStatus> {
  const checkedAt = new Date().toISOString();
  const exe = findOllamaExe();
  const { running, models } = await fetchOllamaModels(DEFAULT_OLLAMA_URL);

  if (!exe && !running) {
    return {
      phase: 'not_installed',
      ollamaInstalled: false,
      serviceRunning: false,
      connectedToJisr: false,
      baseUrl: DEFAULT_OLLAMA_URL,
      activeModel: null,
      models: [],
      message: 'Gemma 4 المحلي (Ollama) غير مثبّت بعد — اضغط الزر للتثبيت والربط تلقائيًا.',
      checkedAt,
    };
  }

  if (!running) {
    return {
      phase: 'service_stopped',
      ollamaInstalled: true,
      serviceRunning: false,
      connectedToJisr: false,
      baseUrl: DEFAULT_OLLAMA_URL,
      activeModel: null,
      models: [],
      message: 'Ollama مثبّت لكنه متوقف حاليًا — اضغط للتشغيل والربط المباشر.',
      checkedAt,
    };
  }

  const gemmaModels = models.filter((m) => m.toLowerCase().startsWith('gemma4'));
  const activeModel =
    models.find((m) => m === preferredModel) ||
    gemmaModels[0] ||
    null;

  if (!activeModel) {
    return {
      phase: 'model_missing',
      ollamaInstalled: true,
      serviceRunning: true,
      connectedToJisr: false,
      baseUrl: DEFAULT_OLLAMA_URL,
      activeModel: null,
      models,
      message: 'Ollama يعمل لكن نموذج Gemma 4 غير محمّل بعد — اضغط لتحميله وربطه تلقائيًا.',
      checkedAt,
    };
  }

  // Check if Jisr server is currently connected to local Ollama
  let connectedToJisr = false;
  try {
    const res = await fetch(`${serverBaseUrl.replace(/\/+$/, '')}/api/ai/local/status`);
    if (res.ok) {
      const st = (await res.json()) as { provider?: string; available?: boolean };
      connectedToJisr = st.provider === 'ollama' && Boolean(st.available);
    }
  } catch {
    // ignore
  }

  return {
    phase: 'ready',
    ollamaInstalled: true,
    serviceRunning: true,
    connectedToJisr,
    baseUrl: DEFAULT_OLLAMA_URL,
    activeModel,
    models: gemmaModels.length > 0 ? gemmaModels : models,
    message: connectedToJisr
      ? `متصل ومربوط مباشرة بـ جسر (${activeModel} · 100% محلي)`
      : `نموذج ${activeModel} جاهز محليًا — اضغط «ربط مباشر بـ جسر» لتفعيله.`,
    checkedAt,
  };
}

async function ensureOllamaInstalled(onProgress: (patch: Partial<LocalAiStatus>) => void): Promise<string> {
  const existing = findOllamaExe();
  if (existing) return existing;

  onProgress({
    phase: 'installing_ollama',
    percent: 5,
    message: 'جارٍ تثبيت محرك Ollama الرسمي تلقائيًا…',
  });

  // Try silent winget first
  try {
    await execFileAsync(
      'winget',
      [
        'install',
        '--id',
        'Ollama.Ollama',
        '-e',
        '--silent',
        '--accept-package-agreements',
        '--accept-source-agreements',
      ],
      { timeout: 240_000, windowsHide: true }
    );
    const afterWinget = findOllamaExe();
    if (afterWinget) return afterWinget;
  } catch {
    // Fallback to direct official OllamaSetup.exe download
  }

  onProgress({
    phase: 'installing_ollama',
    percent: 15,
    message: 'جارٍ تنزيل مثبّت Ollama الرسمي من ollama.com…',
  });
  const dest = path.join(os.tmpdir(), 'OllamaSetup.exe');
  const res = await fetch(OLLAMA_SETUP_URL, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`تعذّر تنزيل مثبّت Ollama (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);

  onProgress({
    phase: 'installing_ollama',
    percent: 30,
    message: 'جارٍ تشغيل مثبّت Ollama الصامت…',
  });
  await execFileAsync(dest, ['/VERYSILENT', '/NORESTART'], { timeout: 240_000, windowsHide: true });

  const installed = findOllamaExe();
  if (!installed) {
    throw new Error('اكتمل التثبيت لكن تعذّر العثور على ollama.exe');
  }
  return installed;
}

async function ensureOllamaServiceRunning(
  exePath: string,
  onProgress: (patch: Partial<LocalAiStatus>) => void
): Promise<void> {
  const cur = await fetchOllamaModels(DEFAULT_OLLAMA_URL);
  if (cur.running) return;

  onProgress({
    phase: 'starting_service',
    message: 'جارٍ تشغيل خدمة Ollama المحلية…',
  });

  const child = spawn(exePath, ['serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800));
    const check = await fetchOllamaModels(DEFAULT_OLLAMA_URL);
    if (check.running) return;
  }
  throw new Error('تعذّر تشغيل خدمة Ollama على المنفذ 11434');
}

async function pullOllamaModelWithProgress(
  model: string,
  onProgress: (patch: Partial<LocalAiStatus>) => void
): Promise<void> {
  onProgress({
    phase: 'pulling_model',
    percent: 0,
    message: `جارٍ تحميل نموذج ${model} محليًا…`,
  });

  const res = await fetch(`${DEFAULT_OLLAMA_URL}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true }),
  });

  if (!res.ok || !res.body) {
    const txt = await res.text().catch(() => '');
    throw new Error(`فشل تحميل النموذج ${model} (HTTP ${res.status}): ${txt.slice(0, 140)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const ev = JSON.parse(trimmed) as {
          status?: string;
          completed?: number;
          total?: number;
          error?: string;
        };
        if (ev.error) {
          throw new Error(ev.error);
        }
        if (typeof ev.completed === 'number' && typeof ev.total === 'number' && ev.total > 0) {
          const pct = Math.min(99, Math.round((ev.completed / ev.total) * 100));
          onProgress({
            phase: 'pulling_model',
            percent: pct,
            message: `جارٍ تحميل ${model} محليًا… ${pct}%`,
          });
        } else if (ev.status) {
          onProgress({
            phase: 'pulling_model',
            message: `جارٍ تجهيز ${model}: ${ev.status}`,
          });
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && !parseErr.message.includes('JSON')) {
          throw parseErr;
        }
      }
    }
  }
}

export async function connectLocalAiToJisrServer(
  serverBaseUrl: string,
  provider: 'ollama' | 'gemini',
  model = DEFAULT_GEMMA4_MODEL
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${serverBaseUrl.replace(/\/+$/, '')}/api/ai/local/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        model,
        baseUrl: DEFAULT_OLLAMA_URL,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'تعذّر الاتصال بخادم جسر المحلي' };
  }
}

export async function installAndConnectGemma4(
  serverBaseUrl: string,
  model = DEFAULT_GEMMA4_MODEL,
  onUpdate?: (st: LocalAiStatus) => void
): Promise<LocalAiStatus> {
  let current = await detectLocalAiStatus(serverBaseUrl, model);
  const emit = (patch: Partial<LocalAiStatus>) => {
    current = { ...current, ...patch, checkedAt: new Date().toISOString() };
    onUpdate?.(current);
  };

  try {
    const exePath = await ensureOllamaInstalled(emit);
    await ensureOllamaServiceRunning(exePath, emit);

    const { models } = await fetchOllamaModels(DEFAULT_OLLAMA_URL);
    const alreadyHasModel = models.some((m) => m === model || m === `${model}:latest`);
    if (!alreadyHasModel) {
      await pullOllamaModelWithProgress(model, emit);
    }

    emit({
      phase: 'connecting',
      percent: 100,
      message: `جارٍ ربط ${model} مباشرة مع خادم جسر…`,
    });

    const linkRes = await connectLocalAiToJisrServer(serverBaseUrl, 'ollama', model);
    if (!linkRes.ok) {
      throw new Error(linkRes.error || 'تعذّر الربط المباشر بخادم جسر');
    }

    const finalStatus = await detectLocalAiStatus(serverBaseUrl, model);
    onUpdate?.(finalStatus);
    return finalStatus;
  } catch (err) {
    const failed: LocalAiStatus = {
      ...current,
      phase: 'error',
      message: err instanceof Error ? err.message : 'حدث خطأ أثناء تثبيت أو ربط Gemma 4',
      checkedAt: new Date().toISOString(),
    };
    onUpdate?.(failed);
    return failed;
  }
}
