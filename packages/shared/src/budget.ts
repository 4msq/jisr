export type WalletKind = 'bank' | 'digital' | 'cash' | 'card' | 'investment';
export type ExpenseNecessity = 'essential' | 'optional' | 'unnecessary';

export interface BudgetConfigDto {
  monthlySalary: number;
  currency: string;
  cycleStartDay: number; // 1..28
  updatedAt: string;
}

export interface BudgetWalletDto {
  id: string;
  name: string;
  kind: WalletKind;
  balance: number;
  color: string;
  icon: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetObligationDto {
  id: string;
  title: string;
  amount: number;
  category: string;
  walletId: string | null;
  active: boolean;
  createdAt: string;
}

export interface BudgetExpenseDto {
  id: string;
  walletId: string | null;
  walletName?: string | null;
  title: string;
  amount: number;
  category: string;
  necessity: ExpenseNecessity;
  dateIso: string; // YYYY-MM-DD
  notes: string;
  aiFlag: boolean;
  aiReason: string | null;
  createdAt: string;
}

export interface BudgetDayLedger {
  dateIso: string;
  dayNumber: number; // 1..daysInCycle
  baseBudget: number;
  carryIn: number;
  available: number;
  spent: number;
  remaining: number;
  carryOut: number;
  isToday: boolean;
  isPast: boolean;
  isFuture: boolean;
  status: 'saved' | 'ok' | 'over' | 'future';
}

export interface WalletSpendStat {
  walletId: string;
  name: string;
  kind: WalletKind;
  color: string;
  balance: number;
  spentInCycle: number;
  spentToday: number;
  txCount: number;
}

export interface UnnecessarySpendItem {
  expenseId?: string;
  title: string;
  amount: number;
  dateIso: string;
  category: string;
  reason: string;
}

export interface UnnecessarySpendAnalysisDto {
  totalUnnecessary: number;
  itemCount: number;
  percentOfSpending: number;
  potentialYearlyInvestment: number;
  summaryAr: string;
  adviceAr: string;
  items: UnnecessarySpendItem[];
  source: 'ai' | 'rules';
  analyzedAt: string;
}

export interface BudgetSummaryDto {
  config: BudgetConfigDto;
  cycleStartIso: string;
  cycleEndIso: string;
  todayIso: string;
  daysInCycle: number;
  todayDayIndex: number; // 1-based
  daysRemaining: number;
  // Rule of Thirds
  investmentBaseThird: number;
  obligationsThird: number;
  obligationsActualTotal: number;
  unusedObligationsToInvestment: number;
  obligationsOverflow: number;
  investmentTotal: number;
  spendingThird: number;
  // Daily Rollover
  baseDailyBudget: number;
  todayCarryIn: number;
  todayBudgetAvailable: number;
  todaySpent: number;
  todayRemaining: number;
  tomorrowProjectedBudget: number;
  // Cycle Totals
  totalSpentCycle: number;
  totalRemainingCycle: number;
  // Necessity breakdown
  essentialSpent: number;
  optionalSpent: number;
  unnecessarySpent: number;
  // Wallets
  totalWalletsBalance: number;
  walletStats: WalletSpendStat[];
  // Daily Ledger
  days: BudgetDayLedger[];
}

export function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function daysInCalendarMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function formatUtcIso(year: number, month1Based: number, day: number): string {
  return `${year}-${pad2(month1Based)}-${pad2(day)}`;
}

function addDaysUtc(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return formatUtcIso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * Resolves the active salary cycle [startIso .. endIso] containing `todayIso`.
 */
export function resolveBudgetCycleDates(
  todayIso: string,
  cycleStartDayRaw: number
): { startIso: string; endIso: string; dates: string[] } {
  const cycleStartDay = Math.max(1, Math.min(28, Math.floor(cycleStartDayRaw || 1)));
  const [y, m, d] = todayIso.split('-').map(Number);

  let startY = y;
  let startM = m;
  if (d < cycleStartDay) {
    startM -= 1;
    if (startM < 1) {
      startM = 12;
      startY -= 1;
    }
  }
  const clampedStartDay = Math.min(cycleStartDay, daysInCalendarMonth(startY, startM));
  const startIso = formatUtcIso(startY, startM, clampedStartDay);

  let nextY = startY;
  let nextM = startM + 1;
  if (nextM > 12) {
    nextM = 1;
    nextY += 1;
  }
  const clampedNextStartDay = Math.min(cycleStartDay, daysInCalendarMonth(nextY, nextM));
  const nextStartIso = formatUtcIso(nextY, nextM, clampedNextStartDay);
  const endIso = addDaysUtc(nextStartIso, -1);

  const dates: string[] = [];
  let cur = startIso;
  let guard = 0;
  while (cur <= endIso && guard < 35) {
    dates.push(cur);
    cur = addDaysUtc(cur, 1);
    guard++;
  }
  return { startIso, endIso, dates };
}

/**
 * Computes the complete 1/3 Salary Split + Daily Cumulative Rollover & Deficit Deduction Ledger.
 */
export function computeSmartBudgetSummary(params: {
  config: BudgetConfigDto;
  wallets: BudgetWalletDto[];
  obligations: BudgetObligationDto[];
  expenses: BudgetExpenseDto[];
  todayIso: string;
}): BudgetSummaryDto {
  const { config, wallets, obligations, expenses, todayIso } = params;
  const salary = Math.max(0, round2(config.monthlySalary || 0));
  const { startIso, endIso, dates } = resolveBudgetCycleDates(todayIso, config.cycleStartDay);
  const daysInCycle = Math.max(1, dates.length);

  // Rule of Thirds (exact split without rounding loss)
  const investmentBaseThird = round2(salary / 3);
  const obligationsThird = round2(salary / 3);
  const spendingThird = round2(Math.max(0, salary - investmentBaseThird - obligationsThird));

  const activeObligations = obligations.filter((o) => o.active && o.amount > 0);
  const obligationsActualTotal = round2(
    activeObligations.reduce((sum, o) => sum + Math.max(0, o.amount), 0)
  );

  // Any unused portion of the 2nd third (including all of it if no obligations) flows straight into Investment!
  const unusedObligationsToInvestment = round2(Math.max(0, obligationsThird - obligationsActualTotal));
  const obligationsOverflow = round2(Math.max(0, obligationsActualTotal - obligationsThird));
  const investmentTotal = round2(investmentBaseThird + unusedObligationsToInvestment);

  const baseDailyBudget = round2(spendingThird / daysInCycle);

  // Filter cycle expenses
  const cycleExpenses = expenses.filter((e) => e.dateIso >= startIso && e.dateIso <= endIso);
  const spentByDate = new Map<string, number>();
  for (const e of cycleExpenses) {
    spentByDate.set(e.dateIso, round2((spentByDate.get(e.dateIso) || 0) + Math.max(0, e.amount)));
  }

  let carry = 0;
  const days: BudgetDayLedger[] = [];
  let todayLedger: BudgetDayLedger | null = null;
  let todayDayIndex = 1;

  for (let i = 0; i < dates.length; i++) {
    const dateIso = dates[i];
    const isToday = dateIso === todayIso;
    const isPast = dateIso < todayIso;
    const isFuture = dateIso > todayIso;
    const carryIn = round2(carry);
    const available = round2(baseDailyBudget + carryIn);
    const spent = spentByDate.get(dateIso) || 0;
    const remaining = round2(available - spent);
    const carryOut = remaining;

    let status: BudgetDayLedger['status'] = 'ok';
    if (isFuture) {
      status = 'future';
    } else if (remaining < 0) {
      status = 'over';
    } else if (spent === 0 || remaining >= baseDailyBudget * 0.5) {
      status = 'saved';
    }

    const row: BudgetDayLedger = {
      dateIso,
      dayNumber: i + 1,
      baseBudget: baseDailyBudget,
      carryIn,
      available,
      spent,
      remaining,
      carryOut,
      isToday,
      isPast,
      isFuture,
      status,
    };
    days.push(row);
    if (isToday) {
      todayLedger = row;
      todayDayIndex = i + 1;
    }
    carry = carryOut;
  }

  // Fallback if todayIso was somehow outside resolved cycle
  if (!todayLedger) {
    todayLedger = days[days.length - 1];
    todayDayIndex = days.length;
  }

  const daysRemaining = Math.max(0, daysInCycle - todayDayIndex);
  const todayCarryIn = todayLedger.carryIn;
  const todayBudgetAvailable = todayLedger.available;
  const todaySpent = todayLedger.spent;
  const todayRemaining = todayLedger.remaining;

  // Tomorrow's exact projected budget: baseDailyBudget + today's remaining (positive rolls over, negative deducts!)
  const tomorrowProjectedBudget = round2(baseDailyBudget + todayRemaining);

  const totalSpentCycle = round2(cycleExpenses.reduce((s, e) => s + Math.max(0, e.amount), 0));
  const totalRemainingCycle = round2(spendingThird - totalSpentCycle);

  let essentialSpent = 0;
  let optionalSpent = 0;
  let unnecessarySpent = 0;
  for (const e of cycleExpenses) {
    if (e.necessity === 'essential') essentialSpent += e.amount;
    else if (e.necessity === 'unnecessary' || e.aiFlag) unnecessarySpent += e.amount;
    else optionalSpent += e.amount;
  }

  // Multi-wallet tracking statistics
  const totalWalletsBalance = round2(wallets.reduce((s, w) => s + (Number(w.balance) || 0), 0));
  const walletStats: WalletSpendStat[] = wallets.map((w) => {
    const wTx = cycleExpenses.filter((e) => e.walletId === w.id);
    const spentInCycle = round2(wTx.reduce((s, e) => s + e.amount, 0));
    const spentToday = round2(wTx.filter((e) => e.dateIso === todayIso).reduce((s, e) => s + e.amount, 0));
    return {
      walletId: w.id,
      name: w.name,
      kind: w.kind,
      color: w.color,
      balance: round2(w.balance),
      spentInCycle,
      spentToday,
      txCount: wTx.length,
    };
  });

  return {
    config,
    cycleStartIso: startIso,
    cycleEndIso: endIso,
    todayIso,
    daysInCycle,
    todayDayIndex,
    daysRemaining,
    investmentBaseThird,
    obligationsThird,
    obligationsActualTotal,
    unusedObligationsToInvestment,
    obligationsOverflow,
    investmentTotal,
    spendingThird,
    baseDailyBudget,
    todayCarryIn,
    todayBudgetAvailable,
    todaySpent,
    todayRemaining,
    tomorrowProjectedBudget,
    totalSpentCycle,
    totalRemainingCycle,
    essentialSpent: round2(essentialSpent),
    optionalSpent: round2(optionalSpent),
    unnecessarySpent: round2(unnecessarySpent),
    totalWalletsBalance,
    walletStats,
    days,
  };
}

const IMPULSE_KEYWORDS =
  /(قهو|كوفي|ستاربكس|حلا|دونات|شيبس|ببسي|مشروب|توصيل|هنقر|جاهز|كيتا|تطبيق\s*توصيل|سكن|لعبه|لعبة|شحن\s*لعبة|فيب|دخان|اكسسوار|تجميل|عطر|ساعة|سينما|ترفيه|اشتراك\s*غير|coffee|starbucks|delivery|snack|game|skin|impulse)/i;

/**
 * Instant deterministic analyzer for unnecessary purchases (also acts as zero-latency fallback when AI is offline).
 */
export function analyzeUnnecessarySpendLocal(
  expenses: BudgetExpenseDto[],
  baseDailyBudget: number,
  currency = 'ر.س'
): UnnecessarySpendAnalysisDto {
  const items: UnnecessarySpendItem[] = [];
  const totalSpent = expenses.reduce((s, e) => s + e.amount, 0);

  // Track frequency of repeated small discretionary purchases
  const titleCounts = new Map<string, number>();
  for (const e of expenses) {
    const key = e.title.trim().toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
  }

  for (const e of expenses) {
    if (e.necessity === 'essential') continue;
    let reason = e.aiReason || '';
    const lowerKey = e.title.trim().toLowerCase();
    const repeated = (titleCounts.get(lowerKey) || 0) >= 3;

    if (e.necessity === 'unnecessary' || e.aiFlag) {
      reason = reason || 'مصنّف كمصروف غير ضروري — يمكن توفيره وإضافته للاستثمار.';
    } else if (IMPULSE_KEYWORDS.test(`${e.title} ${e.category} ${e.notes}`)) {
      reason = 'شراء كمالي أو توصيل/قهوة متكررة تستهلك ميزانيتك اليومية بصمت.';
    } else if (repeated && e.amount <= Math.max(80, baseDailyBudget)) {
      reason = `تكرّر هذا الشراء ${titleCounts.get(lowerKey)} مرات هذا الشهر وتأثيره التراكمي واضح.`;
    } else if (baseDailyBudget > 0 && e.amount > baseDailyBudget * 1.4 && e.necessity === 'optional') {
      reason = `تجاوز وحده ميزانية اليوم الأساسية (${round2(baseDailyBudget)} ${currency}) وسحب من الأيام القادمة.`;
    }

    if (reason) {
      items.push({
        expenseId: e.id,
        title: e.title,
        amount: round2(e.amount),
        dateIso: e.dateIso,
        category: e.category,
        reason,
      });
    }
  }

  items.sort((a, b) => b.amount - a.amount);
  const totalUnnecessary = round2(items.reduce((s, x) => s + x.amount, 0));
  const percentOfSpending = totalSpent > 0 ? Math.round((totalUnnecessary / totalSpent) * 100) : 0;
  const potentialYearlyInvestment = round2(totalUnnecessary * 12);

  const summaryAr =
    items.length === 0
      ? 'ممتاز جدًا! لم نرصد مشتريات غير ضرورية هذا الشهر — التزامك بالميزانية رائع.'
      : `رصدنا ${items.length} مشتريات غير ضرورية بإجمالي ${totalUnnecessary} ${currency} (${percentOfSpending}% من مصروفك هذا الشهر).`;

  const adviceAr =
    items.length === 0
      ? 'استمر بنفس الانضباط وحوّل أي فائض في نهاية الشهر مباشرة إلى ثلث الاستثمار.'
      : `لو قلّصت هذه المشتريات غير الضرورية، ستوفر قرابة ${potentialYearlyInvestment.toLocaleString('ar-SA')} ${currency} سنويًا تُضاف لثلث الاستثمار.`;

  return {
    totalUnnecessary,
    itemCount: items.length,
    percentOfSpending,
    potentialYearlyInvestment,
    summaryAr,
    adviceAr,
    items,
    source: 'rules',
    analyzedAt: new Date().toISOString(),
  };
}
