import { describe, expect, it } from 'vitest';
import {
  analyzeUnnecessarySpendLocal,
  computeSmartBudgetSummary,
  type BudgetConfigDto,
  type BudgetExpenseDto,
  type BudgetObligationDto,
  type BudgetWalletDto,
} from './budget.js';

const baseConfig: BudgetConfigDto = {
  monthlySalary: 1800, // 600 invest, 600 obligations, 600 spending -> in a 30-day month = 20/day!
  currency: 'ر.س',
  cycleStartDay: 1,
  updatedAt: '2026-04-01T00:00:00.000Z',
};

const sampleWallets: BudgetWalletDto[] = [
  {
    id: 'w1',
    name: 'الراجحي',
    kind: 'bank',
    balance: 3000,
    color: '#0ea5e9',
    icon: 'landmark',
    isDefault: true,
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
  },
  {
    id: 'w2',
    name: 'STC Pay',
    kind: 'digital',
    balance: 500,
    color: '#8b5cf6',
    icon: 'smartphone',
    isDefault: false,
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
  },
];

describe('Smart 1/3 Salary & Daily Rollover Budget Engine', () => {
  it('splits salary into exact thirds and redirects unused obligations to investment when there are no obligations', () => {
    const res = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations: [],
      expenses: [],
      todayIso: '2026-04-01', // April has 30 days -> 600 / 30 = 20/day
    });

    expect(res.investmentBaseThird).toBe(600);
    expect(res.obligationsThird).toBe(600);
    expect(res.obligationsActualTotal).toBe(0);
    expect(res.unusedObligationsToInvestment).toBe(600);
    expect(res.investmentTotal).toBe(1200);
    expect(res.spendingThird).toBe(600);
    expect(res.daysInCycle).toBe(30);
    expect(res.baseDailyBudget).toBe(20);
    expect(res.todayBudgetAvailable).toBe(20);
    expect(res.tomorrowProjectedBudget).toBe(40);
  });

  it('redirects only the leftover part of obligations third to investment when obligations exist', () => {
    const obligations: BudgetObligationDto[] = [
      {
        id: 'ob1',
        title: 'فاتورة جوال',
        amount: 200,
        category: 'فواتير',
        walletId: 'w1',
        active: true,
        createdAt: '2026-04-01T00:00:00.000Z',
      },
    ];
    const res = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations,
      expenses: [],
      todayIso: '2026-04-01',
    });

    expect(res.obligationsActualTotal).toBe(200);
    expect(res.unusedObligationsToInvestment).toBe(400);
    expect(res.investmentTotal).toBe(1000);
    expect(res.obligationsOverflow).toBe(0);
  });

  it('deducts overspend from tomorrow (budget 20, spend 30 -> tomorrow becomes 10)', () => {
    const expenses: BudgetExpenseDto[] = [
      {
        id: 'e1',
        walletId: 'w2',
        title: 'قهوة وحلا',
        amount: 30,
        category: 'مقاهي',
        necessity: 'unnecessary',
        dateIso: '2026-04-01',
        notes: '',
        aiFlag: false,
        aiReason: null,
        createdAt: '2026-04-01T10:00:00.000Z',
      },
    ];

    const day1 = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations: [],
      expenses,
      todayIso: '2026-04-01',
    });

    expect(day1.baseDailyBudget).toBe(20);
    expect(day1.todayBudgetAvailable).toBe(20);
    expect(day1.todaySpent).toBe(30);
    expect(day1.todayRemaining).toBe(-10);
    expect(day1.tomorrowProjectedBudget).toBe(10);

    // On Day 2 itself, available budget is exactly 10!
    const day2 = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations: [],
      expenses,
      todayIso: '2026-04-02',
    });
    expect(day2.todayCarryIn).toBe(-10);
    expect(day2.todayBudgetAvailable).toBe(10);
  });

  it('accumulates unspent days forward across the month (3 unspent days -> day 4 has 80)', () => {
    const day4 = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations: [],
      expenses: [],
      todayIso: '2026-04-04',
    });

    expect(day4.todayCarryIn).toBe(60);
    expect(day4.todayBudgetAvailable).toBe(80);
    expect(day4.tomorrowProjectedBudget).toBe(100);
  });

  it('tracks multi-wallet balances and detects unnecessary impulse purchases', () => {
    const expenses: BudgetExpenseDto[] = [
      {
        id: 'e1',
        walletId: 'w1',
        title: 'بنزين سيارة',
        amount: 80,
        category: 'مواصلات',
        necessity: 'essential',
        dateIso: '2026-04-01',
        notes: '',
        aiFlag: false,
        aiReason: null,
        createdAt: '2026-04-01T08:00:00.000Z',
      },
      {
        id: 'e2',
        walletId: 'w2',
        title: 'ستاربكس قهوة مثلجة',
        amount: 28,
        category: 'مقاهي',
        necessity: 'optional',
        dateIso: '2026-04-01',
        notes: '',
        aiFlag: false,
        aiReason: null,
        createdAt: '2026-04-01T12:00:00.000Z',
      },
    ];

    const summary = computeSmartBudgetSummary({
      config: baseConfig,
      wallets: sampleWallets,
      obligations: [],
      expenses,
      todayIso: '2026-04-01',
    });

    expect(summary.totalWalletsBalance).toBe(3500);
    const stcStat = summary.walletStats.find((w) => w.walletId === 'w2');
    expect(stcStat?.spentToday).toBe(28);

    const audit = analyzeUnnecessarySpendLocal(expenses, summary.baseDailyBudget);
    expect(audit.itemCount).toBe(1);
    expect(audit.totalUnnecessary).toBe(28);
    expect(audit.items[0].title).toContain('ستاربكس');
  });

  it('dynamically divides live card balance across remaining days and recalculates on spending or incoming transfers', () => {
    const walletCfg: BudgetConfigDto = {
      monthlySalary: 0,
      currency: 'ر.س',
      cycleStartDay: 1,
      budgetMode: 'wallets',
      applyThirdsToWallets: false,
      updatedAt: '2026-04-21T00:00:00.000Z',
    };
    const barqWallet: BudgetWalletDto[] = [
      {
        id: 'barq',
        name: 'برق (Barq)',
        kind: 'digital',
        balance: 500, // 500 SAR left for 10 remaining days (April 21..30) -> 50 SAR/day!
        color: '#0ea5e9',
        icon: 'smartphone',
        isDefault: true,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-21T00:00:00.000Z',
      },
    ];

    // 1. Start of day: 500 / 10 days = 50/day
    const initial = computeSmartBudgetSummary({
      config: walletCfg,
      wallets: barqWallet,
      obligations: [],
      expenses: [],
      todayIso: '2026-04-21',
    });
    expect(initial.todayBudgetAvailable).toBe(50);
    expect(initial.todayRemaining).toBe(50);
    expect(initial.tomorrowProjectedBudget).toBe(55.56);

    // 2. Spend 60 today -> balance drops to 440 -> todayRemaining = -10, tomorrow drops to 440/9 = 48.89
    const afterOverspend = computeSmartBudgetSummary({
      config: walletCfg,
      wallets: [{ ...barqWallet[0], balance: 440 }],
      obligations: [],
      expenses: [
        {
          id: 'e1',
          walletId: 'barq',
          title: 'عشاء',
          amount: 60,
          category: 'مطاعم',
          necessity: 'optional',
          dateIso: '2026-04-21',
          notes: '',
          aiFlag: false,
          aiReason: null,
          createdAt: '2026-04-21T12:00:00.000Z',
        },
      ],
      todayIso: '2026-04-21',
    });
    expect(afterOverspend.todayBudgetAvailable).toBe(50);
    expect(afterOverspend.todayRemaining).toBe(-10);
    expect(afterOverspend.tomorrowProjectedBudget).toBe(48.89);

    // 3. Incoming transfer +200 -> balance jumps to 640 -> instantly recalculates today to 70, remaining +10, tomorrow 71.11!
    const afterTransferIn = computeSmartBudgetSummary({
      config: walletCfg,
      wallets: [{ ...barqWallet[0], balance: 640 }],
      obligations: [],
      expenses: [
        {
          id: 'e1',
          walletId: 'barq',
          title: 'عشاء',
          amount: 60,
          category: 'مطاعم',
          necessity: 'optional',
          dateIso: '2026-04-21',
          notes: '',
          aiFlag: false,
          aiReason: null,
          createdAt: '2026-04-21T12:00:00.000Z',
        },
      ],
      todayIso: '2026-04-21',
    });
    expect(afterTransferIn.todayBudgetAvailable).toBe(70);
    expect(afterTransferIn.todayRemaining).toBe(10);
    expect(afterTransferIn.tomorrowProjectedBudget).toBe(71.11);

    // 4. Verify weekly budget summary has all 7 days (Sunday..Saturday) & savings projections for tomorrow and next week
    expect(afterTransferIn.weekly.days.length).toBe(7);
    expect(afterTransferIn.weekly.days[0].dayNameAr).toBe('الأحد');
    expect(afterTransferIn.weekly.days[6].dayNameAr).toBe('السبت');
    expect(afterTransferIn.weekly.weeklySpent).toBe(60);
    expect(afterTransferIn.weekly.weeklyRemaining).toBeGreaterThan(0);
    expect(afterTransferIn.weekly.ifSavedTodayTomorrow).toBe(71.11);
    expect(afterTransferIn.weekly.ifSavedWeekNextWeek).toBeGreaterThan(0);
    expect(afterTransferIn.weekly.ifSavedWeekNextWeekDaily).toBeGreaterThan(0);
  });
});
