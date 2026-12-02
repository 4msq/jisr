import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JarvisSceneDto, JarvisSceneStep, PcQuickCommand } from '@jisr/shared';
import type { Db } from '../db.js';
import type { WsHub } from '../ws/hub.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';
import { upsertGuardSettings } from './guard.js';

interface RawSceneRow {
  id: string;
  account_id: string;
  slug: string;
  name: string;
  icon: string;
  description: string;
  steps_json: string;
  is_builtin: number;
  created_at: string;
  updated_at: string;
}

const BUILTIN_SCENES: Array<{
  slug: string;
  name: string;
  icon: string;
  description: string;
  steps: JarvisSceneStep[];
}> = [
  {
    slug: 'work',
    name: 'وضع الشغل',
    icon: 'briefcase',
    description: 'يفتح VS Code والمتصفح، يضبط الصوت على 35%، ويُظهر لوحة جارفيس',
    steps: [
      { kind: 'launch_app', app: 'code' },
      { kind: 'launch_app', app: 'browser' },
      { kind: 'volume', action: 'set', level: 35 },
      { kind: 'toggle_hud', visible: true },
    ],
  },
  {
    slug: 'gaming',
    name: 'وضع اللعب',
    icon: 'gamepad',
    description: 'يفعّل أعلى أداء في الويندوز، يغلق التطبيقات الخلفية الثقيلة، ويضبط الصوت على 75%',
    steps: [
      { kind: 'run_shell', command: 'powercfg /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c 2>$null; exit 0' },
      { kind: 'process_kill', name: 'OneDrive' },
      { kind: 'process_kill', name: 'Teams' },
      { kind: 'volume', action: 'set', level: 75 },
      { kind: 'launch_app', app: 'discord' },
    ],
  },
  {
    slug: 'away',
    name: 'وضع الخروج والحماية',
    icon: 'shield',
    description: 'يقفل الويندوز فورًا، يطفئ الشاشات، ويفعّل حارس الكاميرا والتنبيه عند أي حركة',
    steps: [
      { kind: 'set_guard', armed: true },
      { kind: 'power', action: 'lock' },
      { kind: 'power', action: 'monitors_off' },
    ],
  },
  {
    slug: 'sleep',
    name: 'وضع النوم',
    icon: 'moon',
    description: 'يخفض الصوت إلى 15%، يطفئ الشاشات، ويجدول إيقاف تشغيل الكمبيوتر بعد 30 دقيقة',
    steps: [
      { kind: 'volume', action: 'set', level: 15 },
      { kind: 'power', action: 'monitors_off' },
      { kind: 'power', action: 'shutdown_30m' },
    ],
  },
];

function rowToSceneDto(r: RawSceneRow): JarvisSceneDto {
  let steps: JarvisSceneStep[] = [];
  try {
    const parsed = JSON.parse(r.steps_json);
    if (Array.isArray(parsed)) steps = parsed as JarvisSceneStep[];
  } catch {
    steps = [];
  }
  return {
    id: r.id,
    accountId: r.account_id,
    slug: r.slug,
    name: r.name,
    icon: r.icon,
    description: r.description,
    steps,
    isBuiltin: r.is_builtin === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function ensureBuiltinScenes(db: Db, accountId: string) {
  if (!accountId) return;
  const nowIso = new Date().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO jarvis_scenes (
      id, account_id, slug, name, icon, description, steps_json, is_builtin, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  );
  for (const s of BUILTIN_SCENES) {
    insert.run(newId(), accountId, s.slug, s.name, s.icon, s.description, JSON.stringify(s.steps), nowIso, nowIso);
  }
}

export function listAccountScenes(db: Db, accountId: string): JarvisSceneDto[] {
  if (!accountId) return [];
  ensureBuiltinScenes(db, accountId);
  const rows = db
    .prepare(
      `SELECT * FROM jarvis_scenes
       WHERE account_id = ?
       ORDER BY is_builtin DESC, updated_at DESC`
    )
    .all(accountId) as unknown as RawSceneRow[];
  return rows.map(rowToSceneDto);
}

const SCENE_ALIASES: Record<string, string> = {
  شغل: 'work',
  الشغل: 'work',
  عمل: 'work',
  العمل: 'work',
  تركيز: 'work',
  التركيز: 'work',
  دراسة: 'work',
  الدراسة: 'work',
  work: 'work',
  focus: 'work',
  لعب: 'gaming',
  اللعب: 'gaming',
  الالعاب: 'gaming',
  الألعاب: 'gaming',
  ألعاب: 'gaming',
  قيمنق: 'gaming',
  gaming: 'gaming',
  game: 'gaming',
  خروج: 'away',
  الخروج: 'away',
  حماية: 'away',
  الحماية: 'away',
  مغادرة: 'away',
  طالع: 'away',
  away: 'away',
  guard: 'away',
  نوم: 'sleep',
  النوم: 'sleep',
  بنام: 'sleep',
  راحة: 'sleep',
  sleep: 'sleep',
  night: 'sleep',
};

export function findSceneByQuery(db: Db, accountId: string, query: string): JarvisSceneDto | null {
  const scenes = listAccountScenes(db, accountId);
  const q = query
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/^وضع\s+/i, '')
    .trim()
    .toLowerCase();
  if (!q) return null;

  // 1. Exact ID or slug
  const exact = scenes.find((s) => s.id === query || s.slug.toLowerCase() === q || s.name.toLowerCase() === query.trim().toLowerCase());
  if (exact) return exact;

  // 2. Alias table
  for (const [alias, slug] of Object.entries(SCENE_ALIASES)) {
    if (q === alias || q.includes(alias)) {
      const hit = scenes.find((s) => s.slug === slug);
      if (hit) return hit;
    }
  }

  // 3. Partial Arabic/English name match
  return scenes.find((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)) ?? null;
}

export async function executeJarvisScene(
  ctx: { db: Db; hub: WsHub; accountId: string; directDesktopId?: string },
  scene: JarvisSceneDto
): Promise<{
  ok: boolean;
  sceneName: string;
  slug: string;
  stepsTotal: number;
  stepsSucceeded: number;
  details: Array<{ kind: string; ok: boolean; note?: string }>;
}> {
  const sendCmd = async (cmd: PcQuickCommand, timeoutMs = 12_000) => {
    if (ctx.directDesktopId) {
      return ctx.hub.executePcCommandOnDesktop(ctx.directDesktopId, ctx.directDesktopId, cmd, timeoutMs);
    }
    return ctx.hub.executePcCommandForAccount(ctx.accountId, cmd, timeoutMs);
  };

  const details: Array<{ kind: string; ok: boolean; note?: string }> = [];
  let stepsSucceeded = 0;

  for (const step of scene.steps) {
    try {
      if (step.kind === 'launch_app') {
        const res = await sendCmd({ kind: 'launch_app', app: step.app });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: res.ok ? step.app : res.error });
      } else if (step.kind === 'open_url') {
        const res = await sendCmd({ kind: 'open_url', url: step.url });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: res.ok ? step.url : res.error });
      } else if (step.kind === 'process_kill') {
        const res = await sendCmd({ kind: 'process_kill', name: step.name });
        // Closing a background app that wasn't running is fine in a scene
        stepsSucceeded++;
        details.push({ kind: step.kind, ok: true, note: res.ok ? `أُغلق ${step.name}` : `${step.name} غير مفتوح` });
      } else if (step.kind === 'volume') {
        const res = await sendCmd({ kind: 'volume', action: step.action, level: step.level });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: step.level !== undefined ? `${step.level}%` : step.action });
      } else if (step.kind === 'power') {
        const res = await sendCmd({ kind: 'power', action: step.action });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: step.action });
      } else if (step.kind === 'run_shell') {
        const res = await sendCmd({ kind: 'run_shell', shell: 'powershell', command: step.command, timeoutMs: 12_000 });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: res.error });
      } else if (step.kind === 'set_guard') {
        const settings = upsertGuardSettings(ctx.db, ctx.accountId, { armed: step.armed });
        ctx.hub.sendToAccountAllDevices(ctx.accountId, { type: 'guard.updated', settings });
        await sendCmd({
          kind: 'set_guard_state',
          armed: settings.armed,
          captureOnActivity: settings.captureOnActivity,
        }).catch(() => {});
        stepsSucceeded++;
        details.push({ kind: step.kind, ok: true, note: step.armed ? 'تم تفعيل الحماية' : 'تم إيقاف الحماية' });
      } else if (step.kind === 'toggle_hud') {
        const res = await sendCmd({ kind: 'toggle_jarvis_hud', visible: step.visible });
        if (res.ok) stepsSucceeded++;
        details.push({ kind: step.kind, ok: res.ok, note: step.visible ? 'إظهار لوحة جارفيس' : 'إخفاء لوحة جارفيس' });
      }
    } catch (err) {
      details.push({ kind: step.kind, ok: false, note: err instanceof Error ? err.message : 'خطأ' });
    }
  }

  return {
    ok: stepsSucceeded > 0,
    sceneName: scene.name,
    slug: scene.slug,
    stepsTotal: scene.steps.length,
    stepsSucceeded,
    details,
  };
}

const stepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('launch_app'), app: z.string().min(1).max(200) }),
  z.object({ kind: z.literal('open_url'), url: z.string().min(4).max(1000) }),
  z.object({ kind: z.literal('process_kill'), name: z.string().min(1).max(120) }),
  z.object({ kind: z.literal('volume'), action: z.enum(['set', 'mute', 'unmute']), level: z.number().int().min(0).max(100).optional() }),
  z.object({
    kind: z.literal('power'),
    action: z.enum(['lock', 'monitors_off', 'sleep', 'shutdown_30m', 'shutdown_60m', 'cancel_shutdown']),
  }),
  z.object({ kind: z.literal('run_shell'), command: z.string().min(1).max(1000) }),
  z.object({ kind: z.literal('set_guard'), armed: z.boolean() }),
  z.object({ kind: z.literal('toggle_hud'), visible: z.boolean() }),
]);

const saveSceneSchema = z.object({
  slug: z.string().min(1).max(60).optional(),
  name: z.string().min(2).max(80),
  icon: z.string().max(40).default('sparkles'),
  description: z.string().max(240).default(''),
  steps: z.array(stepSchema).min(1).max(15),
});

export function saveAccountScene(
  db: Db,
  accountId: string,
  input: { slug?: string; name: string; icon?: string; description?: string; steps: JarvisSceneStep[] }
): JarvisSceneDto {
  const slug = (input.slug || input.name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50) || `scene_${Date.now()}`;
  const nowIso = new Date().toISOString();

  const existing = db
    .prepare('SELECT id, is_builtin, created_at FROM jarvis_scenes WHERE account_id = ? AND slug = ?')
    .get(accountId, slug) as { id: string; is_builtin: number; created_at: string } | undefined;

  const id = existing?.id ?? newId();
  const createdAt = existing?.created_at ?? nowIso;
  const isBuiltin = existing?.is_builtin ?? 0;

  db.prepare(
    `INSERT INTO jarvis_scenes (id, account_id, slug, name, icon, description, steps_json, is_builtin, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, slug) DO UPDATE SET
       name = excluded.name,
       icon = excluded.icon,
       description = excluded.description,
       steps_json = excluded.steps_json,
       updated_at = excluded.updated_at`
  ).run(
    id,
    accountId,
    slug,
    input.name.trim(),
    input.icon || 'sparkles',
    input.description || '',
    JSON.stringify(input.steps),
    isBuiltin,
    createdAt,
    nowIso
  );

  return {
    id,
    accountId,
    slug,
    name: input.name.trim(),
    icon: input.icon || 'sparkles',
    description: input.description || '',
    steps: input.steps,
    isBuiltin: isBuiltin === 1,
    createdAt,
    updatedAt: nowIso,
  };
}

export function registerSceneRoutes(app: FastifyInstance, db: Db, hub: WsHub) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/scenes', { preHandler: requireAccount }, async (req) => {
    return { items: listAccountScenes(db, req.device!.accountId!) };
  });

  app.post('/api/scenes', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = saveSceneSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات الوضع الذكي غير صالحة' });
    }
    const item = saveAccountScene(db, req.device!.accountId!, parsed.data);
    return { ok: true, item };
  });

  app.post('/api/scenes/:idOrSlug/run', { preHandler: requireAccount }, async (req, reply) => {
    const { idOrSlug } = req.params as { idOrSlug: string };
    const accountId = req.device!.accountId!;
    const scene = findSceneByQuery(db, accountId, idOrSlug);
    if (!scene) {
      return reply.code(404).send({ error: 'الوضع المطلوب غير موجود' });
    }
    const result = await executeJarvisScene({ db, hub, accountId }, scene);
    return result;
  });

  app.delete('/api/scenes/:id', { preHandler: requireAccount }, async (req) => {
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM jarvis_scenes WHERE account_id = ? AND id = ? AND is_builtin = 0').run(
      req.device!.accountId!,
      id
    );
    return { ok: true };
  });
}
