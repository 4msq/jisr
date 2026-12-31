export type WalletKind = 'bank' | 'digital' | 'cash' | 'card' | 'investment';
export type ExpenseNecessity = 'essential' | 'optional' | 'unnecessary';
export type BudgetMode = 'wallets' | 'salary';

export interface BudgetConfigDto {
  monthlySalary: number;
  currency: string;
  cycleStartDay: number; // 1..28
  budgetMode?: BudgetMode;
  applyThirdsToWallets?: boolean;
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

export interface BudgetWeekDayItem {
  dateIso: string;
  dayNameAr: string;
  shortDate: string; // DD/MM
  allocated: number;
  spent: number;
  remaining: number;
  isToday: boolean;
  isPast: boolean;
  isFuture: boolean;
  status: 'saved' | 'ok' | 'over' | 'future';
}

export interface BudgetWeeklySummaryDto {
  weekStartIso: string;
  weekEndIso: string;
  weeklyBudget: number;
  weeklySpent: number;
  weeklyRemaining: number;
  progressPct: number;
  // Projections if user saves the rest of today / the rest of this week:
  ifSavedTodayTomorrow: number;
  ifSavedWeekNextWeek: number;
  ifSavedWeekNextWeekDaily: number;
  nextWeekDaysCount: number;
  days: BudgetWeekDayItem[];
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
  // Weekly Budget Breakdown (Sunday .. Saturday)
  weekly: BudgetWeeklySummaryDto;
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

const ARABIC_WEEKDAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'] as const;

function buildWeeklySummary(params: {
  todayIso: string;
  mode: BudgetMode;
  baseDailyBudget: number;
  todayBudgetAvailable: number;
  todayRemaining: number;
  tomorrowProjectedBudget: number;
  effectiveRemainingPool: number;
  daysRemainingInCycle: number;
  cycleDays: BudgetDayLedger[];
  allExpenses: BudgetExpenseDto[];
}): BudgetWeeklySummaryDto {
  const {
    todayIso,
    mode,
    baseDailyBudget,
    todayBudgetAvailable,
    todayRemaining,
    tomorrowProjectedBudget,
    effectiveRemainingPool,
    daysRemainingInCycle,
    cycleDays,
    allExpenses,
  } = params;

  const [y, m, d] = todayIso.split('-').map(Number);
  const todayUtc = new Date(Date.UTC(y, m - 1, d));
  const dow = todayUtc.getUTCDay(); // 0 = Sunday .. 6 = Saturday
  const weekStartIso = addDaysUtc(todayIso, -dow);
  const weekEndIso = addDaysUtc(weekStartIso, 6);

  const cycleByDate = new Map(cycleDays.map((row) => [row.dateIso, row]));
  const spentByDate = new Map<string, number>();
  for (const e of allExpenses) {
    if (e.dateIso >= weekStartIso && e.dateIso <= weekEndIso) {
      spentByDate.set(e.dateIso, round2((spentByDate.get(e.dateIso) || 0) + Math.max(0, e.amount)));
    }
  }

  const weekDays: BudgetWeekDayItem[] = [];
  let weeklySpent = 0;
  let futureDaysCount = 0;

  for (let i = 0; i < 7; i++) {
    const dateIso = addDaysUtc(weekStartIso, i);
    const [, mm, dd] = dateIso.split('-');
    const isToday = dateIso === todayIso;
    const isPast = dateIso < todayIso;
    const isFuture = dateIso > todayIso;
    if (isFuture) futureDaysCount++;

    const cycleRow = cycleByDate.get(dateIso);
    const spent = spentByDate.get(dateIso) || 0;
    weeklySpent = round2(weeklySpent + spent);

    let allocated: number;
    let remaining: number;
    let status: BudgetWeekDayItem['status'];

    if (isToday) {
      allocated = todayBudgetAvailable;
      remaining = todayRemaining;
      status = remaining < 0 ? 'over' : spent === 0 || remaining >= allocated * 0.5 ? 'saved' : 'ok';
    } else if (isFuture) {
      allocated = mode === 'wallets' ? tomorrowProjectedBudget : baseDailyBudget;
      remaining = round2(allocated - spent);
      status = 'future';
    } else if (cycleRow) {
      allocated = cycleRow.available;
      remaining = cycleRow.remaining;
      status = cycleRow.status;
    } else {
      allocated = baseDailyBudget;
      remaining = round2(allocated - spent);
      status = remaining < 0 ? 'over' : spent === 0 ? 'saved' : 'ok';
    }

    weekDays.push({
      dateIso,
      dayNameAr: ARABIC_WEEKDAYS[i],
      shortDate: `${Number(dd)}/${Number(mm)}`,
      allocated: round2(allocated),
      spent: round2(spent),
      remaining: round2(remaining),
      isToday,
      isPast,
      isFuture,
      status,
    });
  }

  let weeklyRemaining: number;
  let weeklyBudget: number;
  if (mode === 'wallets') {
    const projectedRestOfWeek = round2(todayRemaining + futureDaysCount * tomorrowProjectedBudget);
    // Remaining for this week cannot exceed total remaining card balance when positive
    weeklyRemaining =
      projectedRestOfWeek > 0
        ? round2(Math.min(Math.max(0, effectiveRemainingPool), projectedRestOfWeek))
        : projectedRestOfWeek;
    weeklyBudget = round2(Math.max(0, weeklySpent + Math.max(0, weeklyRemaining)));
  } else {
    weeklyBudget = round2(baseDailyBudget * 7);
    weeklyRemaining = round2(weeklyBudget - weeklySpent);
  }

  const progressPct =
    weeklyBudget > 0 ? Math.min(100, Math.max(0, Math.round((weeklySpent / weeklyBudget) * 100))) : 0;

  // Projections:
  // 1) If user stops spending for the rest of today -> what they will have tomorrow
  const ifSavedTodayTomorrow = round2(tomorrowProjectedBudget);

  // 2) If user saves the rest of this week -> what they will have next week!
  let ifSavedWeekNextWeek: number;
  let nextWeekDaysCount = 7;
  if (mode === 'wallets') {
    const daysAfterThisWeek = Math.max(0, daysRemainingInCycle - futureDaysCount);
    if (daysAfterThisWeek > 0) {
      nextWeekDaysCount = Math.min(7, daysAfterThisWeek);
      const dailyAfterThisWeek = effectiveRemainingPool / daysAfterThisWeek;
      ifSavedWeekNextWeek = round2(dailyAfterThisWeek * nextWeekDaysCount);
    } else {
      // Last week of the month: all unspent balance carries forward as surplus into next month's first week
      nextWeekDaysCount = 7;
      ifSavedWeekNextWeek = round2(Math.max(0, effectiveRemainingPool));
    }
  } else {
    nextWeekDaysCount = 7;
    ifSavedWeekNextWeek = round2(baseDailyBudget * 7 + weeklyRemaining);
  }
  const ifSavedWeekNextWeekDaily =
    nextWeekDaysCount > 0 ? round2(ifSavedWeekNextWeek / nextWeekDaysCount) : 0;

  return {
    weekStartIso,
    weekEndIso,
    weeklyBudget,
    weeklySpent,
    weeklyRemaining,
    progressPct,
    ifSavedTodayTomorrow,
    ifSavedWeekNextWeek,
    ifSavedWeekNextWeekDaily,
    nextWeekDaysCount,
    days: weekDays,
  };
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
  const daysLeftIncludingToday = Math.max(1, daysInCycle - todayDayIndex + 1);
  const totalSpentCycle = round2(cycleExpenses.reduce((s, e) => s + Math.max(0, e.amount), 0));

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

  // Live Card/Wallet Balance Mode:
  // Divides the ACTUAL live balance currently in the user's card(s) across the remaining days of the cycle!
  // Automatically recalculates whenever money is spent, transferred out, or received via incoming transfer!
  if (config.budgetMode === 'wallets') {
    const todaySpentLive = todayLedger.spent;
    const liveBalanceNow = Math.max(0, totalWalletsBalance);
    const applyThirds = Boolean(config.applyThirdsToWallets);

    const effectiveRemainingPool = applyThirds
      ? round2(liveBalanceNow / 3)
      : liveBalanceNow;
    const poolAtStartOfToday = round2(effectiveRemainingPool + todaySpentLive);
    const todayAvailableLive = round2(poolAtStartOfToday / daysLeftIncludingToday);
    const todayRemainingLive = round2(todayAvailableLive - todaySpentLive);
    const tomorrowProjectedLive =
      daysRemaining > 0 ? round2(effectiveRemainingPool / daysRemaining) : 0;

    // Update today & future day projections in the timeline to reflect live card-balance division
    for (const d of days) {
      if (d.isToday) {
        d.baseBudget = todayAvailableLive;
        d.carryIn = 0;
        d.available = todayAvailableLive;
        d.remaining = todayRemainingLive;
        d.carryOut = todayRemainingLive;
        d.status = todayRemainingLive < 0 ? 'over' : d.spent === 0 || todayRemainingLive >= todayAvailableLive * 0.5 ? 'saved' : 'ok';
      } else if (d.isFuture) {
        d.baseBudget = tomorrowProjectedLive;
        d.carryIn = 0;
        d.available = tomorrowProjectedLive;
        d.remaining = tomorrowProjectedLive;
        d.carryOut = tomorrowProjectedLive;
        d.status = 'future';
      }
    }

    const walletInvestBase = applyThirds ? round2(liveBalanceNow / 3) : 0;
    const walletObligThird = applyThirds ? round2(liveBalanceNow / 3) : 0;
    const walletUnusedOblig = applyThirds ? round2(Math.max(0, walletObligThird - obligationsActualTotal)) : 0;
    const walletObligOver = applyThirds ? round2(Math.max(0, obligationsActualTotal - walletObligThird)) : 0;

    const weekly = buildWeeklySummary({
      todayIso,
      mode: 'wallets',
      baseDailyBudget: todayAvailableLive,
      todayBudgetAvailable: todayAvailableLive,
      todayRemaining: todayRemainingLive,
      tomorrowProjectedBudget: tomorrowProjectedLive,
      effectiveRemainingPool,
      daysRemainingInCycle: daysRemaining,
      cycleDays: days,
      allExpenses: expenses,
    });

    return {
      config,
      cycleStartIso: startIso,
      cycleEndIso: endIso,
      todayIso,
      daysInCycle,
      todayDayIndex,
      daysRemaining,
      investmentBaseThird: walletInvestBase,
      obligationsThird: walletObligThird,
      obligationsActualTotal,
      unusedObligationsToInvestment: walletUnusedOblig,
      obligationsOverflow: walletObligOver,
      investmentTotal: round2(walletInvestBase + walletUnusedOblig),
      spendingThird: effectiveRemainingPool,
      baseDailyBudget: todayAvailableLive,
      todayCarryIn: 0,
      todayBudgetAvailable: todayAvailableLive,
      todaySpent: todaySpentLive,
      todayRemaining: todayRemainingLive,
      tomorrowProjectedBudget: tomorrowProjectedLive,
      totalSpentCycle,
      totalRemainingCycle: effectiveRemainingPool,
      essentialSpent: round2(essentialSpent),
      optionalSpent: round2(optionalSpent),
      unnecessarySpent: round2(unnecessarySpent),
      totalWalletsBalance,
      walletStats,
      days,
      weekly,
    };
  }

  const todayCarryIn = todayLedger.carryIn;
  const todayBudgetAvailable = todayLedger.available;
  const todaySpent = todayLedger.spent;
  const todayRemaining = todayLedger.remaining;

  // Tomorrow's exact projected budget: baseDailyBudget + today's remaining (positive rolls over, negative deducts!)
  const tomorrowProjectedBudget = round2(baseDailyBudget + todayRemaining);
  const totalRemainingCycle = round2(spendingThird - totalSpentCycle);

  const weekly = buildWeeklySummary({
    todayIso,
    mode: 'salary',
    baseDailyBudget,
    todayBudgetAvailable,
    todayRemaining,
    tomorrowProjectedBudget,
    effectiveRemainingPool: totalRemainingCycle,
    daysRemainingInCycle: daysRemaining,
    cycleDays: days,
    allExpenses: expenses,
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
    weekly,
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
