import React, { useEffect, useMemo, useState } from 'react';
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
} from 'lucide-react';
import {
  expandTasksInRange,
  formatAppointmentTimeWithTz,
  formatBytesAr,
  formatRelativePastAr,
  type PairedDeviceDto,
  type TaskOccurrence,
} from '@jisr/shared';
import { fetchDevices, phoneWs } from '../lib/api';
import { mobileDb, type TransferHistoryRow } from '../lib/db';
import { taskSyncEngine } from '../lib/sync';
import { rtcSessionManager } from '../rtc/manager';
import { hapticTap } from '../ui/routes';
import { DailyBriefingCard } from '../components/DailyBriefingCard';
import { UniversalClipboardCard } from '../components/UniversalClipboardCard';
import { JarvisScenesCard } from '../components/JarvisScenesCard';
import { GlobalSearchAndActivityBar } from '../components/GlobalSearchAndActivityBar';
import { MissionsCard } from '../components/MissionsCard';
import { getHomeOrder, getSectionOrder, subscribeHomeOrder, type HomeCardId, type HomeSectionId } from '../lib/homeOrder';

export const HomePage: React.FC = () => {
  const navigate = useNavigate();
  const viewerTz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh', []);
  const todayDate = useMemo(() => DateTime.now().setZone(viewerTz).toISODate()!, [viewerTz]);

  const [desktops, setDesktops] = useState<PairedDeviceDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [lastTransfer, setLastTransfer] = useState<TransferHistoryRow | null>(null);
  const [todayOccs, setTodayOccs] = useState<TaskOccurrence[]>([]);
  const [rtcSnap, setRtcSnap] = useState(() => rtcSessionManager.getSnapshot());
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
  // CSS `order` re-positions the bento cards without touching their markup.
  const cardOrder = (id: HomeCardId) => ({ order: homeOrder.indexOf(id) });
  const sectionPos = (id: HomeSectionId) => sectionOrder.indexOf(id);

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
      }
    });
    return () => {
      unsubRtc();
      unsubSync();
      unsubWs();
    };
  }, [todayDate]);

  const primaryDesktop = desktops[0];
  const nextAppt = todayOccs.find((o) => o.task.kind === 'appointment' && o.task.status === 'todo');
  const doneCount = todayOccs.filter((o) => o.task.status === 'done').length;
  const totalCount = todayOccs.length;
  const completionPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const hasActiveDesktopSession =
    rtcSnap.purpose === 'desktop' && (rtcSnap.phase === 'connected' || rtcSnap.phase === 'reconnecting');

  const heroTone = hasActiveDesktopSession
    ? 'tone-active'
    : primaryDesktop?.online
      ? 'tone-online'
      : 'tone-idle';

  return (
    <div className="col" style={{ gap: 14 }}>
      <div style={{ order: -1 }}>
        <GlobalSearchAndActivityBar />
      </div>
      {/* Assistant & Live Voice Call Spotlight (Full Width Bento) */}
      <div className="bento-card bento-span-2 bento-ai glass" style={{ order: sectionPos('assistant') }}>
        <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="bento-ai-main"
            onClick={() => {
              hapticTap();
              navigate('/assistant');
            }}
          >
            <span className="bento-icon-badge cyan">
              <Sparkles size={20} />
            </span>
            <div className="col" style={{ gap: 2, textAlign: 'start' }}>
              <span className="bento-title">المساعد الذكي</span>
              <span className="bento-sub">تحكّم بالكمبيوتر والمهام بالمحادثة أو الصوت</span>
            </div>
          </button>
          <button
            type="button"
            className="btn btn-voice-live btn-sm"
            onClick={() => {
              hapticTap(10);
              navigate('/assistant?live=1');
            }}
          >
            <AudioWaveform size={17} />
            <span>اتصال صوتي مباشر</span>
          </button>
        </div>
      </div>

      {/* Sadu Game Admin Dashboard Quick Access */}
      <button
        type="button"
        className="card"
        style={{
          order: -1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '13px 16px',
          width: '100%',
          cursor: 'pointer',
          textAlign: 'start',
          borderColor: 'rgba(56, 189, 248, 0.35)',
          background: 'linear-gradient(135deg, rgba(14,165,233,0.14), rgba(99,102,241,0.12))',
        }}
        onClick={() => {
          hapticTap();
          navigate('/sadu');
        }}
      >
        <div className="row" style={{ gap: 12, alignItems: 'center' }}>
          <span className="bento-icon-badge cyan">
            <LayoutDashboard size={20} />
          </span>
          <div className="col" style={{ gap: 2 }}>
            <span className="bento-title">لوحة سدو (Sadu Dashboard)</span>
            <span className="bento-sub">تحكم كامل بالتقارير والإحصائيات والإدارة بدون تسجيل دخول متكرر</span>
          </div>
        </div>
        <ArrowUpLeft size={18} style={{ opacity: 0.75, flexShrink: 0 }} />
      </button>

      {/* Hero PC Continuity Liquid Glass Card */}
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

      {/* Daily Smart Briefing, Jarvis Scenes & Universal Clipboard */}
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

      {/* 2-Column Apple Liquid Glass Bento Widgets */}
      <section className="bento-grid" aria-label="الوصول السريع والملخص" style={{ order: sectionPos('quick') }}>
        {/* Next Appointment Bento Widget */}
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

        {/* Today's Tasks Bento Widget */}
        <button
          type="button"
          className="bento-card glass"
          onClick={() => {
            hapticTap();
            navigate('/tasks');
          }}
          style={cardOrder('today')}
        >
          <div className="row-between" style={{ inlineSize: '100%' }}>
            <span className="bento-icon-badge green">
              <CheckSquare size={18} />
            </span>
            <span className="glass-chip bento-count-chip">
              {doneCount}/{totalCount}
            </span>
          </div>
          <div className="bento-label">مهام اليوم</div>
          <div className="bento-value">
            {totalCount === 0
              ? 'لا توجد مهام'
              : doneCount === totalCount
                ? 'أُنجزت جميعها'
                : `متبقي ${totalCount - doneCount}`}
          </div>
          <div className="gauge-track" style={{ marginTop: 4 }}>
            <div className="gauge-fill" style={{ width: `${completionPct}%` }} />
          </div>
        </button>

        {/* Last Transfer Bento Widget */}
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
              <div className="bento-meta ltr-inline">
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

        {/* Call Reminders Bento Widget */}
        <button
          type="button"
          className="bento-card glass"
          onClick={() => {
            hapticTap();
            navigate('/phone-setup');
          }}
          style={cardOrder('calls')}
        >
          <div className="row-between" style={{ inlineSize: '100%' }}>
            <span className="bento-icon-badge orange">
              <PhoneCall size={18} />
            </span>
            <ArrowUpLeft size={15} className="bento-arrow" />
          </div>
          <div className="bento-label">مكالمات جسر</div>
          <div className="bento-value">المكالمة التفاعلية</div>
          <div className="bento-meta">تذكيرات الاتصال والرد الذكي</div>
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
