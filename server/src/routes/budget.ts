import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { DateTime } from 'luxon';
import { z } from 'zod';
import {
  analyzeUnnecessarySpendLocal,
  computeSmartBudgetSummary,
  formatBudgetDeductionNotice,
  formatBudgetIncomingTransferNotice,
  parsePaymentPayload,
  round2,
  type BudgetConfigDto,
  type BudgetExpenseDto,
  type BudgetObligationDto,
  type BudgetSummaryDto,
  type BudgetWalletDto,
  type ExpenseNecessity,
  type PaymentIngestSource,
  type UnnecessarySpendAnalysisDto,
  type WalletKind,
} from '@jisr/shared';
import type { Db } from '../db.js';
import type { ServerConfig } from '../config.js';
import type { WsHub } from '../ws/hub.js';
import type { PushService } from '../push.js';
import { authenticateToken, makeAuthPreHandler } from '../auth.js';
import { hashToken, newId } from '../crypto.js';
import { sendBarkInstantMessage } from '../calls/freeCallProvider.js';
import {
  getGeminiApiKey,
  markModelUnavailable,
  prioritizeHealthyModels,
  resolveTextModelsForIntent,
} from '../assistant/aiConfig.js';

interface RawConfigRow {
  account_id: string;
  monthly_salary: number;
  currency: string;
  cycle_start_day: number;
  budget_mode?: 'wallets' | 'salary';
  apply_thirds_to_wallets?: number;
  updated_at: string;
}

interface RawWalletRow {
  id: string;
  account_id: string;
  name: string;
  kind: WalletKind;
  balance: number;
  color: string;
  icon: string;
  is_default: number;
  created_at: string;
  updated_at: string;
}

interface RawObligationRow {
  id: string;
  account_id: string;
  title: string;
  amount: number;
  category: string;
  wallet_id: string | null;
  active: number;
  created_at: string;
}

interface RawExpenseRow {
  id: string;
  account_id: string;
  wallet_id: string | null;
  title: string;
  amount: number;
  category: string;
  necessity: ExpenseNecessity;
  date_iso: string;
  notes: string;
  ai_flag: number;
  ai_reason: string | null;
  created_at: string;
}

const DEFAULT_WALLETS: Array<{ name: string; kind: WalletKind; color: string; icon: string; isDefault: boolean }> = [
  { name: 'البنك الأهلي (SNB)', kind: 'bank', color: '#059669', icon: 'landmark', isDefault: true },
  { name: 'برق (Barq)', kind: 'digital', color: '#0ea5e9', icon: 'smartphone', isDefault: false },
];

export function ensureDefaultBudgetData(db: Db, accountId: string, nowIso = new Date().toISOString()) {
  const cfg = db.prepare('SELECT account_id FROM budget_configs WHERE account_id = ?').get(accountId);
  if (!cfg) {
    db.prepare(
      'INSERT INTO budget_configs (account_id, monthly_salary, currency, cycle_start_day, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(accountId, 0, 'ر.س', 1, nowIso);
  }

  const walletCount = db
    .prepare('SELECT COUNT(*) as c FROM budget_wallets WHERE account_id = ?')
    .get(accountId) as { c: number };
  if (!walletCount || walletCount.c === 0) {
    const stmt = db.prepare(
      'INSERT INTO budget_wallets (id, account_id, name, kind, balance, color, icon, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const w of DEFAULT_WALLETS) {
      stmt.run(newId(), accountId, w.name, w.kind, 0, w.color, w.icon, w.isDefault ? 1 : 0, nowIso, nowIso);
    }
  }
}

export function getBudgetOverviewForAccount(
  db: Db,
  accountId: string,
  tz = 'Asia/Riyadh',
  now: Date = new Date()
): {
  summary: BudgetSummaryDto;
  wallets: BudgetWalletDto[];
  obligations: BudgetObligationDto[];
  expenses: BudgetExpenseDto[];
  incomes: Array<{
    id: string;
    walletId: string | null;
    walletName: string | null;
    title: string;
    amount: number;
    dateIso: string;
    notes: string;
    createdAt: string;
  }>;
} {
  ensureDefaultBudgetData(db, accountId, now.toISOString());

  const cfgRow = db
    .prepare('SELECT * FROM budget_configs WHERE account_id = ?')
    .get(accountId) as unknown as RawConfigRow;

  const config: BudgetConfigDto = {
    monthlySalary: Number(cfgRow?.monthly_salary || 0),
    currency: cfgRow?.currency || 'ر.س',
    cycleStartDay: Number(cfgRow?.cycle_start_day || 1),
    budgetMode: cfgRow?.budget_mode === 'salary' ? 'salary' : 'wallets',
    applyThirdsToWallets: Boolean(cfgRow?.apply_thirds_to_wallets),
    updatedAt: cfgRow?.updated_at || now.toISOString(),
  };

  const walletRows = db
    .prepare('SELECT * FROM budget_wallets WHERE account_id = ? ORDER BY is_default DESC, created_at ASC')
    .all(accountId) as unknown as RawWalletRow[];
  const wallets: BudgetWalletDto[] = walletRows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    balance: round2(r.balance),
    color: r.color,
    icon: r.icon,
    isDefault: Boolean(r.is_default),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
  const walletNameMap = new Map(wallets.map((w) => [w.id, w.name]));

  const obRows = db
    .prepare('SELECT * FROM budget_obligations WHERE account_id = ? ORDER BY active DESC, created_at DESC')
    .all(accountId) as unknown as RawObligationRow[];
  const obligations: BudgetObligationDto[] = obRows.map((r) => ({
    id: r.id,
    title: r.title,
    amount: round2(r.amount),
    category: r.category,
    walletId: r.wallet_id,
    active: Boolean(r.active),
    createdAt: r.created_at,
  }));

  const expRows = db
    .prepare('SELECT * FROM budget_expenses WHERE account_id = ? ORDER BY date_iso DESC, created_at DESC LIMIT 300')
    .all(accountId) as unknown as RawExpenseRow[];
  const expenses: BudgetExpenseDto[] = expRows.map((r) => ({
    id: r.id,
    walletId: r.wallet_id,
    walletName: r.wallet_id ? walletNameMap.get(r.wallet_id) || null : null,
    title: r.title,
    amount: round2(r.amount),
    category: r.category,
    necessity: r.necessity,
    dateIso: r.date_iso,
    notes: r.notes || '',
    aiFlag: Boolean(r.ai_flag),
    aiReason: r.ai_reason,
    createdAt: r.created_at,
  }));

  const todayIso = DateTime.fromJSDate(now).setZone(tz || 'Asia/Riyadh').toISODate() || now.toISOString().slice(0, 10);
  const summary = computeSmartBudgetSummary({
    config,
    wallets,
    obligations,
    expenses,
    todayIso,
  });

  const cycleExpenses = expenses.filter(
    (e) => e.dateIso >= summary.cycleStartIso && e.dateIso <= summary.cycleEndIso
  );

  let incomes: Array<{
    id: string;
    walletId: string | null;
    walletName: string | null;
    title: string;
    amount: number;
    dateIso: string;
    notes: string;
    createdAt: string;
  }> = [];
  try {
    const incRows = db
      .prepare(
        `SELECT id, wallet_id, title, amount, date_iso, notes, created_at
         FROM budget_incomes
         WHERE account_id = ? AND date_iso >= ? AND date_iso <= ?
         ORDER BY date_iso DESC, created_at DESC LIMIT 100`
      )
      .all(accountId, summary.cycleStartIso, summary.cycleEndIso) as Array<{
      id: string;
      wallet_id: string | null;
      title: string;
      amount: number;
      date_iso: string;
      notes: string;
      created_at: string;
    }>;
    incomes = incRows.map((r) => ({
      id: r.id,
      walletId: r.wallet_id,
      walletName: r.wallet_id ? walletNameMap.get(r.wallet_id) || null : null,
      title: r.title,
      amount: round2(r.amount),
      dateIso: r.date_iso,
      notes: r.notes || '',
      createdAt: r.created_at,
    }));
  } catch {
    incomes = [];
  }

  return {
    summary,
    wallets,
    obligations,
    expenses: cycleExpenses,
    incomes,
  };
}

export function recordBudgetExpenseForAccount(
  db: Db,
  accountId: string,
  input: {
    title: string;
    amount: number;
    category?: string;
    necessity?: ExpenseNecessity;
    walletId?: string | null;
    walletNameQuery?: string;
    dateIso?: string;
    notes?: string;
    tz?: string;
  },
  now: Date = new Date()
): { expenseId: string; walletName: string | null } {
  const nowIso = now.toISOString();
  ensureDefaultBudgetData(db, accountId, nowIso);

  let walletId = input.walletId || null;
  let walletName: string | null = null;
  const wallets = db
    .prepare('SELECT id, name, is_default FROM budget_wallets WHERE account_id = ? ORDER BY is_default DESC, created_at ASC')
    .all(accountId) as Array<{ id: string; name: string; is_default: number }>;

  if (walletId) {
    const found = wallets.find((w) => w.id === walletId);
    if (!found) walletId = null;
    else walletName = found.name;
  } else if (input.walletNameQuery) {
    const q = input.walletNameQuery.trim().toLowerCase();
    const matched = wallets.find((w) => w.name.toLowerCase().includes(q) || q.includes(w.name.toLowerCase()));
    if (matched) {
      walletId = matched.id;
      walletName = matched.name;
    }
  }
  if (!walletId && wallets.length > 0) {
    walletId = wallets[0].id;
    walletName = wallets[0].name;
  }

  const dateIso =
    input.dateIso && /^\d{4}-\d{2}-\d{2}$/.test(input.dateIso)
      ? input.dateIso
      : DateTime.fromJSDate(now).setZone(input.tz || 'Asia/Riyadh').toISODate() || nowIso.slice(0, 10);

  const amount = round2(Math.max(0.01, Number(input.amount)));
  const id = newId();
  const necessity: ExpenseNecessity =
    input.necessity === 'essential' || input.necessity === 'unnecessary' ? input.necessity : 'optional';

  db.prepare(
    `INSERT INTO budget_expenses
      (id, account_id, wallet_id, title, amount, category, necessity, date_iso, notes, ai_flag, ai_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    accountId,
    walletId,
    input.title.trim().slice(0, 120),
    amount,
    (input.category || 'عام').trim().slice(0, 48),
    necessity,
    dateIso,
    (input.notes || '').trim().slice(0, 300),
    necessity === 'unnecessary' ? 1 : 0,
    null,
    nowIso
  );

  // Deduct spent amount from wallet balance automatically
  if (walletId) {
    db.prepare('UPDATE budget_wallets SET balance = ROUND(balance - ?, 2), updated_at = ? WHERE id = ? AND account_id = ?').run(
      amount,
      nowIso,
      walletId,
      accountId
    );
  }

  return { expenseId: id, walletName };
}

async function runAiUnnecessaryAnalysis(
  db: Db,
  config: ServerConfig,
  accountId: string,
  expenses: BudgetExpenseDto[],
  baseDailyBudget: number,
  currency: string
): Promise<UnnecessarySpendAnalysisDto> {
  const localFallback = analyzeUnnecessarySpendLocal(expenses, baseDailyBudget, currency);
  const apiKey = getGeminiApiKey(config);
  if (!apiKey || expenses.length === 0 || process.env.VITEST === 'true') {
    return localFallback;
  }

  const models = prioritizeHealthyModels(await resolveTextModelsForIntent(config, 'fast'));
  const compactList = expenses.slice(0, 80).map((e) => ({
    id: e.id,
    title: e.title,
    amount: e.amount,
    category: e.category,
    necessity: e.necessity,
    dateIso: e.dateIso,
  }));

  const prompt = [
    'أنت مستشار مالي شخصي ذكي داخل تطبيق «جسر». حلّل قائمة مصاريف المستخدم للشهر الحالي.',
    `الميزانية اليومية الأساسية للمستخدم: ${baseDailyBudget} ${currency}.`,
    'مهمتك: استخرج المشتريات التي «ما لها داعي» (كمالية متكررة، قهوة/توصيل مفرط، شراء اندفاعي، أو مصروف غير ضروري استنزف الميزانية).',
    'أعد الرد بصيغة JSON صالحة فقط بدون أي نص خارجي أو Markdown بهذا الشكل:',
    '{"summaryAr":"ملخص قصير بلهجة سعودية بيضاء","adviceAr":"نصيحة عملية واحدة للشهر القادم","items":[{"id":"...","reason":"سبب مختصر وواضح بالعربية"}]}',
    `المصاريف:\n${JSON.stringify(compactList)}`,
  ].join('\n');

  for (const model of models.slice(0, 4)) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 14_000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      });
      if (!res.ok) {
        if (res.status === 404 || res.status === 429 || res.status >= 500) {
          markModelUnavailable(model, res.status);
          continue;
        }
        break;
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]) as {
        summaryAr?: string;
        adviceAr?: string;
        items?: Array<{ id?: string; reason?: string }>;
      };

      const expById = new Map(expenses.map((e) => [e.id, e]));
      const flaggedItems: UnnecessarySpendAnalysisDto['items'] = [];
      const flagStmt = db.prepare(
        'UPDATE budget_expenses SET ai_flag = 1, ai_reason = ? WHERE id = ? AND account_id = ?'
      );

      for (const it of parsed.items || []) {
        if (!it.id) continue;
        const exp = expById.get(it.id);
        if (!exp) continue;
        const reason = (it.reason || 'مصروف غير ضروري').slice(0, 220);
        flagStmt.run(reason, exp.id, accountId);
        flaggedItems.push({
          expenseId: exp.id,
          title: exp.title,
          amount: exp.amount,
          dateIso: exp.dateIso,
          category: exp.category,
          reason,
        });
      }

      const totalSpent = expenses.reduce((s, e) => s + e.amount, 0);
      const totalUnnecessary = round2(flaggedItems.reduce((s, x) => s + x.amount, 0));
      return {
        totalUnnecessary,
        itemCount: flaggedItems.length,
        percentOfSpending: totalSpent > 0 ? Math.round((totalUnnecessary / totalSpent) * 100) : 0,
        potentialYearlyInvestment: round2(totalUnnecessary * 12),
        summaryAr: parsed.summaryAr || localFallback.summaryAr,
        adviceAr: parsed.adviceAr || localFallback.adviceAr,
        items: flaggedItems.sort((a, b) => b.amount - a.amount),
        source: 'ai',
        analyzedAt: new Date().toISOString(),
      };
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }

  return localFallback;
}

const configSchema = z.object({
  monthlySalary: z.number().min(0).max(100_000_000).optional(),
  currency: z.string().min(1).max(12).optional(),
  cycleStartDay: z.number().int().min(1).max(28).optional(),
  budgetMode: z.enum(['wallets', 'salary']).optional(),
  applyThirdsToWallets: z.boolean().optional(),
  tz: z.string().max(64).optional(),
});

const walletSchema = z.object({
  name: z.string().min(1).max(60),
  kind: z.enum(['bank', 'digital', 'cash', 'card', 'investment']).optional(),
  balance: z.number().min(-100_000_000).max(100_000_000).optional(),
  color: z.string().max(24).optional(),
  icon: z.string().max(32).optional(),
  isDefault: z.boolean().optional(),
});

const walletPatchSchema = walletSchema.partial();

const obligationSchema = z.object({
  title: z.string().min(1).max(80),
  amount: z.number().min(0).max(100_000_000),
  category: z.string().max(48).optional(),
  walletId: z.string().nullable().optional(),
  active: z.boolean().optional(),
});

const obligationPatchSchema = obligationSchema.partial();

const expenseSchema = z.object({
  title: z.string().min(1).max(120),
  amount: z.number().positive().max(100_000_000),
  category: z.string().max(48).optional(),
  necessity: z.enum(['essential', 'optional', 'unnecessary']).optional(),
  walletId: z.string().nullable().optional(),
  dateIso: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().max(300).optional(),
  tz: z.string().max(64).optional(),
});

export function registerBudgetRoutes(
  app: FastifyInstance,
  db: Db,
  config: ServerConfig,
  now: () => Date = () => new Date(),
  hub?: WsHub,
  push?: PushService
) {
  const requireAccount = makeAuthPreHandler(db, true);

  function getOrMintAccountShortcutKey(accountId: string): string {
    const existing = db
      .prepare('SELECT token_plain FROM shortcut_tokens WHERE account_id = ?')
      .get(accountId) as { token_plain?: string } | undefined;
    if (existing?.token_plain) return existing.token_plain;
    const token = `jisr_sc_${crypto.randomBytes(20).toString('hex')}`;
    const tokenHash = hashToken(token);
    db.prepare(
      `INSERT INTO shortcut_tokens (account_id, token_hash, token_plain, created_at, last_used_at)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(account_id) DO UPDATE SET
         token_hash = excluded.token_hash,
         token_plain = excluded.token_plain,
         created_at = excluded.created_at`
    ).run(accountId, tokenHash, token, now().toISOString());
    return token;
  }

  function resolveAccountIdFromIngestReq(req: {
    headers: Record<string, unknown>;
    query?: unknown;
    body?: unknown;
  }): string | null {
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.startsWith('Bearer ')) {
      const dev = authenticateToken(db, authHeader.slice(7).trim());
      if (dev?.accountId) return dev.accountId;
    }
    const q = (req.query || {}) as { key?: string; token?: string };
    const b = (req.body || {}) as { key?: string; shortcutKey?: string };
    const rawKey = String(
      q.key || q.token || req.headers['x-jisr-key'] || b.key || b.shortcutKey || ''
    ).trim();
    if (!rawKey) return null;
    const hashed = hashToken(rawKey);
    const row = db
      .prepare('SELECT account_id FROM shortcut_tokens WHERE token_hash = ?')
      .get(hashed) as { account_id?: string } | undefined;
    if (row?.account_id) {
      db.prepare('UPDATE shortcut_tokens SET last_used_at = ? WHERE token_hash = ?').run(
        now().toISOString(),
        hashed
      );
      return row.account_id;
    }
    return null;
  }

  function matchWalletIdForPayment(
    accountId: string,
    walletHint: string | null,
    cardLast4: string | null,
    source: PaymentIngestSource
  ): { walletId: string | null; walletName: string | null } {
    const wallets = db
      .prepare(
        'SELECT id, name, kind, is_default FROM budget_wallets WHERE account_id = ? ORDER BY is_default DESC, created_at ASC'
      )
      .all(accountId) as Array<{ id: string; name: string; kind: string; is_default: number }>;
    if (wallets.length === 0) return { walletId: null, walletName: null };

    // 1. Exact card last-4 match (e.g., wallet named "الراجحي 4821")
    if (cardLast4) {
      const byDigits = wallets.find((w) => w.name.includes(cardLast4));
      if (byDigits) return { walletId: byDigits.id, walletName: byDigits.name };
    }

    // 2. Brand/wallet name match with Arabic normalization (matches برق/Barq & البنك الأهلي/SNB/AlAhli accurately!)
    if (walletHint) {
      const normAr = (s: string) =>
        s
          .toLowerCase()
          .replace(/[أإآ]/g, 'ا')
          .replace(/ة/g, 'ه')
          .replace(/ى/g, 'ي')
          .replace(/\s+/g, ' ')
          .trim();
      const q = normAr(walletHint);
      const byHint = wallets.find((w) => {
        const wn = normAr(w.name);
        if (wn.includes(q) || q.includes(wn)) return true;
        if ((q.includes('برق') || q.includes('barq')) && (wn.includes('برق') || wn.includes('barq'))) return true;
        if (
          (q.includes('اهلي') || q.includes('snb') || q.includes('alahli')) &&
          (wn.includes('اهلي') || wn.includes('snb') || wn.includes('alahli'))
        ) {
          return true;
        }
        return false;
      });
      if (byHint) return { walletId: byHint.id, walletName: byHint.name };
    }

    // 3. Apple Pay source -> prefer Apple Pay / card wallet
    if (source === 'apple_pay') {
      const byApple = wallets.find(
        (w) => /apple\s*pay|مدى|mada/i.test(w.name) || w.kind === 'card'
      );
      if (byApple) return { walletId: byApple.id, walletName: byApple.name };
    }

    return { walletId: wallets[0].id, walletName: wallets[0].name };
  }

  function dispatchBudgetDeductionAlert(
    accountId: string,
    overview: ReturnType<typeof getBudgetOverviewForAccount>,
    params: {
      merchant: string;
      amount: number;
      walletName: string | null;
      source: 'apple_pay' | 'bank_sms' | 'manual';
    }
  ) {
    const cur = overview.summary.config.currency || 'ر.س';
    const notice = formatBudgetDeductionNotice({
      amount: params.amount,
      merchant: params.merchant,
      todayRemaining: overview.summary.todayRemaining,
      tomorrowProjectedBudget: overview.summary.tomorrowProjectedBudget,
      walletName: params.walletName,
      currency: cur,
    });

    // 1. Live WebSocket broadcast to any open phone/desktop Jisr screen
    hub?.sendToAccountAllDevices(accountId, {
      type: 'budget.updated',
      title: params.merchant,
      amount: params.amount,
      walletName: params.walletName,
      todayRemaining: overview.summary.todayRemaining,
      tomorrowProjectedBudget: overview.summary.tomorrowProjectedBudget,
      noticeTitle: notice.title,
      noticeBody: notice.body,
      source: params.source,
    });

    // 2. Instant iPhone Web Push notification (PWA)
    if (push) {
      void push
        .sendToAccountPhones(accountId, {
          title: notice.title,
          body: notice.body,
          url: '/budget',
          tag: 'jisr-budget-pay',
        })
        .catch(() => {});
    }

    // 3. Instant iPhone Bark banner notification (works even when Safari/PWA is completely closed!)
    void sendBarkInstantMessage(config, notice.title, notice.body, '/budget').catch(() => {});

    return notice;
  }

  function ingestAutomaticPayment(
    accountId: string,
    payload: {
      amount?: number | string;
      merchant?: string;
      cardName?: string;
      currency?: string;
      rawText?: string;
      sender?: string;
      source?: PaymentIngestSource;
      tz?: string;
      dryRun?: boolean;
    }
  ) {
    const nowDate = now();
    const tz = payload.tz || 'Asia/Riyadh';
    ensureDefaultBudgetData(db, accountId, nowDate.toISOString());

    const parsed = parsePaymentPayload(payload, nowDate.getTime());
    if (!parsed.accepted) {
      return {
        ok: true,
        recorded: false,
        duplicate: false,
        ignored: true,
        reason: parsed.ignoreReason || 'تم تجاهل الرسالة',
        parsed,
      };
    }

    const matchedWallet = matchWalletIdForPayment(
      accountId,
      parsed.walletHint,
      parsed.cardLast4,
      parsed.source
    );

    if (payload.dryRun) {
      return {
        ok: true,
        recorded: false,
        duplicate: false,
        ignored: false,
        matchedWalletName: matchedWallet.walletName,
        parsed,
      };
    }

    // Handle INCOMING TRANSFERS (تحويل وارد لك): adds +amount to matched wallet without deducting daily budget!
    if (parsed.direction === 'transfer_in') {
      const fpTag = `[fp:${parsed.fingerprint}]`;
      const threeMinAgo = new Date(nowDate.getTime() - 3 * 60 * 1000).toISOString();
      const dupInc = db
        .prepare(
          `SELECT id FROM budget_incomes
           WHERE account_id = ? AND created_at >= ? AND notes LIKE ?
           LIMIT 1`
        )
        .get(accountId, threeMinAgo, `%${fpTag}%`) as { id: string } | undefined;

      if (dupInc) {
        const overview = getBudgetOverviewForAccount(db, accountId, tz, nowDate);
        return {
          ok: true,
          recorded: false,
          duplicate: true,
          ignored: false,
          direction: 'transfer_in',
          message: 'تم تسجيل هذه الحوالة الواردة مسبقًا (منع التكرار الذكي)',
          parsed,
          matchedWalletName: matchedWallet.walletName,
          summary: overview.summary,
        };
      }

      const incomeId = newId();
      const nowIso = nowDate.toISOString();
      const dateIso =
        DateTime.fromJSDate(nowDate).setZone(tz).toISODate() || nowIso.slice(0, 10);
      db.prepare(
        `INSERT INTO budget_incomes (id, account_id, wallet_id, title, amount, source, date_iso, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        incomeId,
        accountId,
        matchedWallet.walletId,
        parsed.merchant,
        parsed.amount,
        'transfer_in',
        dateIso,
        `حوالة واردة تلقائية · ${fpTag}`,
        nowIso
      );

      if (matchedWallet.walletId) {
        db.prepare(
          'UPDATE budget_wallets SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE id = ? AND account_id = ?'
        ).run(parsed.amount, nowIso, matchedWallet.walletId, accountId);
      }

      const overview = getBudgetOverviewForAccount(db, accountId, tz, nowDate);
      const updatedWallet = overview.wallets.find((w) => w.id === matchedWallet.walletId);
      const notice = formatBudgetIncomingTransferNotice({
        amount: parsed.amount,
        title: parsed.merchant,
        walletName: matchedWallet.walletName,
        newWalletBalance: updatedWallet?.balance ?? null,
        todayRemaining: overview.summary.todayRemaining,
        currency: overview.summary.config.currency,
      });

      hub?.sendToAccountAllDevices(accountId, {
        type: 'budget.updated',
        title: parsed.merchant,
        amount: parsed.amount,
        walletName: matchedWallet.walletName,
        todayRemaining: overview.summary.todayRemaining,
        tomorrowProjectedBudget: overview.summary.tomorrowProjectedBudget,
        noticeTitle: notice.title,
        noticeBody: notice.body,
        source: 'bank_sms',
      });
      if (push) {
        void push
          .sendToAccountPhones(accountId, {
            title: notice.title,
            body: notice.body,
            url: '/budget',
            tag: 'jisr-budget-income',
          })
          .catch(() => {});
      }
      void sendBarkInstantMessage(config, notice.title, notice.body, '/budget').catch(() => {});

      return {
        ok: true,
        recorded: true,
        duplicate: false,
        ignored: false,
        direction: 'transfer_in',
        incomeId,
        matchedWalletName: matchedWallet.walletName,
        notification: notice,
        parsed,
        summary: overview.summary,
        wallets: overview.wallets,
        expenses: overview.expenses,
        incomes: overview.incomes,
      };
    }

    // Anti-duplicate check (prevents double deduction if BOTH Apple Pay + Bank SMS fire within 3 minutes,
    // even when the bank formats the merchant name slightly differently than Apple Pay!)
    const fpTag = `[fp:${parsed.fingerprint}]`;
    const threeMinAgo = new Date(nowDate.getTime() - 3 * 60 * 1000).toISOString();
    const dup = db
      .prepare(
        `SELECT id FROM budget_expenses
         WHERE account_id = ?
           AND created_at >= ?
           AND (
             notes LIKE ?
             OR (ABS(amount - ?) < 0.01 AND LOWER(title) = LOWER(?))
             OR (ABS(amount - ?) < 0.01 AND notes LIKE '%[fp:expense|%')
           )
         LIMIT 1`
      )
      .get(accountId, threeMinAgo, `%${fpTag}%`, parsed.amount, parsed.merchant, parsed.amount) as
      | { id: string }
      | undefined;

    if (dup) {
      const overview = getBudgetOverviewForAccount(db, accountId, tz, nowDate);
      return {
        ok: true,
        recorded: false,
        duplicate: true,
        ignored: false,
        message: 'تم تسجيل هذه العملية مسبقًا (منع التكرار الذكي)',
        parsed,
        matchedWalletName: matchedWallet.walletName,
        summary: overview.summary,
      };
    }

    const sourceTag =
      parsed.direction === 'transfer_out'
        ? 'حوالة صادرة تلقائية'
        : parsed.source === 'apple_pay'
          ? 'Apple Pay تلقائي'
          : 'رسالة بنك تلقائية';
    const noteParts = [
      sourceTag,
      parsed.cardLast4 ? `بطاقة ${parsed.cardLast4}` : '',
      fpTag,
    ].filter(Boolean);

    const rec = recordBudgetExpenseForAccount(
      db,
      accountId,
      {
        title: parsed.merchant,
        amount: parsed.amount,
        category: parsed.category,
        necessity: parsed.necessity,
        walletId: matchedWallet.walletId,
        notes: noteParts.join(' · '),
        tz,
      },
      nowDate
    );

    const overview = getBudgetOverviewForAccount(db, accountId, tz, nowDate);
    const notice = dispatchBudgetDeductionAlert(accountId, overview, {
      merchant: parsed.merchant,
      amount: parsed.amount,
      walletName: rec.walletName,
      source: parsed.source === 'apple_pay' ? 'apple_pay' : 'bank_sms',
    });

    return {
      ok: true,
      recorded: true,
      duplicate: false,
      ignored: false,
      expenseId: rec.expenseId,
      matchedWalletName: rec.walletName,
      notification: notice,
      parsed,
      summary: overview.summary,
      wallets: overview.wallets,
      expenses: overview.expenses,
    };
  }

  app.get('/api/budget/auto-track/config', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const shortcutKey = getOrMintAccountShortcutKey(accountId);
    const base = (config.tailscaleUrl || config.publicUrl || '').replace(/\/+$/, '');
    const webhookUrl = `${base}/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`;
    const recentAuto = db
      .prepare(
        `SELECT id, title, amount, category, necessity, date_iso, notes, created_at
         FROM budget_expenses
         WHERE account_id = ? AND notes LIKE '%[fp:%'
         ORDER BY created_at DESC LIMIT 10`
      )
      .all(accountId);
    return {
      ok: true,
      shortcutKey,
      webhookUrl,
      baseUrl: base,
      recentAuto,
    };
  });

  // Publicly callable from iPhone Apple Pay Transaction Automation & Bank SMS Automation using permanent ?key=...
  app.post('/api/budget/auto-track/ingest', async (req, reply) => {
    const accountId = resolveAccountIdFromIngestReq(req);
    if (!accountId) {
      return reply.code(401).send({ ok: false, error: 'مفتاح الربط غير صالح — انسخ الرابط من صفحة الميزانية في جسر' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const result = ingestAutomaticPayment(accountId, {
      amount: (body.amount ?? body.Amount ?? body.value) as number | string | undefined,
      merchant: (body.merchant ?? body.Merchant ?? body.name ?? body.title) as string | undefined,
      cardName: (body.cardName ?? body.card ?? body.wallet ?? body.Card) as string | undefined,
      currency: (body.currency ?? body.Currency) as string | undefined,
      rawText: (body.rawText ?? body.text ?? body.sms ?? body.message) as string | undefined,
      sender: (body.sender ?? body.from) as string | undefined,
      source: body.source as PaymentIngestSource | undefined,
      tz: typeof body.tz === 'string' ? body.tz : 'Asia/Riyadh',
      dryRun: Boolean(body.dryRun),
    });
    return result;
  });

  app.post('/api/budget/auto-track/test', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as Record<string, unknown>;
    return ingestAutomaticPayment(accountId, {
      amount: body.amount as number | string | undefined,
      merchant: body.merchant as string | undefined,
      cardName: body.cardName as string | undefined,
      rawText: (body.rawText ?? body.text) as string | undefined,
      sender: body.sender as string | undefined,
      source: (body.source as PaymentIngestSource) || 'paste',
      tz: typeof body.tz === 'string' ? body.tz : 'Asia/Riyadh',
      dryRun: Boolean(body.dryRun),
    });
  });

  app.get('/api/budget/overview', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const q = (req.query || {}) as { tz?: string };
    const overview = getBudgetOverviewForAccount(db, accountId, q.tz || 'Asia/Riyadh', now());
    const localAudit = analyzeUnnecessarySpendLocal(
      overview.expenses,
      overview.summary.baseDailyBudget,
      overview.summary.config.currency
    );
    return { ok: true, ...overview, localAudit };
  });

  app.put('/api/budget/config', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = configSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'يرجى إدخال راتب شهري صالح' });
    }
    const accountId = req.device!.accountId!;
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    ensureDefaultBudgetData(db, accountId, nowIso);

    const cur = db
      .prepare('SELECT monthly_salary, currency, cycle_start_day, budget_mode, apply_thirds_to_wallets FROM budget_configs WHERE account_id = ?')
      .get(accountId) as
      | {
          monthly_salary?: number;
          currency?: string;
          cycle_start_day?: number;
          budget_mode?: string;
          apply_thirds_to_wallets?: number;
        }
      | undefined;

    const nextSalary =
      parsed.data.monthlySalary !== undefined
        ? round2(parsed.data.monthlySalary)
        : Number(cur?.monthly_salary || 0);
    const nextMode =
      parsed.data.budgetMode ??
      (parsed.data.monthlySalary !== undefined && parsed.data.monthlySalary > 0 && cur?.budget_mode !== 'wallets'
        ? 'salary'
        : cur?.budget_mode === 'salary'
          ? 'salary'
          : 'wallets');
    const nextApplyThirds =
      parsed.data.applyThirdsToWallets !== undefined
        ? parsed.data.applyThirdsToWallets
          ? 1
          : 0
        : Number(cur?.apply_thirds_to_wallets || 0);

    db.prepare(
      `UPDATE budget_configs
       SET monthly_salary = ?, currency = ?, cycle_start_day = ?, budget_mode = ?, apply_thirds_to_wallets = ?, updated_at = ?
       WHERE account_id = ?`
    ).run(
      nextSalary,
      (parsed.data.currency || cur?.currency || 'ر.س').trim(),
      parsed.data.cycleStartDay ?? cur?.cycle_start_day ?? 1,
      nextMode,
      nextApplyThirds,
      nowIso,
      accountId
    );

    const overview = getBudgetOverviewForAccount(db, accountId, parsed.data.tz || 'Asia/Riyadh', nowDate);
    return { ok: true, ...overview };
  });

  app.post('/api/budget/wallets', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = walletSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'بيانات المحفظة غير صالحة' });
    }
    const accountId = req.device!.accountId!;
    const nowIso = now().toISOString();
    ensureDefaultBudgetData(db, accountId, nowIso);

    if (parsed.data.isDefault) {
      db.prepare('UPDATE budget_wallets SET is_default = 0 WHERE account_id = ?').run(accountId);
    }

    const id = newId();
    db.prepare(
      `INSERT INTO budget_wallets (id, account_id, name, kind, balance, color, icon, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      accountId,
      parsed.data.name.trim(),
      parsed.data.kind || 'bank',
      round2(parsed.data.balance ?? 0),
      parsed.data.color || '#0ea5e9',
      parsed.data.icon || 'wallet',
      parsed.data.isDefault ? 1 : 0,
      nowIso,
      nowIso
    );
    return { ok: true, id };
  });

  app.patch('/api/budget/wallets/:id', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = walletPatchSchema.safeParse(req.body || {});
    if (!parsed.success) return reply.code(400).send({ error: 'تعديل المحفظة غير صالح' });
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    const cur = db
      .prepare('SELECT * FROM budget_wallets WHERE id = ? AND account_id = ?')
      .get(id, accountId) as unknown as RawWalletRow | undefined;
    if (!cur) return reply.code(404).send({ error: 'المحفظة غير موجودة' });

    const nowIso = now().toISOString();
    if (parsed.data.isDefault) {
      db.prepare('UPDATE budget_wallets SET is_default = 0 WHERE account_id = ?').run(accountId);
    }
    db.prepare(
      `UPDATE budget_wallets
       SET name = ?, kind = ?, balance = ?, color = ?, icon = ?, is_default = ?, updated_at = ?
       WHERE id = ? AND account_id = ?`
    ).run(
      parsed.data.name?.trim() ?? cur.name,
      parsed.data.kind ?? cur.kind,
      parsed.data.balance !== undefined ? round2(parsed.data.balance) : cur.balance,
      parsed.data.color ?? cur.color,
      parsed.data.icon ?? cur.icon,
      parsed.data.isDefault !== undefined ? (parsed.data.isDefault ? 1 : 0) : cur.is_default,
      nowIso,
      id,
      accountId
    );
    return { ok: true };
  });

  app.delete('/api/budget/wallets/:id', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM budget_wallets WHERE id = ? AND account_id = ?').run(id, accountId);
    return { ok: true };
  });

  app.post('/api/budget/obligations', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = obligationSchema.safeParse(req.body || {});
    if (!parsed.success) return reply.code(400).send({ error: 'بيانات الالتزام غير صالحة' });
    const accountId = req.device!.accountId!;
    const nowIso = now().toISOString();
    ensureDefaultBudgetData(db, accountId, nowIso);

    const id = newId();
    db.prepare(
      `INSERT INTO budget_obligations (id, account_id, title, amount, category, wallet_id, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      accountId,
      parsed.data.title.trim(),
      round2(parsed.data.amount),
      (parsed.data.category || 'التزامات').trim(),
      parsed.data.walletId ?? null,
      parsed.data.active === false ? 0 : 1,
      nowIso
    );
    return { ok: true, id };
  });

  app.patch('/api/budget/obligations/:id', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = obligationPatchSchema.safeParse(req.body || {});
    if (!parsed.success) return reply.code(400).send({ error: 'تعديل الالتزام غير صالح' });
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    const cur = db
      .prepare('SELECT * FROM budget_obligations WHERE id = ? AND account_id = ?')
      .get(id, accountId) as unknown as RawObligationRow | undefined;
    if (!cur) return reply.code(404).send({ error: 'الالتزام غير موجود' });

    db.prepare(
      `UPDATE budget_obligations
       SET title = ?, amount = ?, category = ?, wallet_id = ?, active = ?
       WHERE id = ? AND account_id = ?`
    ).run(
      parsed.data.title?.trim() ?? cur.title,
      parsed.data.amount !== undefined ? round2(parsed.data.amount) : cur.amount,
      parsed.data.category?.trim() ?? cur.category,
      parsed.data.walletId !== undefined ? parsed.data.walletId : cur.wallet_id,
      parsed.data.active !== undefined ? (parsed.data.active ? 1 : 0) : cur.active,
      id,
      accountId
    );
    return { ok: true };
  });

  app.delete('/api/budget/obligations/:id', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    db.prepare('DELETE FROM budget_obligations WHERE id = ? AND account_id = ?').run(id, accountId);
    return { ok: true };
  });

  app.post('/api/budget/expenses', { preHandler: requireAccount }, async (req, reply) => {
    const parsed = expenseSchema.safeParse(req.body || {});
    if (!parsed.success) return reply.code(400).send({ error: 'يرجى إدخال اسم ومبلغ المصروف بشكل صحيح' });
    const accountId = req.device!.accountId!;
    const nowDate = now();
    const created = recordBudgetExpenseForAccount(db, accountId, parsed.data, nowDate);
    const overview = getBudgetOverviewForAccount(db, accountId, parsed.data.tz || 'Asia/Riyadh', nowDate);
    const notice = dispatchBudgetDeductionAlert(accountId, overview, {
      merchant: parsed.data.title.trim(),
      amount: parsed.data.amount,
      walletName: created.walletName,
      source: 'manual',
    });
    return { ok: true, id: created.expenseId, notification: notice, ...overview };
  });

  app.delete('/api/budget/expenses/:id', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const { id } = req.params as { id: string };
    const existing = db
      .prepare('SELECT wallet_id, amount FROM budget_expenses WHERE id = ? AND account_id = ?')
      .get(id, accountId) as { wallet_id: string | null; amount: number } | undefined;

    if (existing) {
      db.prepare('DELETE FROM budget_expenses WHERE id = ? AND account_id = ?').run(id, accountId);
      if (existing.wallet_id) {
        db.prepare(
          'UPDATE budget_wallets SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE id = ? AND account_id = ?'
        ).run(existing.amount, now().toISOString(), existing.wallet_id, accountId);
      }
    }
    return { ok: true };
  });

  app.post('/api/budget/analyze', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const body = (req.body || {}) as { tz?: string };
    const overview = getBudgetOverviewForAccount(db, accountId, body.tz || 'Asia/Riyadh', now());
    const analysis = await runAiUnnecessaryAnalysis(
      db,
      config,
      accountId,
      overview.expenses,
      overview.summary.baseDailyBudget,
      overview.summary.config.currency
    );
    return { ok: true, analysis };
  });

  // Self-healing cloud backup restore: if a free-tier cloud container restarted fresh (salary=0 & 0 expenses),
  // restore the phone's mirrored budget snapshot cleanly in one transaction!
  app.post('/api/budget/sync-restore', { preHandler: requireAccount }, async (req) => {
    const accountId = req.device!.accountId!;
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    ensureDefaultBudgetData(db, accountId, nowIso);

    const existingCfg = db
      .prepare('SELECT monthly_salary FROM budget_configs WHERE account_id = ?')
      .get(accountId) as { monthly_salary?: number } | undefined;
    const existingExp = db
      .prepare('SELECT COUNT(*) as c FROM budget_expenses WHERE account_id = ?')
      .get(accountId) as { c?: number } | undefined;

    if ((existingCfg?.monthly_salary || 0) > 0 || (existingExp?.c || 0) > 0) {
      return { ok: true, restored: false };
    }

    const body = (req.body || {}) as {
      config?: Partial<BudgetConfigDto>;
      wallets?: BudgetWalletDto[];
      obligations?: BudgetObligationDto[];
      expenses?: BudgetExpenseDto[];
      tz?: string;
    };

    if (!body.config || !(Number(body.config.monthlySalary) > 0)) {
      return { ok: true, restored: false };
    }

    db.exec('BEGIN;');
    try {
      db.prepare(
        `UPDATE budget_configs SET monthly_salary = ?, currency = ?, cycle_start_day = ?, updated_at = ?
         WHERE account_id = ?`
      ).run(
        round2(Number(body.config.monthlySalary)),
        String(body.config.currency || 'ر.س').slice(0, 12),
        Math.max(1, Math.min(28, Math.floor(Number(body.config.cycleStartDay || 1)))),
        nowIso,
        accountId
      );

      if (Array.isArray(body.wallets) && body.wallets.length > 0) {
        db.prepare('DELETE FROM budget_wallets WHERE account_id = ?').run(accountId);
        const wStmt = db.prepare(
          `INSERT OR IGNORE INTO budget_wallets
           (id, account_id, name, kind, balance, color, icon, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const w of body.wallets.slice(0, 20)) {
          wStmt.run(
            w.id || newId(),
            accountId,
            String(w.name || 'محفظة').slice(0, 60),
            w.kind || 'bank',
            round2(Number(w.balance || 0)),
            String(w.color || '#0ea5e9').slice(0, 24),
            String(w.icon || 'wallet').slice(0, 32),
            w.isDefault ? 1 : 0,
            w.createdAt || nowIso,
            nowIso
          );
        }
      }

      if (Array.isArray(body.obligations)) {
        const oStmt = db.prepare(
          `INSERT OR IGNORE INTO budget_obligations
           (id, account_id, title, amount, category, wallet_id, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const o of body.obligations.slice(0, 40)) {
          oStmt.run(
            o.id || newId(),
            accountId,
            String(o.title || 'التزام').slice(0, 80),
            round2(Number(o.amount || 0)),
            String(o.category || 'التزامات').slice(0, 48),
            o.walletId ?? null,
            o.active === false ? 0 : 1,
            o.createdAt || nowIso
          );
        }
      }

      if (Array.isArray(body.expenses)) {
        const eStmt = db.prepare(
          `INSERT OR IGNORE INTO budget_expenses
           (id, account_id, wallet_id, title, amount, category, necessity, date_iso, notes, ai_flag, ai_reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const e of body.expenses.slice(0, 300)) {
          if (!(Number(e.amount) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.dateIso || ''))) continue;
          eStmt.run(
            e.id || newId(),
            accountId,
            e.walletId ?? null,
            String(e.title || 'مصروف').slice(0, 120),
            round2(Number(e.amount)),
            String(e.category || 'عام').slice(0, 48),
            e.necessity === 'essential' || e.necessity === 'unnecessary' ? e.necessity : 'optional',
            e.dateIso,
            String(e.notes || '').slice(0, 300),
            e.aiFlag ? 1 : 0,
            e.aiReason ?? null,
            e.createdAt || nowIso
          );
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    const overview = getBudgetOverviewForAccount(db, accountId, body.tz || 'Asia/Riyadh', nowDate);
    return { ok: true, restored: true, ...overview };
  });
}
