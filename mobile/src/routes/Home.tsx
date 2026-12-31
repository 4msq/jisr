import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DateTime } from 'luxon';
import {
  Monitor,
  QrCode,
  Calendar,
  FolderOpen,
  CheckCircle2,
  Circle,
  Sparkles,
  AudioWaveform,
  PhoneCall,
  Laptop,
  PlayCircle,
  CheckSquare,
  ArrowUpLeft,
  Clock,
  LayoutDashboard,
  Wallet,
  Plus,
  TrendingUp,
  Check,
} from 'lucide-react';
import {
  expandTasksInRange,
  formatAppointmentTimeWithTz,
  formatBytesAr,
  formatRelativePastAr,
  type BudgetSummaryDto,
  type BudgetWalletDto,
  type PairedDeviceDto,
  type TaskOccurrence,
} from '@jisr/shared';
import { apiFetch, fetchDevices, phoneWs } from '../lib/api';
import { mobileDb, type TransferHistoryRow } from '../lib/db';
import { taskSyncEngine } from '../lib/sync';
import { rtcSessionManager } from '../rtc/manager';
import { hapticTap } from '../ui/routes';
import { DailyBriefingCard } from '../components/DailyBriefingCard';
import { UniversalClipboardCard } from '../components/UniversalClipboardCard';
import { JarvisScenesCard } from '../components/JarvisScenesCard';
import { GlobalSearchAndActivityBar } from '../components/GlobalSearchAndActivityBar';
import { MissionsCard } from '../components/MissionsCard';
import { JisrHero3D, type Hero3DMood } from '../components/JisrHero3D';
import {
  getHomeOrder,
  getSectionOrder,
  subscribeHomeOrder,
  type HomeCardId,
  type HomeSectionId,
} from '../lib/homeOrder';

interface BudgetQuickOverview {
  summary: BudgetSummaryDto;
  wallets: BudgetWalletDto[];
}

function formatMoneyShort(n: number, currency = 'ر.س'): string {
  const rounded = Math.round(n * 100) / 100;
  const formatted = rounded.toLocaleString('en-US', {
    minimumFractionDigits: rounded % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${formatted} ${currency}`;
}

function getArabicGreeting(hour: number): string {
  if (hour >= 5 && hour < 12) return 'صباح الخير';
  if (hour >= 12 && hour < 17) return 'طاب يومك';
  if (hour >= 17 && hour < 22) return 'مساء الخير';
  return 'مساء النور';
}

export const HomePage: React.FC = () => {
  const navigate = useNavigate();
  const viewerTz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh', []);
  const nowDt = useMemo(() => DateTime.now().setZone(viewerTz), [viewerTz]);
  const todayDate = useMemo(() => nowDt.toISODate()!, [nowDt]);
  const greeting = useMemo(() => getArabicGreeting(nowDt.hour), [nowDt.hour]);
  const dateLabel = useMemo(
    () =>
      nowDt.setLocale('ar').toLocaleString({
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      }),
    [nowDt]
  );

  const [desktops, setDesktops] = useState<PairedDeviceDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [lastTransfer, setLastTransfer] = useState<TransferHistoryRow | null>(null);
  const [todayOccs, setTodayOccs] = useState<TaskOccurrence[]>([]);
  const [rtcSnap, setRtcSnap] = useState(() => rtcSessionManager.getSnapshot());
  const [budgetData, setBudgetData] = useState<BudgetQuickOverview | null>(null);

  // Inline ultra-fast expense entry right from Home
  const [quickSpendOpen, setQuickSpendOpen] = useState(false);
  const [qTitle, setQTitle] = useState('');
  const [qAmount, setQAmount] = useState('');
  const [qWalletId, setQWalletId] = useState('');
  const [qSaving, setQSaving] = useState(false);

  const [homeOrder, setHomeOrderState] = useState(getHomeOrder);
  const [sectionOrder, setSectionOrderState] = useState(getSectionOrder);
  useEffect(
    () =>
      subscribeHomeOrder(() => {
        setHomeOrderState(getHomeOrder());
        setSectionOrderState(getSectionOrder());
      }),
    []
  );

  const cardOrder = (id: HomeCardId) => ({ order: homeOrder.indexOf(id) });
  const sectionPos = (id: HomeSectionId) => sectionOrder.indexOf(id) + 10;

  const loadBudget = useCallback(async () => {
    try {
      const res = await apiFetch<BudgetQuickOverview>(
        `/api/budget/overview?tz=${encodeURIComponent(viewerTz)}`
      );
      setBudgetData(res);
      if (res.wallets.length > 0) {
        setQWalletId((prev) => prev || res.wallets[0].id);
      }
    } catch {
      // non-fatal when offline
    }
  }, [viewerTz]);

  useEffect(() => {
    taskSyncEngine.init();
    const loadTasks = async () => {
      const list = await taskSyncEngine.getAllActiveTasks();
      setTodayOccs(expandTasksInRange(list, todayDate, todayDate));
    };

    const refresh = async () => {
      try {
        const list = await fetchDevices();
        setDesktops(list);
      } catch {
        setDesktops(await mobileDb.pairedDesktops.toArray());
      } finally {
        setLoaded(true);
      }
      const trs = await mobileDb.transfers.orderBy('updatedAt').reverse().limit(1).toArray();
      setLastTransfer(trs[0] ?? null);
      await loadTasks();
      void loadBudget();
      void taskSyncEngine.syncNow();
    };
    void refresh();

    const unsubRtc = rtcSessionManager.subscribe(() => {
      setRtcSnap(rtcSessionManager.getSnapshot());
    });
    const unsubSync = taskSyncEngine.subscribe(() => void loadTasks());
    const unsubWs = phoneWs.onMessage((msg) => {
      if (msg.type === 'presence') {
        setDesktops((prev) =>
          prev.map((d) =>
            d.deviceId === msg.desktopId
              ? { ...d, online: msg.online, lastSeenAt: msg.lastSeenAt }
              : d
          )
        );
      } else if (msg.type === 'pairing.approved' || msg.type === 'pairing.revoked') {
        void refresh();
      } else if (msg.type === 'budget.updated') {
        void loadBudget();
      }
    });
    return () => {
      unsubRtc();
      unsubSync();
      unsubWs();
    };
  }, [todayDate, loadBudget]);

  const primaryDesktop = desktops[0];
  const nextAppt = todayOccs.find((o) => o.task.kind === 'appointment' && o.task.status === 'todo');
  const doneCount = todayOccs.filter((o) => o.task.status === 'done').length;
  const totalCount = todayOccs.length;
  const completionPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const hasActiveDesktopSession =
    rtcSnap.purpose === 'desktop' && (rtcSnap.phase === 'connected' || rtcSnap.phase === 'reconnecting');

  const bSum = budgetData?.summary;
  const currency = bSum?.config.currency || 'ر.س';
  const hasSalary = Boolean(
    bSum &&
      (bSum.config.budgetMode === 'wallets'
        ? bSum.totalWalletsBalance > 0 || bSum.todaySpent > 0
        : bSum.config.monthlySalary > 0)
  );
  const isOverBudgetToday = Boolean(hasSalary && bSum && bSum.todayRemaining < 0);

  const heroMood: Hero3DMood = isOverBudgetToday
    ? 'warning'
    : hasActiveDesktopSession
      ? 'active'
      : primaryDesktop?.online
        ? 'online'
        : 'idle';

  const heroTone = hasActiveDesktopSession
    ? 'tone-active'
    : primaryDesktop?.online
      ? 'tone-online'
      : 'tone-idle';

  const handleQuickExpenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(qAmount.replace(/,/g, '').trim());
    if (!qTitle.trim() || !(amt > 0)) return;
    setQSaving(true);
    hapticTap(10);
    try {
      await apiFetch('/api/budget/expenses', {
        method: 'POST',
        body: JSON.stringify({
          title: qTitle.trim(),
          amount: amt,
          walletId: qWalletId || null,
          necessity: 'optional',
          tz: viewerTz,
        }),
      });
      setQTitle('');
      setQAmount('');
      setQuickSpendOpen(false);
      await loadBudget();
    } finally {
      setQSaving(false);
    }
  };

  return (
    <div className="jisr-home-stage">
      {/* 1. 3D Interactive Three.js Sovereign Spatial Command Hero */}
      <section className="spatial-hero" style={{ order: 1 }}>
        <div className="spatial-hero-grid" aria-hidden="true" />
        <JisrHero3D mood={heroMood} />
        <div className="spatial-hero-scrim" aria-hidden="true" />

        <div className="spatial-hero-content">
          <div className="row-between" style={{ gap: 8, alignItems: 'center' }}>
            <span className="spatial-greeting-eyebrow">
              <Sparkles size={13} color="#f5c451" />
              <span>{dateLabel}</span>
            </span>
            <span
              className={`hero-badge ${primaryDesktop?.online || hasActiveDesktopSession ? 'online' : ''}`}
              style={{ fontSize: '0.7rem', padding: '4px 10px' }}
            >
              <span
                className={`status-dot ${primaryDesktop?.online || hasActiveDesktopSession ? 'pulse' : ''}`}
              />
              <span>
                {hasActiveDesktopSession
                  ? 'جلسة نشطة'
                  : primaryDesktop?.online
                    ? 'الكمبيوتر متصل'
                    : 'الكمبيوتر غير متصل'}
              </span>
            </span>
          </div>

          <div className="col" style={{ gap: 4 }}>
            <h2 className="spatial-hero-title">{greeting}، جسر جاهز لك</h2>
            <p className="spatial-hero-sub">
              قيادة كاملة لكمبيوترك، ميزانيتك اليومية، ومساعدك الذكي من شاشة واحدة.
            </p>
          </div>

          <div className="spatial-hero-actions">
            <button
              type="button"
              className="btn-spatial-voice"
              onClick={() => {
                hapticTap(12);
                navigate('/assistant?live=1');
              }}
            >
              <AudioWaveform size={18} />
              <span>المتحدث المباشر</span>
            </button>
            <button
              type="button"
              className="btn-spatial-glass"
              onClick={() => {
                hapticTap(8);
                navigate('/assistant');
              }}
            >
              <Sparkles size={16} color="#38bdf8" />
              <span>محادثة جسر</span>
            </button>
          </div>
        </div>

        {/* Live 3-Column Telemetry Strip inside 3D Hero */}
        <div className="spatial-telemetry-strip">
          <button
            type="button"
            className="telemetry-pill"
            onClick={() => {
              hapticTap();
              navigate('/budget');
            }}
          >
            <span className="telemetry-pill-label">
              <Wallet size={12} color="#34d399" />
              <span>ميزانية اليوم</span>
            </span>
            <span
              className="telemetry-pill-value tabular-nums"
              style={{
                color: !hasSalary ? '#94a3b8' : isOverBudgetToday ? '#fb7185' : '#34d399',
              }}
            >
              {hasSalary && bSum ? formatMoneyShort(bSum.todayRemaining, currency) : 'ابدأ الآن'}
            </span>
          </button>

          <button
            type="button"
            className="telemetry-pill"
            onClick={() => {
              hapticTap();
              if (primaryDesktop?.online) {
                navigate(`/computer?desktopId=${primaryDesktop.deviceId}&autoStart=1`);
              } else {
                navigate('/computer');
              }
            }}
          >
            <span className="telemetry-pill-label">
              <Laptop size={12} color="#38bdf8" />
              <span>الكمبيوتر</span>
            </span>
            <span className="telemetry-pill-value">
              {primaryDesktop?.online ? 'جاهز للبث' : primaryDesktop ? 'بانتظار الاتصال' : 'إقران'}
            </span>
          </button>

          <button
            type="button"
            className="telemetry-pill"
            onClick={() => {
              hapticTap();
              navigate('/tasks');
            }}
          >
            <span className="telemetry-pill-label">
              <CheckSquare size={12} color="#f5c451" />
              <span>مهام اليوم</span>
            </span>
            <span className="telemetry-pill-value tabular-nums">
              {totalCount === 0 ? 'يومك فاضي' : `${doneCount} / ${totalCount} منجز`}
            </span>
          </button>
        </div>
      </section>

      {/* 2. Global Search & Activity Bar */}
      <div style={{ order: 2 }}>
        <GlobalSearchAndActivityBar />
      </div>

      {/* 3. Featured «الميزانية اليومية» Live Financial Cockpit Card */}
      <section className={`budget-spotlight ${isOverBudgetToday ? 'is-over' : ''}`} style={{ order: 3 }}>
        <div className="row-between" style={{ gap: 10 }}>
          <button
            type="button"
            className="row"
            style={{
              background: 'transparent',
              border: 'none',
              padding: 0,
              color: 'inherit',
              gap: 10,
              cursor: 'pointer',
              textAlign: 'start',
            }}
            onClick={() => {
              hapticTap();
              navigate('/budget');
            }}
          >
            <span
              className="dock-tile-icon emerald"
              style={{ width: 40, height: 40, borderRadius: 14, flexShrink: 0 }}
            >
              <Wallet size={20} />
            </span>
            <div className="col" style={{ gap: 2 }}>
              <span style={{ fontWeight: 800, fontSize: '0.98rem' }}>الميزانية اليومية الذكية</span>
              <span className="muted" style={{ fontSize: '0.75rem' }}>
                قاعدة الأثلاث · ترحيل تلقائي · تتبع المحافظ
              </span>
            </div>
          </button>

          <div className="row" style={{ gap: 6 }}>
            {hasSalary && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  hapticTap(8);
                  setQuickSpendOpen((v) => !v);
                }}
              >
                <Plus size={14} />
                <span>مصروف</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                hapticTap();
                navigate('/budget');
              }}
            >
              <span>التفاصيل</span>
              <ArrowUpLeft size={14} />
            </button>
          </div>
        </div>

        {hasSalary && bSum ? (
          <>
            <div className="budget-spotlight-metrics">
              <div className="budget-main-figure">
                <span className="muted" style={{ fontSize: '0.74rem' }}>
                  المتبقي لك اليوم (صرفت {formatMoneyShort(bSum.todaySpent, currency)})
                </span>
                <div
                  className={`budget-big-num tabular-nums ${
                    isOverBudgetToday
                      ? 'negative'
                      : bSum.todayRemaining < bSum.baseDailyBudget * 0.25
                        ? 'warning'
                        : 'positive'
                  }`}
                >
                  {formatMoneyShort(bSum.todayRemaining, currency)}
                </div>
                <span className="muted" style={{ fontSize: '0.72rem' }}>
                  المتاح اليوم: {formatMoneyShort(bSum.todayBudgetAvailable, currency)}
                </span>
              </div>

              <div className="budget-tomorrow-box">
                <div className="col" style={{ gap: 1 }}>
                  <span className="muted" style={{ fontSize: '0.7rem' }}>ميزانية بكرة المتوقعة</span>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: '1.1rem',
                      fontWeight: 800,
                      color:
                        bSum.tomorrowProjectedBudget >= bSum.baseDailyBudget
                          ? '#34d399'
                          : bSum.tomorrowProjectedBudget > 0
                            ? '#fbbf24'
                            : '#fb7185',
                    }}
                  >
                    {formatMoneyShort(bSum.tomorrowProjectedBudget, currency)}
                  </span>
                </div>
                <div className="row-between" style={{ fontSize: '0.7rem', paddingTop: 4, borderTop: '1px solid var(--glass-border-subtle)' }}>
                  <span className="muted">باقي الأسبوع</span>
                  <strong
                    className="tabular-nums"
                    style={{
                      color: (bSum.weekly?.weeklyRemaining ?? 0) < 0 ? '#fb7185' : '#34d399',
                    }}
                  >
                    {formatMoneyShort(bSum.weekly?.weeklyRemaining ?? 0, currency)}
                  </strong>
                </div>
                <div className="row-between" style={{ fontSize: '0.7rem', paddingTop: 2 }}>
                  <span className="muted">المحافظ</span>
                  <strong className="tabular-nums">{formatMoneyShort(bSum.totalWalletsBalance, currency)}</strong>
                </div>
              </div>
            </div>

            {/* 3-Thirds Visual Ratio */}
            <div className="col" style={{ gap: 6 }}>
              <div className="budget-thirds-bar">
                <div className="thirds-seg-invest" style={{ flex: Math.max(0.1, bSum.investmentTotal) }} />
                {bSum.obligationsActualTotal > 0 && (
                  <div className="thirds-seg-oblig" style={{ flex: bSum.obligationsActualTotal }} />
                )}
                <div className="thirds-seg-spend" style={{ flex: Math.max(0.1, bSum.spendingThird) }} />
              </div>
              <div className="row-between tabular-nums" style={{ fontSize: '0.72rem', flexWrap: 'wrap', gap: 6 }}>
                <span style={{ color: '#34d399', fontWeight: 700 }}>
                  استثمار: {formatMoneyShort(bSum.investmentTotal, currency)}
                </span>
                <span style={{ color: '#a78bfa' }}>
                  التزامات: {formatMoneyShort(bSum.obligationsActualTotal, currency)}
                </span>
                <span style={{ color: '#38bdf8' }}>
                  مصروف: {formatMoneyShort(bSum.spendingThird, currency)}
                </span>
              </div>
            </div>

            {/* Inline 2-Second Quick Expense Bar */}
            {quickSpendOpen && (
              <form
                className="row"
                style={{
                  gap: 8,
                  flexWrap: 'wrap',
                  paddingTop: 10,
                  borderTop: '1px solid var(--glass-border-subtle)',
                }}
                onSubmit={handleQuickExpenseSubmit}
              >
                <input
                  className="input"
                  style={{ flex: 2, minWidth: 120 }}
                  placeholder="وش اشتريت؟ (قهوة، غداء...)"
                  value={qTitle}
                  onChange={(e) => setQTitle(e.target.value)}
                  required
                />
                <input
                  className="input tabular-nums"
                  style={{ flex: 1, minWidth: 80 }}
                  type="number"
                  inputMode="decimal"
                  step="any"
                  placeholder="المبلغ"
                  value={qAmount}
                  onChange={(e) => setQAmount(e.target.value)}
                  required
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={qSaving}>
                  <Check size={15} />
                  <span>{qSaving ? '...' : 'حفظ'}</span>
                </button>
              </form>
            )}
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => {
              hapticTap(10);
              navigate('/budget');
            }}
          >
            <TrendingUp size={17} />
            <span>أدخل راتبك الشهري وقسّمه تلقائيًا (استثمار · التزامات · يومي)</span>
          </button>
        )}
      </section>

      {/* 4. Compact Non-Duplicate Shortcuts (Only screens not already in the bottom bar or cards above) */}
      <section className="utility-strip-2" aria-label="اختصارات سريعة" style={{ order: 4 }}>
        <button
          type="button"
          className="utility-pill-card"
          onClick={() => {
            hapticTap();
            navigate('/sadu');
          }}
        >
          <span className="dock-tile-icon violet" style={{ width: 38, height: 38, borderRadius: 13, flexShrink: 0 }}>
            <LayoutDashboard size={19} />
          </span>
          <div className="col" style={{ gap: 1, minWidth: 0, textAlign: 'start', flex: 1 }}>
            <span style={{ fontWeight: 800, fontSize: '0.88rem' }}>لوحة سدو</span>
            <span className="muted truncate-1" style={{ fontSize: '0.71rem' }}>التقارير والإدارة</span>
          </div>
          <ArrowUpLeft size={15} style={{ opacity: 0.6, flexShrink: 0 }} />
        </button>

        <button
          type="button"
          className="utility-pill-card"
          onClick={() => {
            hapticTap();
            navigate('/phone-setup');
          }}
        >
          <span className="dock-tile-icon amber" style={{ width: 38, height: 38, borderRadius: 13, flexShrink: 0 }}>
            <PhoneCall size={19} />
          </span>
          <div className="col" style={{ gap: 1, minWidth: 0, textAlign: 'start', flex: 1 }}>
            <span style={{ fontWeight: 800, fontSize: '0.88rem' }}>مكالمات جسر</span>
            <span className="muted truncate-1" style={{ fontSize: '0.71rem' }}>التذكيرات التفاعلية</span>
          </div>
          <ArrowUpLeft size={15} style={{ opacity: 0.6, flexShrink: 0 }} />
        </button>
      </section>

      {/* 5. PC Continuity Liquid Glass Stage */}
      <section className={`hero-card ${heroTone} col`} style={{ gap: 16, order: sectionPos('pc') }}>
        <div className="hero-orb-glow" aria-hidden="true" />
        <div className="row-between" style={{ position: 'relative', zIndex: 1, alignItems: 'flex-start' }}>
          <div className="row" style={{ gap: 12 }}>
            <div className="hero-medallion">
              <Laptop size={22} />
            </div>
            <div>
              <div className="hero-muted">حالة الكمبيوتر</div>
              <div className="hero-device-name">
                {primaryDesktop
                  ? primaryDesktop.name
                  : loaded
                    ? 'لم يتم إقران كمبيوتر بعد'
                    : 'جارٍ التحقق...'}
              </div>
            </div>
          </div>
          {primaryDesktop && (
            <span
              className={`hero-badge ${primaryDesktop.online || hasActiveDesktopSession ? 'online' : ''}`}
              data-testid="home-pc-presence"
            >
              <span className={`status-dot ${primaryDesktop.online || hasActiveDesktopSession ? 'pulse' : ''}`} />
              <span>
                {hasActiveDesktopSession
                  ? 'جلسة نشطة'
                  : primaryDesktop.online
                    ? 'متاح للاتصال'
                    : `غير متصل · ${formatRelativePastAr(primaryDesktop.lastSeenAt)}`}
              </span>
            </span>
          )}
        </div>

        <div style={{ position: 'relative', zIndex: 1 }}>
          {!loaded ? (
            <button type="button" className="btn btn-hero btn-block" data-testid="home-primary-cta" disabled>
              <Monitor size={20} />
              <span>جارٍ التحقق...</span>
            </button>
          ) : !primaryDesktop ? (
            <button
              type="button"
              className="btn btn-hero btn-block"
              data-testid="home-primary-cta"
              onClick={() => {
                hapticTap();
                navigate('/pair');
              }}
            >
              <QrCode size={20} />
              <span>ربط الكمبيوتر</span>
            </button>
          ) : hasActiveDesktopSession ? (
            <button
              type="button"
              className="btn btn-hero btn-block"
              data-testid="home-primary-cta"
              onClick={() => {
                hapticTap();
                navigate('/computer');
              }}
            >
              <PlayCircle size={20} />
              <span>العودة إلى الجلسة</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-hero btn-block"
              data-testid="home-primary-cta"
              disabled={!primaryDesktop.online}
              onClick={() => {
                hapticTap();
                navigate(`/computer?desktopId=${primaryDesktop.deviceId}&autoStart=1`);
              }}
            >
              <Monitor size={20} />
              <span>فتح سطح المكتب</span>
            </button>
          )}
        </div>
      </section>

      {/* Daily Smart Briefing, Jarvis Scenes, Universal Clipboard & Autonomous Missions */}
      <div className="home-section" style={{ order: sectionPos('briefing') }}>
        <DailyBriefingCard />
      </div>
      <div className="home-section" style={{ order: sectionPos('scenes') }}>
        <JarvisScenesCard pcOnline={Boolean(primaryDesktop?.online)} />
      </div>
      <div className="home-section" style={{ order: sectionPos('clipboard') }}>
        <UniversalClipboardCard pcOnline={Boolean(primaryDesktop?.online)} />
      </div>
      <div className="home-section" style={{ order: sectionPos('clipboard') }}>
        <MissionsCard />
      </div>

      {/* 2-Column Liquid Glass Bento Highlights (Non-duplicate live previews only) */}
      <section className="bento-grid" aria-label="ملخص سريع" style={{ order: sectionPos('quick') }}>
        <button
          type="button"
          className="bento-card glass"
          onClick={() => {
            hapticTap();
            navigate('/tasks');
          }}
          style={cardOrder('next')}
        >
          <div className="row-between" style={{ inlineSize: '100%' }}>
            <span className="bento-icon-badge blue">
              <Calendar size={18} />
            </span>
            <ArrowUpLeft size={15} className="bento-arrow" />
          </div>
          <div className="bento-label">أقرب موعد</div>
          {nextAppt ? (
            <>
              <div className="bento-value truncate-2">{nextAppt.task.title}</div>
              {nextAppt.startTime && (
                <div className="bento-meta row" style={{ gap: 4 }}>
                  <Clock size={12} />
                  <span>
                    {formatAppointmentTimeWithTz(
                      nextAppt.occurrenceDate,
                      nextAppt.startTime,
                      nextAppt.task.tz,
                      viewerTz
                    )}
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="bento-value muted-value">يومك هادئ</div>
              <div className="bento-meta">لا توجد مواعيد قادمة</div>
            </>
          )}
        </button>

        <button
          type="button"
          className="bento-card glass"
          onClick={() => {
            hapticTap();
            navigate('/files');
          }}
          style={cardOrder('transfer')}
        >
          <div className="row-between" style={{ inlineSize: '100%' }}>
            <span className="bento-icon-badge indigo">
              <FolderOpen size={18} />
            </span>
            {lastTransfer ? (
              <span
                className={`badge ${lastTransfer.status === 'completed' ? 'badge-success' : 'badge-muted'}`}
                style={{ fontSize: '0.7rem', padding: '3px 8px' }}
              >
                {lastTransfer.status === 'completed'
                  ? 'مكتمل'
                  : lastTransfer.status === 'active'
                    ? 'جارٍ'
                    : 'متوقف'}
              </span>
            ) : (
              <ArrowUpLeft size={15} className="bento-arrow" />
            )}
          </div>
          <div className="bento-label">آخر عملية نقل</div>
          {lastTransfer ? (
            <>
              <div className="bento-value truncate-1">
                <bdi dir="auto">{lastTransfer.name}</bdi>
              </div>
              <div className="bento-meta ltr-inline tabular-nums">
                {formatBytesAr(lastTransfer.size)} · {lastTransfer.progressPct}%
              </div>
            </>
          ) : (
            <>
              <div className="bento-value muted-value">التنزيلات</div>
              <div className="bento-meta">لا عمليات نقل بعد</div>
            </>
          )}
        </button>
      </section>

      {/* Interactive Today's Tasks Quick Checklist */}
      <section className="card col" style={{ gap: 12, order: sectionPos('schedule') }}>
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            <Calendar size={18} color="var(--primary)" />
            <h2 className="card-title" style={{ margin: 0 }}>جدول اليوم</h2>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              hapticTap();
              navigate('/tasks');
            }}
          >
            فتح المهام
          </button>
        </div>

        {todayOccs.length === 0 ? (
          <div className="row muted" style={{ paddingBlock: 4 }}>
            <CheckCircle2 size={16} />
            <span>لا توجد مهام مجدولة لليوم بعد.</span>
          </div>
        ) : (
          <div className="list-group">
            {todayOccs.slice(0, 4).map((occ) => (
              <div key={`${occ.task.id}:${occ.occurrenceDate}`} className="list-row">
                <div className="row" style={{ minInlineSize: 0, flex: 1 }}>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{
                      border: 'none',
                      background: 'transparent',
                      inlineSize: 36,
                      blockSize: 36,
                      minInlineSize: 36,
                      minBlockSize: 36,
                    }}
                    aria-label={`تبديل إنجاز ${occ.task.title}`}
                    onClick={() => {
                      hapticTap(6);
                      void taskSyncEngine.editOccurrenceWithScope(
                        occ,
                        { status: occ.task.status === 'done' ? 'todo' : 'done' },
                        occ.isRecurring && !occ.isOverride ? 'this' : 'all'
                      );
                    }}
                  >
                    {occ.task.status === 'done' ? (
                      <CheckCircle2 size={20} color="var(--success)" />
                    ) : (
                      <Circle size={20} color="var(--text-muted)" />
                    )}
                  </button>
                  <span
                    className="truncate-1"
                    style={{
                      textDecoration: occ.task.status === 'done' ? 'line-through' : 'none',
                      opacity: occ.task.status === 'done' ? 0.6 : 1,
                    }}
                  >
                    {occ.task.title}
                  </span>
                </div>
                {occ.startTime && (
                  <span className="muted" style={{ fontSize: '0.8rem', flexShrink: 0 }}>
                    {formatAppointmentTimeWithTz(
                      occ.occurrenceDate,
                      occ.startTime,
                      occ.task.tz,
                      viewerTz
                    )}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
