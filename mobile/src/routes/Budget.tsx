import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Wallet,
  TrendingUp,
  Receipt,
  Coins,
  Plus,
  Trash2,
  Sparkles,
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CalendarDays,
  Check,
  Edit3,
  ShieldCheck,
  CreditCard,
  Landmark,
  Smartphone,
  Banknote,
  Zap,
  Copy,
  MessageSquareText,
} from 'lucide-react';
import type {
  BudgetExpenseDto,
  BudgetObligationDto,
  BudgetSummaryDto,
  BudgetWalletDto,
  ExpenseNecessity,
  UnnecessarySpendAnalysisDto,
  WalletKind,
} from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';
import { hapticTap } from '../ui/routes';

interface BudgetIncomeItem {
  id: string;
  walletId: string | null;
  walletName: string | null;
  title: string;
  amount: number;
  dateIso: string;
  notes: string;
  createdAt: string;
}

interface BudgetOverviewResponse {
  ok: boolean;
  summary: BudgetSummaryDto;
  wallets: BudgetWalletDto[];
  obligations: BudgetObligationDto[];
  expenses: BudgetExpenseDto[];
  incomes?: BudgetIncomeItem[];
  localAudit?: UnnecessarySpendAnalysisDto;
}

const EXPENSE_PRESETS: Array<{ title: string; amount: number; category: string; necessity: ExpenseNecessity; emoji: string }> = [
  { title: 'قهوة مختصة', amount: 18, category: 'مقاهي', necessity: 'unnecessary', emoji: '☕' },
  { title: 'غداء / مطعم', amount: 35, category: 'مطاعم', necessity: 'optional', emoji: '🍽️' },
  { title: 'توصيل طلبات', amount: 45, category: 'توصيل', necessity: 'unnecessary', emoji: '🛵' },
  { title: 'بنزين', amount: 60, category: 'مواصلات', necessity: 'essential', emoji: '⛽' },
  { title: 'بقالة', amount: 40, category: 'تموين', necessity: 'essential', emoji: '🛒' },
];

const WALLET_COLORS = ['#0ea5e9', '#8b5cf6', '#10b981', '#f59e0b', '#ec4899', '#3b82f6'];

const WALLET_KIND_LABEL: Record<WalletKind, string> = {
  bank: 'حساب بنكي',
  digital: 'محفظة رقمية',
  card: 'بطاقة / مدى',
  cash: 'كاش',
  investment: 'محفظة استثمار',
};

function WalletIcon({ kind }: { kind: WalletKind }) {
  switch (kind) {
    case 'bank':
      return <Landmark size={18} />;
    case 'digital':
      return <Smartphone size={18} />;
    case 'card':
      return <CreditCard size={18} />;
    case 'investment':
      return <TrendingUp size={18} />;
    default:
      return <Banknote size={18} />;
  }
}

function fmtMoney(n: number, currency = 'ر.س'): string {
  const rounded = Math.round(n * 100) / 100;
  const formatted = rounded.toLocaleString('en-US', {
    minimumFractionDigits: rounded % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${formatted} ${currency}`;
}

export const BudgetPage: React.FC = () => {
  const viewerTz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh', []);

  const [data, setData] = useState<BudgetOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Salary editor
  const [editingSalary, setEditingSalary] = useState(false);
  const [salaryInput, setSalaryInput] = useState('');
  const [cycleDayInput, setCycleDayInput] = useState('1');
  const [savingSalary, setSavingSalary] = useState(false);

  // Expense form
  const [showExpenseForm, setShowExpenseForm] = useState(false);
  const [expTitle, setExpTitle] = useState('');
  const [expAmount, setExpAmount] = useState('');
  const [expCategory, setExpCategory] = useState('عام');
  const [expNecessity, setExpNecessity] = useState<ExpenseNecessity>('optional');
  const [expWalletId, setExpWalletId] = useState<string>('');
  const [savingExpense, setSavingExpense] = useState(false);

  // Wallet form / inline balance edit
  const [showWalletForm, setShowWalletForm] = useState(false);
  const [wName, setWName] = useState('');
  const [wKind, setWKind] = useState<WalletKind>('digital');
  const [wBalance, setWBalance] = useState('');
  const [wColor, setWColor] = useState(WALLET_COLORS[0]);
  const [editingWalletId, setEditingWalletId] = useState<string | null>(null);
  const [editingWalletBal, setEditingWalletBal] = useState('');

  // Obligation form
  const [showObligForm, setShowObligForm] = useState(false);
  const [obTitle, setObTitle] = useState('');
  const [obAmount, setObAmount] = useState('');

  // Timeline day inspector
  const [selectedDayIso, setSelectedDayIso] = useState<string | null>(null);

  // Expenses filter
  const [expFilter, setExpFilter] = useState<'today' | 'all' | 'unnecessary' | 'incomes'>('today');

  // AI unnecessary spend analysis
  const [analysis, setAnalysis] = useState<UnnecessarySpendAnalysisDto | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  // Automatic real-time payment tracking (Apple Pay + Saudi Bank SMS)
  const [autoTrackOpen, setAutoTrackOpen] = useState(false);
  const [autoWebhookUrl, setAutoWebhookUrl] = useState('');
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [smsPasteInput, setSmsPasteInput] = useState('');
  const [smsTesting, setSmsTesting] = useState(false);
  const [smsResultMsg, setSmsResultMsg] = useState<string | null>(null);
  const [liveToast, setLiveToast] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      let res = await apiFetch<BudgetOverviewResponse>(
        `/api/budget/overview?tz=${encodeURIComponent(viewerTz)}`
      );

      // Self-healing cloud backup: if cloud server restarted fresh (salary=0 & 0 expenses),
      // automatically restore the phone's saved budget snapshot!
      if (res.summary.config.monthlySalary <= 0 && res.expenses.length === 0) {
        try {
          const rawSnap = localStorage.getItem('jisr_budget_snapshot_v1');
          if (rawSnap) {
            const snap = JSON.parse(rawSnap) as {
              config?: BudgetOverviewResponse['summary']['config'];
              wallets?: BudgetWalletDto[];
              obligations?: BudgetObligationDto[];
              expenses?: BudgetExpenseDto[];
            };
            if (snap?.config && Number(snap.config.monthlySalary) > 0) {
              const restored = await apiFetch<BudgetOverviewResponse & { restored?: boolean }>(
                '/api/budget/sync-restore',
                {
                  method: 'POST',
                  body: JSON.stringify({ ...snap, tz: viewerTz }),
                }
              );
              if (restored?.restored && restored.summary) {
                res = restored;
              }
            }
          }
        } catch {
          // ignore snapshot parse errors
        }
      } else {
        // Mirror non-empty budget data locally on the phone for zero-loss cloud resilience
        try {
          localStorage.setItem(
            'jisr_budget_snapshot_v1',
            JSON.stringify({
              config: res.summary.config,
              wallets: res.wallets,
              obligations: res.obligations,
              expenses: res.expenses,
            })
          );
        } catch {
          // ignore quota errors
        }
      }

      setData(res);
      setError(null);
      if (res.localAudit) {
        setAnalysis((prev) => (prev?.source === 'ai' ? prev : res.localAudit!));
      }
      if (!expWalletId && res.wallets.length > 0) {
        setExpWalletId(res.wallets[0].id);
      }
      if (res.summary.config.budgetMode === 'salary' && res.summary.config.monthlySalary <= 0) {
        setEditingSalary(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تحميل بيانات الميزانية');
    } finally {
      setLoading(false);
    }
  }, [viewerTz, expWalletId]);

  useEffect(() => {
    void loadOverview();
    void apiFetch<{ ok: boolean; webhookUrl: string; shortcutKey?: string }>('/api/budget/auto-track/config')
      .then((res) => {
        if (res.webhookUrl) setAutoWebhookUrl(res.webhookUrl);
        if (res.shortcutKey) {
          try {
            localStorage.setItem('jisr_shortcut_key_backup_v1', res.shortcutKey);
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {});
  }, [loadOverview]);

  const summary = data?.summary;
  const currency = summary?.config.currency || 'ر.س';

  // Real-time live refresh the instant Apple Pay or Bank SMS auto-records a payment!
  useEffect(() => {
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'budget.updated') {
        void loadOverview();
        setLiveToast(
          msg.noticeTitle && msg.noticeBody
            ? `${msg.noticeTitle} — ${msg.noticeBody}`
            : `⚡ تم خصم ${msg.amount} ${currency} (${msg.title}) · باقي لك اليوم: ${msg.todayRemaining} ${currency}`
        );
        window.setTimeout(() => setLiveToast(null), 7500);
      }
    });
  }, [loadOverview, currency]);

  const handleCopyWebhook = async () => {
    if (!autoWebhookUrl) return;
    hapticTap(8);
    try {
      await navigator.clipboard.writeText(autoWebhookUrl);
      setCopiedWebhook(true);
      window.setTimeout(() => setCopiedWebhook(false), 2200);
    } catch {
      // ignore
    }
  };

  const handleIngestSmsText = async (rawOverride?: string) => {
    const raw = (rawOverride ?? smsPasteInput).trim();
    if (!raw) return;
    setSmsTesting(true);
    setSmsResultMsg(null);
    hapticTap(10);
    try {
      const res = await apiFetch<{
        ok: boolean;
        recorded?: boolean;
        duplicate?: boolean;
        ignored?: boolean;
        direction?: 'expense' | 'transfer_out' | 'transfer_in';
        reason?: string;
        message?: string;
        matchedWalletName?: string | null;
        notification?: { title: string; body: string };
        parsed?: { amount: number; merchant: string; category: string; direction?: string };
      }>('/api/budget/auto-track/test', {
        method: 'POST',
        body: JSON.stringify({ rawText: raw, source: 'paste', tz: viewerTz }),
      });
      if (res.recorded && res.parsed) {
        if (res.direction === 'transfer_in') {
          setSmsResultMsg(
            `💚 ${res.notification?.title || `وصلتك حوالة واردة +${res.parsed.amount} ${currency}`} — ${res.notification?.body || `أُضيفت إلى ${res.matchedWalletName || 'المحفظة'}`}`
          );
        } else {
          setSmsResultMsg(
            `✅ ${res.notification?.title || `تم الخصم فورًا: ${res.parsed.amount} ${currency}`} — ${res.notification?.body || `${res.parsed.merchant} من ${res.matchedWalletName || 'المحفظة'}`}`
          );
        }
        setSmsPasteInput('');
        await loadOverview();
      } else if (res.duplicate) {
        setSmsResultMsg(`🛡️ ${res.message || 'عملية مكررة — تم منع الخصم مرتين تلقائيًا'}`);
      } else {
        setSmsResultMsg(`ℹ️ ${res.reason || 'لم يتم اعتبار الرسالة عملية خصم'}`);
      }
    } catch (err) {
      setSmsResultMsg(err instanceof Error ? err.message : 'تعذّر تحليل الرسالة');
    } finally {
      setSmsTesting(false);
    }
  };

  const handleSwitchBudgetMode = async (mode: 'wallets' | 'salary') => {
    hapticTap(8);
    try {
      await apiFetch('/api/budget/config', {
        method: 'PUT',
        body: JSON.stringify({ budgetMode: mode, tz: viewerTz }),
      });
      if (mode === 'salary' && (summary?.config.monthlySalary || 0) <= 0) {
        setEditingSalary(true);
      } else {
        setEditingSalary(false);
      }
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تغيير وضع الحسبة');
    }
  };

  const handleToggleThirdsOnWallets = async () => {
    if (!summary) return;
    hapticTap(6);
    await apiFetch('/api/budget/config', {
      method: 'PUT',
      body: JSON.stringify({
        budgetMode: 'wallets',
        applyThirdsToWallets: !summary.config.applyThirdsToWallets,
        tz: viewerTz,
      }),
    });
    await loadOverview();
  };

  const handleSaveSalary = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = Number(salaryInput.replace(/,/g, '').trim());
    if (!Number.isFinite(val) || val < 0) return;
    setSavingSalary(true);
    hapticTap(10);
    try {
      await apiFetch('/api/budget/config', {
        method: 'PUT',
        body: JSON.stringify({
          monthlySalary: val,
          budgetMode: 'salary',
          cycleStartDay: Math.max(1, Math.min(28, Number(cycleDayInput) || 1)),
          currency: 'ر.س',
          tz: viewerTz,
        }),
      });
      setEditingSalary(false);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر حفظ الراتب');
    } finally {
      setSavingSalary(false);
    }
  };

  const handleAddExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(expAmount.replace(/,/g, '').trim());
    if (!expTitle.trim() || !(amount > 0)) return;
    setSavingExpense(true);
    hapticTap(12);
    try {
      await apiFetch('/api/budget/expenses', {
        method: 'POST',
        body: JSON.stringify({
          title: expTitle.trim(),
          amount,
          category: expCategory.trim() || 'عام',
          necessity: expNecessity,
          walletId: expWalletId || null,
          tz: viewerTz,
        }),
      });
      setExpTitle('');
      setExpAmount('');
      setShowExpenseForm(false);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تسجيل المصروف');
    } finally {
      setSavingExpense(false);
    }
  };

  const handleDeleteExpense = async (id: string) => {
    hapticTap(8);
    await apiFetch(`/api/budget/expenses/${id}`, { method: 'DELETE' });
    await loadOverview();
  };

  const handleAddWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wName.trim()) return;
    hapticTap(10);
    await apiFetch('/api/budget/wallets', {
      method: 'POST',
      body: JSON.stringify({
        name: wName.trim(),
        kind: wKind,
        balance: Number(wBalance.replace(/,/g, '').trim()) || 0,
        color: wColor,
      }),
    });
    setWName('');
    setWBalance('');
    setShowWalletForm(false);
    await loadOverview();
  };

  const handleUpdateWalletBalance = async (id: string) => {
    const val = Number(editingWalletBal.replace(/,/g, '').trim());
    if (!Number.isFinite(val)) return;
    hapticTap(8);
    await apiFetch(`/api/budget/wallets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ balance: val }),
    });
    setEditingWalletId(null);
    await loadOverview();
  };

  const handleDeleteWallet = async (id: string) => {
    hapticTap(8);
    await apiFetch(`/api/budget/wallets/${id}`, { method: 'DELETE' });
    await loadOverview();
  };

  const handleAddObligation = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(obAmount.replace(/,/g, '').trim());
    if (!obTitle.trim() || !(amount > 0)) return;
    hapticTap(10);
    await apiFetch('/api/budget/obligations', {
      method: 'POST',
      body: JSON.stringify({ title: obTitle.trim(), amount, active: true }),
    });
    setObTitle('');
    setObAmount('');
    setShowObligForm(false);
    await loadOverview();
  };

  const handleToggleObligation = async (ob: BudgetObligationDto) => {
    hapticTap(6);
    await apiFetch(`/api/budget/obligations/${ob.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ active: !ob.active }),
    });
    await loadOverview();
  };

  const handleDeleteObligation = async (id: string) => {
    hapticTap(6);
    await apiFetch(`/api/budget/obligations/${id}`, { method: 'DELETE' });
    await loadOverview();
  };

  const handleRunAiAudit = async () => {
    setAnalyzing(true);
    hapticTap(12);
    try {
      const res = await apiFetch<{ ok: boolean; analysis: UnnecessarySpendAnalysisDto }>('/api/budget/analyze', {
        method: 'POST',
        body: JSON.stringify({ tz: viewerTz }),
      });
      setAnalysis(res.analysis);
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تشغيل تحليل الذكاء الاصطناعي');
    } finally {
      setAnalyzing(false);
    }
  };

  const selectedDay = useMemo(() => {
    if (!summary) return null;
    return (
      summary.days.find((d) => d.dateIso === (selectedDayIso || summary.todayIso)) ||
      summary.days[0] ||
      null
    );
  }, [summary, selectedDayIso]);

  const filteredExpenses = useMemo(() => {
    const list = data?.expenses || [];
    if (!summary) return list;
    if (expFilter === 'today') return list.filter((e) => e.dateIso === summary.todayIso);
    if (expFilter === 'unnecessary') return list.filter((e) => e.necessity === 'unnecessary' || e.aiFlag);
    return list;
  }, [data, summary, expFilter]);

  if (loading && !data) {
    return (
      <div className="card col" style={{ alignItems: 'center', padding: 36, gap: 10 }}>
        <Wallet size={28} color="var(--primary-cyan)" />
        <span className="muted">جارٍ تحميل الميزانية الذكية والمحافظ...</span>
      </div>
    );
  }

  const isOverToday = Boolean(summary && summary.todayRemaining < 0);
  const isWalletsMode = (summary?.config.budgetMode || 'wallets') === 'wallets';
  const salarySet = isWalletsMode
    ? Boolean(summary && (summary.totalWalletsBalance > 0 || summary.todaySpent > 0))
    : Boolean(summary && summary.config.monthlySalary > 0);

  return (
    <div className="budget-page">
      {liveToast && (
        <div
          className="card"
          style={{
            borderColor: 'rgba(52, 211, 153, 0.55)',
            background: 'linear-gradient(135deg, rgba(16,185,129,0.22), rgba(14,165,233,0.16))',
            padding: '12px 14px',
            fontWeight: 700,
            fontSize: '0.84rem',
          }}
        >
          {liveToast}
        </div>
      )}
      {error && (
        <div className="card" style={{ borderColor: 'var(--danger)', color: '#fda4af', padding: '12px 14px' }}>
          {error}
        </div>
      )}

      {/* Mode Switcher: Live Card Balance vs Monthly Salary Thirds */}
      <div
        className="row"
        style={{
          gap: 8,
          padding: 6,
          borderRadius: 18,
          background: 'var(--surface-alt)',
          border: '1px solid var(--glass-border-subtle)',
        }}
      >
        <button
          type="button"
          className={`btn btn-sm ${isWalletsMode ? 'btn-primary' : 'btn-secondary'}`}
          style={{ flex: 1 }}
          onClick={() => void handleSwitchBudgetMode('wallets')}
        >
          <CreditCard size={15} />
          <span>حسب رصيد البطاقة (حي)</span>
        </button>
        <button
          type="button"
          className={`btn btn-sm ${!isWalletsMode ? 'btn-primary' : 'btn-secondary'}`}
          style={{ flex: 1 }}
          onClick={() => void handleSwitchBudgetMode('salary')}
        >
          <Coins size={15} />
          <span>حسب الراتب (أثلاث 1/3)</span>
        </button>
      </div>

      {/* 1. Daily Rollover Hero Cockpit */}
      <section className={`budget-hero-card ${isOverToday ? 'over' : ''}`}>
        <div className="row-between" style={{ alignItems: 'flex-start', gap: 10 }}>
          <div className="col" style={{ gap: 4 }}>
            <span style={{ fontSize: '0.78rem', color: 'rgba(186, 230, 253, 0.85)', fontWeight: 600 }}>
              {isWalletsMode
                ? `حسبة حيّة من رصيد البطاقات · متبقي ${(summary?.daysRemaining ?? 0) + 1} يوم في الشهر`
                : `الميزانية اليومية التراكمية · اليوم ${summary?.todayDayIndex ?? 1} من ${summary?.daysInCycle ?? 30}`}
            </span>
            <div
              className={`budget-big-num tabular-nums ${
                !salarySet
                  ? 'positive'
                  : isOverToday
                    ? 'negative'
                    : (summary?.todayRemaining ?? 0) < (summary?.baseDailyBudget ?? 0) * 0.25
                      ? 'warning'
                      : 'positive'
              }`}
            >
              {salarySet
                ? fmtMoney(summary!.todayRemaining, currency)
                : isWalletsMode
                  ? 'أدخل رصيد بطاقتك'
                  : 'أدخل راتبك للبدء'}
            </div>
            <span style={{ fontSize: '0.82rem', color: 'rgba(226, 232, 240, 0.82)' }}>
              {!salarySet
                ? isWalletsMode
                  ? 'أدخل رصيد بطاقة برق أو الأهلي بالأسفل وسيقسمها جسر تلقائيًا ويعيد الحسبة مع كل دفع أو تحويل!'
                  : 'أدخل راتبك الشهري ليقسمه جسر فورًا إلى 3 أثلاث وميزانية يومية ذكية.'
                : isWalletsMode
                  ? isOverToday
                    ? `تجاوزت حصة اليوم بـ ${fmtMoney(Math.abs(summary!.todayRemaining), currency)} — تم تعديل ميزانية الأيام القادمة تلقائيًا`
                    : `الرصيد الحالي في البطاقات ${fmtMoney(summary!.totalWalletsBalance, currency)} — تتعدل الحسبة فورًا مع أي دفع أو تحويل!`
                  : isOverToday
                    ? `تجاوزت ميزانية اليوم بـ ${fmtMoney(Math.abs(summary!.todayRemaining), currency)} — تم خصمها تلقائيًا من ميزانية بكرة`
                    : summary!.todayCarryIn > 0
                      ? `شامل +${fmtMoney(summary!.todayCarryIn, currency)} فائض مرحّل من الأيام السابقة`
                      : summary!.todayCarryIn < 0
                        ? `بعد خصم ${fmtMoney(Math.abs(summary!.todayCarryIn), currency)} عجز مرحّل من أمس`
                        : 'المتبقي للصرف اليوم — أي ريال ما تصرفه يتراكم لبكرة تلقائيًا'}
            </span>
          </div>

          {!isWalletsMode ? (
            <button
              type="button"
              className="btn-spatial-glass"
              style={{ padding: '8px 12px', fontSize: '0.78rem', flexShrink: 0 }}
              onClick={() => {
                hapticTap();
                setSalaryInput(summary?.config.monthlySalary ? String(summary.config.monthlySalary) : '');
                setCycleDayInput(String(summary?.config.cycleStartDay || 1));
                setEditingSalary((v) => !v);
              }}
            >
              <Edit3 size={14} />
              <span>{salarySet ? 'تعديل الراتب' : 'إدخال الراتب'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn-spatial-glass"
              style={{ padding: '8px 12px', fontSize: '0.74rem', flexShrink: 0 }}
              onClick={() => void handleToggleThirdsOnWallets()}
            >
              <Coins size={14} />
              <span>{summary?.config.applyThirdsToWallets ? 'أثلاث: مفعّل' : 'قسمة مباشرة'}</span>
            </button>
          )}
        </div>

        {/* 3 Live Daily KPIs: Available Today | Spent Today | Tomorrow Projected */}
        {salarySet && summary && (
          <div className="budget-kpi-grid">
            <div className="budget-kpi-box">
              <span className="budget-kpi-label">المتاح لك اليوم</span>
              <span className="budget-kpi-val tabular-nums" style={{ color: '#7dd3fc' }}>
                {fmtMoney(summary.todayBudgetAvailable, currency)}
              </span>
              <span style={{ fontSize: '0.67rem', color: 'rgba(203,213,225,0.68)' }}>
                الأساسي {fmtMoney(summary.baseDailyBudget, currency)}
              </span>
            </div>

            <div className="budget-kpi-box">
              <span className="budget-kpi-label">صرفت اليوم</span>
              <span className="budget-kpi-val tabular-nums" style={{ color: summary.todaySpent > 0 ? '#fda4af' : '#86efac' }}>
                {fmtMoney(summary.todaySpent, currency)}
              </span>
              <span style={{ fontSize: '0.67rem', color: 'rgba(203,213,225,0.68)' }}>
                الشهر: {fmtMoney(summary.totalSpentCycle, currency)}
              </span>
            </div>

            <div className="budget-kpi-box">
              <span className="budget-kpi-label">ميزانية بكرة المتوقعة</span>
              <span
                className="budget-kpi-val tabular-nums"
                style={{
                  color:
                    summary.tomorrowProjectedBudget >= summary.baseDailyBudget
                      ? '#34d399'
                      : summary.tomorrowProjectedBudget > 0
                        ? '#fbbf24'
                        : '#fb7185',
                }}
              >
                {fmtMoney(summary.tomorrowProjectedBudget, currency)}
              </span>
              <span style={{ fontSize: '0.67rem', color: 'rgba(203,213,225,0.68)' }}>
                {summary.todayRemaining >= 0 ? 'يتراكم معك للأمام' : 'بعد خصم زيادة اليوم'}
              </span>
            </div>
          </div>
        )}

        {/* Primary Quick Expense Action */}
        <button
          type="button"
          className="btn-spatial-voice"
          style={{ width: '100%', justifyContent: 'center' }}
          onClick={() => {
            hapticTap(10);
            setShowExpenseForm((v) => !v);
          }}
        >
          <Plus size={18} />
          <span>{showExpenseForm ? 'إغلاق تسجيل المصروف' : 'تسجيل مصروف سريع'}</span>
        </button>
      </section>

      {/* Inline Salary Config Editor */}
      {editingSalary && (
        <form className="card col" style={{ gap: 12, borderColor: 'rgba(56, 189, 248, 0.4)' }} onSubmit={handleSaveSalary}>
          <div className="row-between">
            <h3 className="card-title" style={{ margin: 0 }}>إعداد الراتب الشهري (قاعدة الأثلاث 1/3)</h3>
          </div>
          <div className="row" style={{ gap: 10 }}>
            <label className="field" style={{ flex: 2 }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>الراتب الشهري ({currency})</span>
              <input
                className="input tabular-nums"
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                placeholder="مثال: 9000"
                value={salaryInput}
                onChange={(e) => setSalaryInput(e.target.value)}
                required
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>يوم نزول الراتب</span>
              <input
                className="input tabular-nums"
                type="number"
                min="1"
                max="28"
                value={cycleDayInput}
                onChange={(e) => setCycleDayInput(e.target.value)}
              />
            </label>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={savingSalary}>
              <Check size={16} />
              <span>{savingSalary ? 'جارٍ الحفظ...' : 'اعتماد وتقسيم الراتب إلى 3 أثلاث'}</span>
            </button>
            {salarySet && (
              <button type="button" className="btn btn-secondary" onClick={() => setEditingSalary(false)}>
                إلغاء
              </button>
            )}
          </div>
        </form>
      )}

      {/* Quick Expense Entry Drawer */}
      {showExpenseForm && (
        <form className="card col" style={{ gap: 12, borderColor: 'rgba(56, 189, 248, 0.45)' }} onSubmit={handleAddExpense}>
          <h3 className="card-title" style={{ margin: 0 }}>تسجيل مصروف جديد</h3>
          <div className="quick-preset-row">
            {EXPENSE_PRESETS.map((p) => (
              <button
                key={p.title}
                type="button"
                className="quick-preset-chip"
                onClick={() => {
                  hapticTap(6);
                  setExpTitle(p.title);
                  setExpAmount(String(p.amount));
                  setExpCategory(p.category);
                  setExpNecessity(p.necessity);
                }}
              >
                {p.emoji} {p.title} · {p.amount}
              </button>
            ))}
          </div>

          <div className="row" style={{ gap: 10 }}>
            <label className="field" style={{ flex: 2 }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>وش اشتريت؟</span>
              <input
                className="input"
                type="text"
                placeholder="مثال: قهوة، غداء، بنزين..."
                value={expTitle}
                onChange={(e) => setExpTitle(e.target.value)}
                required
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>المبلغ ({currency})</span>
              <input
                className="input tabular-nums"
                type="number"
                inputMode="decimal"
                step="any"
                min="0.01"
                placeholder="30"
                value={expAmount}
                onChange={(e) => setExpAmount(e.target.value)}
                required
              />
            </label>
          </div>

          <div className="row" style={{ gap: 10 }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>المحفظة المسحوب منها</span>
              <select className="select" value={expWalletId} onChange={(e) => setExpWalletId(e.target.value)}>
                {(data?.wallets || []).map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({fmtMoney(w.balance, currency)})
                  </option>
                ))}
              </select>
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>التصنيف</span>
              <input
                className="input"
                type="text"
                value={expCategory}
                onChange={(e) => setExpCategory(e.target.value)}
              />
            </label>
          </div>

          <div className="col" style={{ gap: 6 }}>
            <span className="muted" style={{ fontSize: '0.78rem' }}>هل كان ضروري؟</span>
            <div className="necessity-pills">
              <button
                type="button"
                className={`necessity-pill ${expNecessity === 'essential' ? 'active-essential' : ''}`}
                onClick={() => setExpNecessity('essential')}
              >
                ضروري
              </button>
              <button
                type="button"
                className={`necessity-pill ${expNecessity === 'optional' ? 'active-optional' : ''}`}
                onClick={() => setExpNecessity('optional')}
              >
                كمالي
              </button>
              <button
                type="button"
                className={`necessity-pill ${expNecessity === 'unnecessary' ? 'active-unnecessary' : ''}`}
                onClick={() => setExpNecessity('unnecessary')}
              >
                ما له داعي
              </button>
            </div>
          </div>

          <button type="submit" className="btn btn-primary btn-block" disabled={savingExpense}>
            <Check size={17} />
            <span>{savingExpense ? 'جارٍ التسجيل...' : 'حفظ المصروف وتحديث ميزانية اليوم وبكرة'}</span>
          </button>
        </form>
      )}

      {/* 1.5 Weekly Budget Breakdown Card (This Week Remaining + All 7 Days) */}
      {salarySet && summary?.weekly && (
        <section className="weekly-card-pro">
          <div className="row-between" style={{ alignItems: 'flex-start', gap: 10 }}>
            <div className="col" style={{ gap: 2 }}>
              <div className="row" style={{ gap: 7 }}>
                <CalendarDays size={18} color="#38bdf8" />
                <h2 className="card-title" style={{ margin: 0 }}>الميزانية الأسبوعية</h2>
              </div>
              <span className="muted" style={{ fontSize: '0.73rem' }}>
                من {summary.weekly.days[0]?.dayNameAr} ({summary.weekly.days[0]?.shortDate}) إلى{' '}
                {summary.weekly.days[6]?.dayNameAr} ({summary.weekly.days[6]?.shortDate})
              </span>
            </div>

            <div className="col" style={{ alignItems: 'flex-end', gap: 1 }}>
              <span className="muted" style={{ fontSize: '0.7rem' }}>باقي لك هذا الأسبوع</span>
              <span
                className="tabular-nums"
                style={{
                  fontSize: '1.22rem',
                  fontWeight: 800,
                  color:
                    summary.weekly.weeklyRemaining < 0
                      ? '#fb7185'
                      : summary.weekly.weeklyRemaining === 0
                        ? '#fbbf24'
                        : '#34d399',
                }}
              >
                {fmtMoney(summary.weekly.weeklyRemaining, currency)}
              </span>
            </div>
          </div>

          {/* Weekly Progress Bar */}
          <div className="col" style={{ gap: 5 }}>
            <div className="row-between tabular-nums" style={{ fontSize: '0.74rem' }}>
              <span className="muted">
                صرفت هذا الأسبوع: <strong style={{ color: 'var(--text)' }}>{fmtMoney(summary.weekly.weeklySpent, currency)}</strong>
              </span>
              <span className="muted">
                إجمالي الأسبوع: <strong style={{ color: '#7dd3fc' }}>{fmtMoney(summary.weekly.weeklyBudget, currency)}</strong>
              </span>
            </div>
            <div className="gauge-track" style={{ height: 8 }}>
              <div
                className="gauge-fill"
                style={{
                  width: `${summary.weekly.progressPct}%`,
                  background:
                    summary.weekly.weeklyRemaining < 0
                      ? 'linear-gradient(90deg, #f43f5e, #fb7185)'
                      : 'linear-gradient(90deg, #0ea5e9, #34d399)',
                }}
              />
            </div>
          </div>

          {/* Savings Forecast Strip: If Saved Today -> Tomorrow | If Saved This Week -> Next Week */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 10,
            }}
          >
            <div
              style={{
                borderRadius: 16,
                padding: '10px 12px',
                background: 'linear-gradient(155deg, rgba(16,185,129,0.16), rgba(14,165,233,0.06))',
                border: '1px solid rgba(52, 211, 153, 0.3)',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <span style={{ fontSize: '0.7rem', color: '#6ee7b7', fontWeight: 700 }}>
                لو وفّرت اليوم ← بكرة يصير لك
              </span>
              <span className="tabular-nums" style={{ fontSize: '1.12rem', fontWeight: 800, color: '#34d399' }}>
                {fmtMoney(summary.weekly.ifSavedTodayTomorrow, currency)}
              </span>
              <span className="muted" style={{ fontSize: '0.67rem' }}>
                {summary.todayRemaining > 0
                  ? `فائض اليوم (${fmtMoney(summary.todayRemaining, currency)}) يرفع بكرة`
                  : summary.todayRemaining < 0
                    ? `بعد خصم زيادة اليوم (${fmtMoney(Math.abs(summary.todayRemaining), currency)})`
                    : 'نفس حصتك اليومية الأساسية'}
              </span>
            </div>

            <div
              style={{
                borderRadius: 16,
                padding: '10px 12px',
                background: 'linear-gradient(155deg, rgba(56,189,248,0.16), rgba(139,92,246,0.08))',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <span style={{ fontSize: '0.7rem', color: '#7dd3fc', fontWeight: 700 }}>
                لو وفّرت هالأسبوع ← الأسبوع الجاي
              </span>
              <span className="tabular-nums" style={{ fontSize: '1.12rem', fontWeight: 800, color: '#38bdf8' }}>
                {fmtMoney(summary.weekly.ifSavedWeekNextWeek, currency)}
              </span>
              <span className="muted tabular-nums" style={{ fontSize: '0.67rem' }}>
                بمعدل {fmtMoney(summary.weekly.ifSavedWeekNextWeekDaily, currency)} / يوم
              </span>
            </div>
          </div>

          {/* All 7 Days of the Week */}
          <div className="weekly-days-grid">
            {summary.weekly.days.map((wd) => (
              <div
                key={wd.dateIso}
                className={`weekly-day-cell status-${wd.status} ${wd.isToday ? 'is-today' : ''}`}
              >
                <span
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: wd.isToday ? 800 : 700,
                    color: wd.isToday ? '#38bdf8' : 'var(--text)',
                  }}
                >
                  {wd.isToday ? 'اليوم' : wd.dayNameAr}
                </span>
                <span className="muted tabular-nums" style={{ fontSize: '0.64rem' }}>
                  {wd.shortDate}
                </span>
                <span
                  className="tabular-nums"
                  style={{
                    fontSize: '0.88rem',
                    fontWeight: 800,
                    color:
                      wd.remaining < 0
                        ? '#fb7185'
                        : wd.isFuture
                          ? '#7dd3fc'
                          : '#34d399',
                  }}
                >
                  {Math.round(wd.isFuture ? wd.allocated : wd.remaining)}
                </span>
                <span className="muted tabular-nums" style={{ fontSize: '0.62rem' }}>
                  {wd.spent > 0
                    ? `صرف ${Math.round(wd.spent)}`
                    : wd.isFuture
                      ? 'مخصّص'
                      : 'متبقي'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 2. Rule of Thirds (Shown in Salary Mode OR when Thirds-on-Wallets is enabled) */}
      {salarySet && summary && (!isWalletsMode || summary.config.applyThirdsToWallets) && (
        <section className="card col" style={{ gap: 14 }}>
          <div className="row-between">
            <div className="row" style={{ gap: 8 }}>
              <Coins size={18} color="#f5c451" />
              <h2 className="card-title" style={{ margin: 0 }}>تقسيم الراتب (قاعدة الأثلاث)</h2>
            </div>
            <span className="badge glass-chip tabular-nums">
              {fmtMoney(summary.config.monthlySalary, currency)}
            </span>
          </div>

          {/* Visual 3-Part Bar */}
          <div className="budget-thirds-bar">
            <div
              className="thirds-seg-invest"
              style={{
                flex: Math.max(0.1, summary.investmentTotal),
              }}
              title="الاستثمار"
            />
            {summary.obligationsActualTotal > 0 && (
              <div
                className="thirds-seg-oblig"
                style={{
                  flex: summary.obligationsActualTotal,
                }}
                title="الالتزامات"
              />
            )}
            <div
              className="thirds-seg-spend"
              style={{
                flex: Math.max(0.1, summary.spendingThird),
              }}
              title="المصروف اليومي"
            />
          </div>

          <div className="thirds-grid">
            {/* 1st Third: Investment */}
            <div className="third-card invest">
              <div className="row-between">
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#34d399' }}>الثلث 1 · الاستثمار</span>
                <TrendingUp size={15} color="#34d399" />
              </div>
              <div className="tabular-nums" style={{ fontSize: '1.14rem', fontWeight: 800 }}>
                {fmtMoney(summary.investmentTotal, currency)}
              </div>
              <div className="muted" style={{ fontSize: '0.71rem', lineHeight: 1.4 }}>
                {summary.unusedObligationsToInvestment > 0
                  ? `الأساسي ${fmtMoney(summary.investmentBaseThird, currency)} + ${fmtMoney(summary.unusedObligationsToInvestment, currency)} من فائض الالتزامات`
                  : 'مخصّص للنمو والادخار الشهري'}
              </div>
            </div>

            {/* 2nd Third: Obligations */}
            <div className="third-card oblig">
              <div className="row-between">
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#a78bfa' }}>الثلث 2 · الالتزامات</span>
                <Receipt size={15} color="#a78bfa" />
              </div>
              <div className="tabular-nums" style={{ fontSize: '1.14rem', fontWeight: 800 }}>
                {fmtMoney(summary.obligationsActualTotal, currency)}
              </div>
              <div className="muted" style={{ fontSize: '0.71rem', lineHeight: 1.4 }}>
                {summary.obligationsActualTotal === 0
                  ? 'لا توجد التزامات ← حُوّل الثلث بالكامل للاستثمار تلقائيًا'
                  : summary.obligationsOverflow > 0
                    ? `تجاوزت ثلث الالتزامات بـ ${fmtMoney(summary.obligationsOverflow, currency)}`
                    : `سقف الثلث ${fmtMoney(summary.obligationsThird, currency)} والفائض أُضيف للاستثمار`}
              </div>
            </div>

            {/* 3rd Third: Daily Spending */}
            <div className="third-card spend">
              <div className="row-between">
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#38bdf8' }}>الثلث 3 · مصروفك</span>
                <Wallet size={15} color="#38bdf8" />
              </div>
              <div className="tabular-nums" style={{ fontSize: '1.14rem', fontWeight: 800 }}>
                {fmtMoney(summary.spendingThird, currency)}
              </div>
              <div className="muted" style={{ fontSize: '0.71rem', lineHeight: 1.4 }}>
                {fmtMoney(summary.baseDailyBudget, currency)} / يوم × {summary.daysInCycle} يوم · المتبقي {fmtMoney(summary.totalRemainingCycle, currency)}
              </div>
            </div>
          </div>

          {/* Monthly Obligations Manager */}
          <div className="col" style={{ gap: 8, paddingTop: 4 }}>
            <div className="row-between">
              <span style={{ fontSize: '0.82rem', fontWeight: 700 }}>الالتزامات الشهرية الثابتة</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowObligForm((v) => !v)}
              >
                <Plus size={14} />
                <span>إضافة التزام</span>
              </button>
            </div>

            {showObligForm && (
              <form className="row" style={{ gap: 8, flexWrap: 'wrap' }} onSubmit={handleAddObligation}>
                <input
                  className="input"
                  style={{ flex: 2, minWidth: 130 }}
                  placeholder="إيجار / قسط / فواتير..."
                  value={obTitle}
                  onChange={(e) => setObTitle(e.target.value)}
                  required
                />
                <input
                  className="input tabular-nums"
                  style={{ flex: 1, minWidth: 90 }}
                  type="number"
                  inputMode="decimal"
                  placeholder="المبلغ"
                  value={obAmount}
                  onChange={(e) => setObAmount(e.target.value)}
                  required
                />
                <button type="submit" className="btn btn-primary btn-sm">
                  إضافة
                </button>
              </form>
            )}

            {(data?.obligations || []).length === 0 ? (
              <div className="muted" style={{ fontSize: '0.78rem' }}>
                لا توجد التزامات مسجلة — لذلك تم ضم كامل الثلث الثاني ({fmtMoney(summary.obligationsThird, currency)}) إلى ثلث الاستثمار تلقائيًا.
              </div>
            ) : (
              <div className="list-group">
                {data!.obligations.map((ob) => (
                  <div key={ob.id} className="list-row">
                    <button
                      type="button"
                      className="row"
                      style={{ background: 'transparent', border: 'none', color: 'inherit', gap: 8, cursor: 'pointer', flex: 1, textAlign: 'start' }}
                      onClick={() => void handleToggleObligation(ob)}
                    >
                      <span
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: 6,
                          border: '1.5px solid var(--primary-cyan)',
                          background: ob.active ? 'var(--primary-cyan)' : 'transparent',
                          display: 'grid',
                          placeItems: 'center',
                          flexShrink: 0,
                        }}
                      >
                        {ob.active && <Check size={12} color="#04101f" strokeWidth={3} />}
                      </span>
                      <span style={{ opacity: ob.active ? 1 : 0.45, textDecoration: ob.active ? 'none' : 'line-through' }}>
                        {ob.title}
                      </span>
                    </button>
                    <span className="tabular-nums" style={{ fontWeight: 700, fontSize: '0.86rem' }}>
                      {fmtMoney(ob.amount, currency)}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="حذف الالتزام"
                      onClick={() => void handleDeleteObligation(ob.id)}
                      style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                    >
                      <Trash2 size={14} color="var(--danger)" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2.5 Instant Auto-Tracking (Apple Pay + Saudi Bank SMS) */}
      <section
        className="card col"
        style={{
          gap: 12,
          borderColor: 'rgba(56, 189, 248, 0.42)',
          background:
            'radial-gradient(95% 95% at 0% 0%, rgba(14,165,233,0.14), transparent 60%), var(--glass-bg)',
        }}
      >
        <div className="row-between" style={{ gap: 10 }}>
          <div className="row" style={{ gap: 10 }}>
            <span
              className="dock-tile-icon cyan"
              style={{ width: 38, height: 38, borderRadius: 13, flexShrink: 0 }}
            >
              <Zap size={19} />
            </span>
            <div className="col" style={{ gap: 2 }}>
              <h2 className="card-title" style={{ margin: 0 }}>
                التتبع التلقائي الفوري (Apple Pay + رسائل البنوك)
              </h2>
              <span className="muted" style={{ fontSize: '0.74rem' }}>
                أول ما تدفع بالآيفون يخصم ويسجّل ويحدّث ميزانية اليوم وبكرة تلقائيًا بدون لمس!
              </span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              hapticTap(8);
              setAutoTrackOpen((v) => !v);
            }}
          >
            <span>{autoTrackOpen ? 'إخفاء الإعداد' : 'تفعيل الآن'}</span>
          </button>
        </div>

        {autoTrackOpen && (
          <div className="col" style={{ gap: 14, paddingTop: 4 }}>
            {/* Permanent Webhook URL */}
            <div className="col" style={{ gap: 6 }}>
              <span style={{ fontSize: '0.78rem', fontWeight: 700 }}>
                1) رابط التتبع الفوري الخاص بحسابك (ثابت للأبد · لا تشاركه):
              </span>
              <div className="row" style={{ gap: 8 }}>
                <input
                  className="input ltr"
                  readOnly
                  value={autoWebhookUrl || 'جارٍ التوليد...'}
                  style={{ fontSize: '0.76rem', flex: 1 }}
                />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCopyWebhook()}>
                  {copiedWebhook ? <Check size={15} color="#34d399" /> : <Copy size={15} />}
                  <span>{copiedWebhook ? 'نُسخ' : 'نسخ'}</span>
                </button>
              </div>
            </div>

            {/* 60-Second iPhone Apple Pay Automation Guide */}
            <div
              className="col"
              style={{
                gap: 8,
                padding: 13,
                borderRadius: 18,
                background: 'var(--surface-alt)',
                fontSize: '0.79rem',
                lineHeight: 1.6,
              }}
            >
              <strong style={{ color: '#38bdf8' }}>
                ⚡ الربط الأسرع والأدق 100% — Apple Pay التلقائي على الآيفون (مرة واحدة فقط):
              </strong>
              <div>1. افتح تطبيق <strong>الاختصارات (Shortcuts)</strong> ← تبويب <strong>التحكم التلقائي (Automation)</strong> ← <strong>+</strong>.</div>
              <div>2. اختر <strong>المعاملة (Transaction)</strong> ← اختر بطاقتي <strong>برق (Barq)</strong> و<strong>البنك الأهلي (SNB)</strong> ← فعّل <strong>«تشغيل فورًا (Run Immediately)»</strong> ← التالي ← اختصار جديد فارغ.</div>
              <div>3. أضف إجراء <strong>«إحضار محتويات URL (Get Contents of URL)»</strong> والصق الرابط أعلاه.</div>
              <div>
                4. افتح السهم في الإجراء: الطريقة <strong>POST</strong> ← نص الطلب <strong>JSON</strong> ← أضف 3 حقول من <em>إدخال الاختصار (Shortcut Input)</em>:
                <div className="ltr" style={{ marginTop: 6, padding: '8px 10px', borderRadius: 12, background: 'rgba(0,0,0,0.28)', fontFamily: 'monospace', fontSize: '0.74rem' }}>
                  amount → المبلغ (Amount)<br />
                  merchant → التاجر (Merchant)<br />
                  cardName → البطاقة أو المحفظة (Card or Pass)
                </div>
              </div>
              <div className="muted" style={{ fontSize: '0.73rem' }}>
                💡 لرسائل البنوك (SMS): نفس الطريقة باختيار <strong>الرسالة (Message)</strong> من <strong>Barq</strong> و<strong>AlAhli / SNB</strong> مع حقل JSON واحد: <code className="ltr">rawText → نص الرسالة</code>. نظام منع التكرار الذكي يمنع الخصم مرتين لو وصلت الرسالة بعد Apple Pay!
              </div>
              <div className="muted" style={{ fontSize: '0.73rem' }}>
                🏦 نصيحة: اكتب آخر 4 أرقام بطاقة الأهلي أو برق في اسم المحفظة (مثال: <strong>برق 5512</strong> أو <strong>الأهلي 4821</strong>) لمطابقة 100%.
              </div>
            </div>

            {/* Live Instant Test / Smart Bank SMS Paste */}
            <div className="col" style={{ gap: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <MessageSquareText size={16} color="#34d399" />
                <strong style={{ fontSize: '0.82rem' }}>اختبار حي / لصق رسالة برق أو الأهلي الآن:</strong>
              </div>
              <div className="quick-preset-row">
                <button
                  type="button"
                  className="quick-preset-chip"
                  onClick={() =>
                    setSmsPasteInput('تم خصم 24.50 ريال لدى Starbucks عبر بطاقة برق')
                  }
                >
                  دفع برق (Barq)
                </button>
                <button
                  type="button"
                  className="quick-preset-chip"
                  onClick={() =>
                    setSmsPasteInput('عملية شراء نقاط بيع\nمن بطاقة الأهلي *4821\nمبلغ: 35.00 ريال\nلدى: البيك')
                  }
                >
                  دفع الأهلي (SNB)
                </button>
                <button
                  type="button"
                  className="quick-preset-chip"
                  onClick={() =>
                    setSmsPasteInput('تم تحويل مبلغ 100 ريال إلى محمد عبر برق')
                  }
                >
                  حوالة صادرة (أنت حوّلت)
                </button>
                <button
                  type="button"
                  className="quick-preset-chip"
                  onClick={() =>
                    setSmsPasteInput('حوالة واردة بمبلغ 500 ريال من خالد إلى حسابك في البنك الأهلي')
                  }
                >
                  حوالة واردة (حوّلوا لك)
                </button>
              </div>
              <textarea
                className="input"
                rows={3}
                placeholder="الصق أي رسالة خصم من برق (Barq) أو البنك الأهلي (SNB) هنا وسيتم قراءتها وخصمها فورًا..."
                value={smsPasteInput}
                onChange={(e) => setSmsPasteInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={smsTesting || !smsPasteInput.trim()}
                onClick={() => void handleIngestSmsText()}
              >
                <Zap size={15} />
                <span>{smsTesting ? 'جارٍ القراءة والخصم...' : 'قراءة الرسالة وخصمها الآن'}</span>
              </button>
              {smsResultMsg && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 14,
                    background: 'var(--surface-alt)',
                    fontSize: '0.8rem',
                    fontWeight: 600,
                  }}
                >
                  {smsResultMsg}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 3. Multi-Wallet Smart Tracker */}
      <section className="card col" style={{ gap: 12 }}>
        <div className="row-between">
          <div className="col" style={{ gap: 2 }}>
            <div className="row" style={{ gap: 8 }}>
              <Wallet size={18} color="var(--primary-cyan)" />
              <h2 className="card-title" style={{ margin: 0 }}>تتبع جميع المحافظ</h2>
            </div>
            <span className="muted tabular-nums" style={{ fontSize: '0.78rem' }}>
              إجمالي أرصدة المحافظ: <strong style={{ color: 'var(--text)' }}>{fmtMoney(summary?.totalWalletsBalance ?? 0, currency)}</strong>
            </span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowWalletForm((v) => !v)}
          >
            <Plus size={14} />
            <span>محفظة</span>
          </button>
        </div>

        {showWalletForm && (
          <form className="col" style={{ gap: 10, padding: 12, borderRadius: 18, background: 'var(--surface-alt)' }} onSubmit={handleAddWallet}>
            <div className="row" style={{ gap: 8 }}>
              <input
                className="input"
                style={{ flex: 2 }}
                placeholder="اسم المحفظة (مثال: برق 5512 أو الأهلي 4821)"
                value={wName}
                onChange={(e) => setWName(e.target.value)}
                required
              />
              <input
                className="input tabular-nums"
                style={{ flex: 1 }}
                type="number"
                inputMode="decimal"
                placeholder="الرصيد"
                value={wBalance}
                onChange={(e) => setWBalance(e.target.value)}
              />
            </div>
            <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <select className="select" style={{ flex: 1 }} value={wKind} onChange={(e) => setWKind(e.target.value as WalletKind)}>
                <option value="bank">حساب بنكي</option>
                <option value="digital">محفظة رقمية (STC Pay / Urpay)</option>
                <option value="card">بطاقة / Apple Pay</option>
                <option value="cash">كاش</option>
                <option value="investment">محفظة استثمار</option>
              </select>
              <div className="row" style={{ gap: 6 }}>
                {WALLET_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`لون ${c}`}
                    onClick={() => setWColor(c)}
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: '50%',
                      background: c,
                      border: wColor === c ? '2.5px solid #fff' : 'none',
                      cursor: 'pointer',
                    }}
                  />
                ))}
              </div>
              <button type="submit" className="btn btn-primary btn-sm">حفظ</button>
            </div>
          </form>
        )}

        <div className="wallets-carousel">
          {(summary?.walletStats || []).map((w) => (
            <div
              key={w.walletId}
              className="wallet-card-pro"
              style={{
                background: `linear-gradient(145deg, ${w.color}ee 0%, #0b132b 100%)`,
              }}
            >
              <div className="row-between">
                <div className="row" style={{ gap: 7 }}>
                  <WalletIcon kind={w.kind} />
                  <div className="col" style={{ gap: 1 }}>
                    <span style={{ fontWeight: 800, fontSize: '0.92rem' }}>{w.name}</span>
                    <span style={{ fontSize: '0.67rem', opacity: 0.8 }}>{WALLET_KIND_LABEL[w.kind]}</span>
                  </div>
                </div>
                <div className="row" style={{ gap: 4 }}>
                  <button
                    type="button"
                    aria-label="تعديل الرصيد"
                    onClick={() => {
                      setEditingWalletId(w.walletId);
                      setEditingWalletBal(String(w.balance));
                    }}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 10,
                      border: '1px solid rgba(255,255,255,0.25)',
                      background: 'rgba(0,0,0,0.22)',
                      color: '#fff',
                      display: 'grid',
                      placeItems: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <Edit3 size={13} />
                  </button>
                  {(summary?.walletStats.length ?? 0) > 1 && (
                    <button
                      type="button"
                      aria-label="حذف المحفظة"
                      onClick={() => void handleDeleteWallet(w.walletId)}
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 10,
                        border: '1px solid rgba(255,255,255,0.2)',
                        background: 'rgba(0,0,0,0.22)',
                        color: '#fecdd3',
                        display: 'grid',
                        placeItems: 'center',
                        cursor: 'pointer',
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>

              {editingWalletId === w.walletId ? (
                <div className="row" style={{ gap: 6 }}>
                  <input
                    className="input tabular-nums"
                    type="number"
                    inputMode="decimal"
                    value={editingWalletBal}
                    onChange={(e) => setEditingWalletBal(e.target.value)}
                    style={{ padding: '6px 8px', fontSize: '0.9rem', background: 'rgba(0,0,0,0.4)', color: '#fff' }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleUpdateWalletBalance(w.walletId)}
                  >
                    <Check size={14} />
                  </button>
                </div>
              ) : (
                <div className="tabular-nums" style={{ fontSize: '1.32rem', fontWeight: 800 }}>
                  {fmtMoney(w.balance, currency)}
                </div>
              )}

              <div className="row-between" style={{ fontSize: '0.7rem', opacity: 0.9 }}>
                <span>اليوم: {fmtMoney(w.spentToday, currency)}</span>
                <span>الشهر: {fmtMoney(w.spentInCycle, currency)}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 4. Monthly Rollover Timeline */}
      {salarySet && summary && (
        <section className="card col" style={{ gap: 12 }}>
          <div className="row-between">
            <div className="row" style={{ gap: 8 }}>
              <CalendarDays size={18} color="#38bdf8" />
              <h2 className="card-title" style={{ margin: 0 }}>خط الترحيل اليومي طوال الشهر</h2>
            </div>
            <span className="muted" style={{ fontSize: '0.75rem' }}>اضغط أي يوم للتفاصيل</span>
          </div>

          <div className="rollover-strip">
            {summary.days.map((d) => (
              <button
                key={d.dateIso}
                type="button"
                className={`rollover-day-pill status-${d.status} ${d.isToday ? 'is-today' : ''} ${
                  selectedDay?.dateIso === d.dateIso ? 'is-selected' : ''
                }`}
                onClick={() => {
                  hapticTap(5);
                  setSelectedDayIso(d.dateIso);
                }}
              >
                <span style={{ fontSize: '0.67rem', opacity: 0.72 }}>
                  {d.isToday ? 'اليوم' : `يوم ${d.dayNumber}`}
                </span>
                <span
                  className="tabular-nums"
                  style={{
                    fontSize: '0.86rem',
                    fontWeight: 800,
                    color: d.remaining < 0 ? '#fb7185' : d.status === 'saved' ? '#34d399' : 'var(--text)',
                  }}
                >
                  {Math.round(d.available)}
                </span>
                <span className="tabular-nums" style={{ fontSize: '0.64rem', opacity: 0.75 }}>
                  {d.spent > 0 ? `-${Math.round(d.spent)}` : d.isFuture ? 'متوقع' : 'وفّر'}
                </span>
              </button>
            ))}
          </div>

          {selectedDay && (
            <div
              className="row-between"
              style={{
                padding: '11px 13px',
                borderRadius: 16,
                background: 'var(--surface-alt)',
                fontSize: '0.79rem',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <div>
                <strong>{selectedDay.isToday ? 'تفاصيل اليوم' : `يوم ${selectedDay.dayNumber}`}</strong> ({selectedDay.dateIso})
              </div>
              <div className="row tabular-nums" style={{ gap: 10, flexWrap: 'wrap' }}>
                <span>الأساسي: {fmtMoney(selectedDay.baseBudget, currency)}</span>
                <span style={{ color: selectedDay.carryIn >= 0 ? '#34d399' : '#fb7185' }}>
                  المرحّل: {selectedDay.carryIn >= 0 ? '+' : ''}{fmtMoney(selectedDay.carryIn, currency)}
                </span>
                <span>المصروف: {fmtMoney(selectedDay.spent, currency)}</span>
                <strong>
                  المتبقي لليوم التالي: {fmtMoney(selectedDay.carryOut, currency)}
                </strong>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 5. AI Unnecessary-Spend Audit ("وش الأشياء اللي شريتها وما لها داعي") */}
      <section className="audit-panel">
        <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: 8 }}>
            <AlertTriangle size={19} color="#fb7185" />
            <div className="col" style={{ gap: 1 }}>
              <h2 className="card-title" style={{ margin: 0 }}>الأشياء اللي شريتها وما لها داعي</h2>
              <span className="muted" style={{ fontSize: '0.74rem' }}>كشف ذكي للمشتريات غير الضرورية وتأثيرها على استثمارك</span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleRunAiAudit()}
            disabled={analyzing}
          >
            <Sparkles size={14} />
            <span>{analyzing ? 'جارٍ التحليل...' : 'تحليل بالذكاء الاصطناعي'}</span>
          </button>
        </div>

        {analysis && (
          <>
            <div className="row-between" style={{ gap: 10, padding: '10px 12px', borderRadius: 16, background: 'rgba(0,0,0,0.22)' }}>
              <div className="col" style={{ gap: 3 }}>
                <span style={{ fontSize: '0.84rem', fontWeight: 700 }}>{analysis.summaryAr}</span>
                <span className="muted" style={{ fontSize: '0.76rem' }}>{analysis.adviceAr}</span>
              </div>
              {analysis.totalUnnecessary > 0 && (
                <div className="col" style={{ alignItems: 'flex-end', flexShrink: 0 }}>
                  <span className="tabular-nums" style={{ fontWeight: 800, fontSize: '1.05rem', color: '#fb7185' }}>
                    {fmtMoney(analysis.totalUnnecessary, currency)}
                  </span>
                  <span style={{ fontSize: '0.67rem', color: '#34d399' }}>
                    {fmtMoney(analysis.potentialYearlyInvestment, currency)} / سنة
                  </span>
                </div>
              )}
            </div>

            {analysis.items.length > 0 ? (
              <div className="list-group">
                {analysis.items.map((it, idx) => (
                  <div key={`${it.expenseId || it.title}-${idx}`} className="list-row" style={{ alignItems: 'flex-start' }}>
                    <div className="col" style={{ gap: 2, flex: 1 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <strong style={{ fontSize: '0.88rem' }}>{it.title}</strong>
                        <span className="badge badge-muted" style={{ fontSize: '0.68rem', padding: '2px 7px' }}>
                          {it.dateIso}
                        </span>
                      </div>
                      <span className="muted" style={{ fontSize: '0.76rem' }}>{it.reason}</span>
                    </div>
                    <span className="tabular-nums" style={{ fontWeight: 800, color: '#fb7185', flexShrink: 0 }}>
                      -{fmtMoney(it.amount, currency)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="row" style={{ gap: 8, color: '#34d399', fontSize: '0.82rem' }}>
                <ShieldCheck size={17} />
                <span>انضباط مالي رائع! لم يتم رصد مشتريات غير ضرورية حتى الآن.</span>
              </div>
            )}
          </>
        )}
      </section>

      {/* 6. Expenses & Incoming Transfers Ledger */}
      <section className="card col" style={{ gap: 12 }}>
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 className="card-title" style={{ margin: 0 }}>سجل العمليات والحوالات</h2>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {(
              [
                ['today', 'اليوم'],
                ['all', 'الشهر كامل'],
                ['incomes', `حوالات واردة (${data?.incomes?.length || 0})`],
                ['unnecessary', 'ما لها داعي'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`btn btn-sm ${expFilter === k ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setExpFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {expFilter === 'incomes' ? (
          (data?.incomes || []).length === 0 ? (
            <div className="muted" style={{ textAlign: 'center', padding: '16px 8px', fontSize: '0.84rem' }}>
              لا توجد حوالات واردة مسجلة هذا الشهر بعد — أول ما توصلك حوالة على برق أو الأهلي تُضاف تلقائيًا لرصيد المحفظة!
            </div>
          ) : (
            <div className="list-group">
              {(data?.incomes || []).map((inc) => (
                <div key={inc.id} className="list-row">
                  <div className="col" style={{ gap: 3, flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <ArrowDownLeft size={15} color="#34d399" />
                      <strong className="truncate-1" style={{ fontSize: '0.9rem' }}>{inc.title}</strong>
                    </div>
                    <div className="row muted" style={{ gap: 8, fontSize: '0.73rem' }}>
                      <span>{inc.walletName || 'المحفظة'}</span>
                      <span>·</span>
                      <span>{inc.dateIso}</span>
                      <span style={{ color: '#34d399', fontWeight: 700 }}>حوالة واردة</span>
                    </div>
                  </div>
                  <span className="tabular-nums" style={{ fontWeight: 800, color: '#34d399', flexShrink: 0 }}>
                    +{fmtMoney(inc.amount, currency)}
                  </span>
                </div>
              ))}
            </div>
          )
        ) : filteredExpenses.length === 0 ? (
          <div className="muted" style={{ textAlign: 'center', padding: '16px 8px', fontSize: '0.84rem' }}>
            {expFilter === 'today'
              ? 'ما صرفت شيء اليوم! ميزانية اليوم كاملة بتتراكم معك لبكرة.'
              : 'لا توجد مصاريف في هذا التصنيف بعد.'}
          </div>
        ) : (
          <div className="list-group">
            {filteredExpenses.map((e) => (
              <div key={e.id} className="list-row">
                <div className="col" style={{ gap: 3, flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ gap: 6 }}>
                    {e.necessity === 'unnecessary' || e.aiFlag ? (
                      <ArrowDownLeft size={15} color="#fb7185" />
                    ) : (
                      <ArrowUpRight size={15} color="#38bdf8" />
                    )}
                    <strong className="truncate-1" style={{ fontSize: '0.9rem' }}>{e.title}</strong>
                  </div>
                  <div className="row muted" style={{ gap: 8, fontSize: '0.73rem', flexWrap: 'wrap' }}>
                    <span>{e.walletName || 'محفظة'}</span>
                    <span>·</span>
                    <span>{e.category}</span>
                    <span>·</span>
                    <span>{e.dateIso}</span>
                    <span
                      style={{
                        color:
                          e.necessity === 'essential'
                            ? '#34d399'
                            : e.necessity === 'unnecessary' || e.aiFlag
                              ? '#fb7185'
                              : '#fbbf24',
                        fontWeight: 700,
                      }}
                    >
                      {e.necessity === 'essential'
                        ? 'ضروري'
                        : e.necessity === 'unnecessary' || e.aiFlag
                          ? 'ما له داعي'
                          : 'كمالي'}
                    </span>
                  </div>
                </div>
                <span className="tabular-nums" style={{ fontWeight: 800, color: '#fda4af', flexShrink: 0 }}>
                  -{fmtMoney(e.amount, currency)}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="حذف المصروف"
                  onClick={() => void handleDeleteExpense(e.id)}
                  style={{ width: 32, height: 32, minWidth: 32, minHeight: 32 }}
                >
                  <Trash2 size={14} color="var(--danger)" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
