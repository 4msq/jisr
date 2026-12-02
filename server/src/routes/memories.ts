import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AssistantMemoryCategory, AssistantMemoryDto } from '@jisr/shared';
import type { Db } from '../db.js';
import { makeAuthPreHandler } from '../auth.js';
import { newId } from '../crypto.js';

interface RawMemoryRow {
  id: string;
  account_id: string;
  category: AssistantMemoryCategory;
  key_slug: string;
  content: string;
  created_at: string;
  updated_at: string;
}

const VALID_CATEGORIES = new Set<AssistantMemoryCategory>([
  'preference',
  'project',
  'folder',
  'person',
  'routine',
  'general',
]);

function normalizeCategory(raw?: string): AssistantMemoryCategory {
  if (raw && VALID_CATEGORIES.has(raw as AssistantMemoryCategory)) {
    return raw as AssistantMemoryCategory;
  }
  return 'general';
}

function makeKeySlug(rawKey: string | undefined, content: string): string {
  const base = (rawKey || content)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 64);
  return base || `mem_${Date.now()}`;
}

function rowToMemoryDto(r: RawMemoryRow): AssistantMemoryDto {
  return {
    id: r.id,
    accountId: r.account_id,
    category: normalizeCategory(r.category),
    keySlug: r.key_slug,
    content: r.content,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listAccountMemories(db: Db, accountId: string, limit = 40): AssistantMemoryDto[] {
  if (!accountId) return [];
  try {
    const rows = db
      .prepare(
        `SELECT * FROM assistant_memories
         WHERE account_id = ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(accountId, Math.max(1, Math.min(100, limit))) as unknown as RawMemoryRow[];
    return rows.map(rowToMemoryDto);
  } catch {
    return [];
  }
}

export function upsertAccountMemory(
  db: Db,
  accountId: string,
  input: { content: string; category?: string; key?: string }
): AssistantMemoryDto {
  const content = input.content.trim().slice(0, 600);
  const category = normalizeCategory(input.category);
  const keySlug = makeKeySlug(input.key, content);
  const nowIso = new Date().toISOString();

  const existing = db
    .prepare('SELECT id, created_at FROM assistant_memories WHERE account_id = ? AND key_slug = ?')
    .get(accountId, keySlug) as { id: string; created_at: string } | undefined;

  const id = existing?.id ?? newId();
  const createdAt = existing?.created_at ?? nowIso;

  db.prepare(
    `INSERT INTO assistant_memories (id, account_id, category, key_slug, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, key_slug) DO UPDATE SET
       category = excluded.category,
       content = excluded.content,
       updated_at = excluded.updated_at`
  ).run(id, accountId, category, keySlug, content, createdAt, nowIso);

  return {
    id,
    accountId,
    category,
    keySlug,
    content,
    createdAt,
    updatedAt: nowIso,
  };
}

export function deleteAccountMemory(db: Db, accountId: string, idOrQuery: string): { deleted: number } {
  const needle = idOrQuery.trim();
  if (!needle) return { deleted: 0 };

  const byId = db
    .prepare('DELETE FROM assistant_memories WHERE account_id = ? AND (id = ? OR key_slug = ?)')
    .run(accountId, needle, needle);
  if (Number(byId.changes) > 0) {
    return { deleted: Number(byId.changes) };
  }

  const like = `%${needle}%`;
  const byContent = db
    .prepare('DELETE FROM assistant_memories WHERE account_id = ? AND (content LIKE ? OR key_slug LIKE ?)')
    .run(accountId, like, like);
  return { deleted: Number(byContent.changes) };
}

export function formatMemoriesForSystemPrompt(db: Db, accountId: string): string {
  const items = listAccountMemories(db, accountId, 25);
  if (items.length === 0) return '';
  const lines = items.map((m) => `- [${m.category}] ${m.content}`);
  return [
    '',
    'الذاكرة الشخصية الدائمة للمستخدم (استفد منها تلقائيًا دون أن تطلب منه إعادة التوضيح):',
    ...lines,
  ].join('\n');
}

const createMemorySchema = z.object({
  content: z.string().min(2).max(600),
  category: z.enum(['preference', 'project', 'folder', 'person', 'routine', 'general']).optional(),
  key: z.string().max(80).optional(),
});

export function registerMemoryRoutes(app: FastifyInstance, db: Db) {
  const requireAccount = makeAuthPreHandler(db, true);

  app.get('/api/memories', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    return { items: listAccountMemories(db, accountId, 50) };
  });

  app.post('/api/memories', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = createMemorySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'محتوى الذاكرة غير صالح' });
    }
    const item = upsertAccountMemory(db, req.device!.accountId!, parsed.data);
    return { ok: true, item };
  });

  app.delete('/api/memories/:id', { preHandler: requireAccount }, async (req) => {
    const { id } = req.params as { id: string };
    const res = deleteAccountMemory(db, req.device!.accountId!, id);
    return { ok: true, deleted: res.deleted };
  });
}
