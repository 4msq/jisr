import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  DndContext,
  PointerSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { DateTime } from 'luxon';
import {
  Bell,
  Calendar,
  CheckCircle2,
  Circle,
  Clock,
  Edit3,
  PhoneCall,
  Plus,
  RefreshCw,
  Repeat,
  Trash2,
} from 'lucide-react';
import {
  addDaysIso,
  addMinutesToHHmm,
  buildRRuleString,
  expandTasksInRange,
  formatArabicDate,
  formatAppointmentTimeWithTz,
  WEEKDAYS_AR,
  type ReminderType,
  type TaskKind,
  type TaskOccurrence,
  type TaskRecord,
} from '@jisr/shared';
import { fetchAccountMe } from '../lib/api';
import { mobileDb } from '../lib/db';
import { navContextStore } from '../lib/navContext';
import { taskSyncEngine } from '../lib/sync';

const PRIORITY_LABELS: Record<number, { text: string; cls: string }> = {
  0: { text: 'منخفضة', cls: 'badge-muted' },
  1: { text: 'عادية', cls: 'badge-muted' },
  2: { text: 'مهمة', cls: 'badge-warning' },
  3: { text: 'عاجلة', cls: 'badge-danger' },
};

function DraggableTaskItem({
  occ,
  viewerTz,
  onToggleDone,
  onEdit,
  onQuickShift,
}: {
  occ: TaskOccurrence;
  viewerTz: string;
  onToggleDone: (occ: TaskOccurrence) => void;
  onEdit: (occ: TaskOccurrence) => void;
  onQuickShift: (occ: TaskOccurrence, deltaMin: number) => void;
}) {
  const dragId = `${occ.task.id}::${occ.occurrenceDate}`;
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: dragId,
    data: { occ },
  });

  const style: React.CSSProperties = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    opacity: isDragging ? 0.65 : 1,
    padding: 10,
    borderRadius: 10,
    background: 'var(--surface)',
    border: '1px solid var(--border)',
  };

  return (
    <div ref={setNodeRef} style={style} {...listeners} {...attributes} data-testid={`week-task-${occ.task.id}`}>
      <div className="row-between">
        <div className="row" style={{ flex: 1 }}>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 28, height: 28, border: 'none', background: 'transparent' }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleDone(occ);
            }}
            aria-label="تبديل الإنجاز"
          >
            {occ.task.status === 'done' ? <CheckCircle2 size={18} color="var(--success)" /> : <Circle size={18} />}
          </button>
          <div>
            <div style={{ fontWeight: 600, textDecoration: occ.task.status === 'done' ? 'line-through' : 'none' }}>
              {occ.task.title}
            </div>
            <div className="muted" style={{ fontSize: '0.8rem' }}>
              {occ.startTime
                ? formatAppointmentTimeWithTz(occ.occurrenceDate, occ.startTime, occ.task.tz, viewerTz)
                : 'مهمة مرنة'}{' '}
              · {occ.task.durationMin} د
              {occ.isRecurring && ' · متكررة'}
            </div>
          </div>
        </div>

        <div className="row" style={{ gap: 4 }} onPointerDown={(e) => e.stopPropagation()}>
          {occ.startTime && (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ padding: '4px 7px', fontSize: '0.75rem' }}
                onClick={() => onQuickShift(occ, -15)}
              >
                -15د
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ padding: '4px 7px', fontSize: '0.75rem' }}
                onClick={() => onQuickShift(occ, 15)}
              >
                +15د
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 30, height: 30 }}
            onClick={() => onEdit(occ)}
            aria-label="تعديل"
          >
            <Edit3 size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

function DroppableDayColumn({
  date,
  isToday,
  children,
}: {
  date: string;
  isToday: boolean;
  children: React.ReactNode;
}) {
  const { isOver, setNodeRef } = useDroppable({ id: `day:${date}`, data: { date } });
  return (
    <div
      ref={setNodeRef}
      data-testid={`week-day-${date}`}
      className="card col"
      style={{
        padding: 12,
        gap: 8,
        borderColor: isOver ? 'var(--primary)' : isToday ? '#93c5fd' : 'var(--border)',
        background: isOver ? 'var(--primary-soft)' : 'var(--surface-alt)',
      }}
    >
      {children}
    </div>
  );
}

export const TasksPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const viewerTz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh', []);
  const todayDate = useMemo(() => DateTime.now().setZone(viewerTz).toISODate()!, [viewerTz]);
  const savedCtx = navContextStore.getTasks();

  const [view, setView] = useState<'daily' | 'weekly'>(savedCtx.view);
  const [selectedDate, setSelectedDate] = useState<string>(
    searchParams.get('date') || savedCtx.selectedDate || todayDate
  );
  const [weekStartDay, setWeekStartDay] = useState<number>(6); // Saturday default
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [outboxCount, setOutboxCount] = useState(0);
  const [outboxTaskIds, setOutboxTaskIds] = useState<Set<string>>(new Set());
  const [syncError, setSyncError] = useState<string | null>(null);
  const handledEditParamRef = useRef<string | null>(null);

  useEffect(() => {
    navContextStore.patchTasks({ view, selectedDate });
  }, [view, selectedDate]);

  // Scope prompt for recurring edits
  const [pendingScopeAction, setPendingScopeAction] = useState<{
    occ: TaskOccurrence;
    updates: Partial<TaskRecord>;
    label: string;
  } | null>(null);

  // Editor modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingOcc, setEditingOcc] = useState<TaskOccurrence | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formKind, setFormKind] = useState<TaskKind>('appointment');
  const [formDate, setFormDate] = useState(todayDate);
  const [formTime, setFormTime] = useState('10:00');
  const [formDuration, setFormDuration] = useState(30);
  const [formPriority, setFormPriority] = useState<0 | 1 | 2 | 3>(1);
  const [formRepeat, setFormRepeat] = useState<'none' | 'daily' | 'weekly' | 'monthly'>('none');
  const [formWeekdays, setFormWeekdays] = useState<number[]>([0]);
  const [formUntil, setFormUntil] = useState('');
  const [formCount, setFormCount] = useState('');
  const [formReminderType, setFormReminderType] = useState<ReminderType>('none');
  const [formReminderOffset, setFormReminderOffset] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);

  const sensors = useSensors(
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );

  const reloadLocal = useCallback(async () => {
    setTasks(await taskSyncEngine.getAllActiveTasks());
    setOutboxCount(await taskSyncEngine.getPendingOutboxCount());
    const pendingRows = await mobileDb.outbox.toArray();
    setOutboxTaskIds(new Set(pendingRows.map((r) => r.task.id)));
  }, []);

  useEffect(() => {
    taskSyncEngine.init();
    void reloadLocal();
    void taskSyncEngine.syncNow().then((r) => {
      if (!r.ok && r.error) setSyncError(r.error);
      else setSyncError(null);
    });
    void fetchAccountMe()
      .then((me) => {
        if (typeof me.settings?.weekStartDay === 'number') {
          setWeekStartDay(me.settings.weekStartDay);
        }
      })
      .catch(() => {});

    return taskSyncEngine.subscribe(() => {
      void reloadLocal();
    });
  }, [reloadLocal]);

  const weekDates = useMemo(() => {
    const dt = DateTime.fromISO(selectedDate, { zone: viewerTz });
    const jsDay = dt.weekday % 7; // 0=Sun..6=Sat
    const diff = (jsDay - weekStartDay + 7) % 7;
    const start = dt.minus({ days: diff }).toISODate()!;
    return Array.from({ length: 7 }, (_, i) => addDaysIso(start, i));
  }, [selectedDate, weekStartDay, viewerTz]);

  const dailyOccurrences = useMemo(
    () => expandTasksInRange(tasks, selectedDate, selectedDate),
    [tasks, selectedDate]
  );

  const weeklyOccurrences = useMemo(
    () => expandTasksInRange(tasks, weekDates[0], weekDates[6]),
    [tasks, weekDates]
  );

  const overdueTasks = useMemo(
    () =>
      tasks
        .filter((t) => !t.deletedAt && t.status === 'todo' && !t.rrule && t.date < todayDate)
        .sort((a, b) => b.priority - a.priority || a.date.localeCompare(b.date)),
    [tasks, todayDate]
  );

  const appointments = dailyOccurrences.filter((o) => o.task.kind === 'appointment');
  const flexibles = dailyOccurrences.filter((o) => o.task.kind === 'flexible');

  // Auto-open editor when navigated from Assistant appointment card (?editTaskId=...)
  useEffect(() => {
    const editId = searchParams.get('editTaskId');
    if (!editId || handledEditParamRef.current === editId || tasks.length === 0) return;
    const foundTask = tasks.find((t) => t.id === editId);
    if (!foundTask) return;
    handledEditParamRef.current = editId;
    const occDate = searchParams.get('date') || foundTask.date;
    setSelectedDate(occDate);
    openEditEditor({
      task: foundTask,
      occurrenceDate: occDate,
      startTime: foundTask.startTime,
      isOverride: Boolean(foundTask.seriesId),
      isRecurring: Boolean(foundTask.rrule),
    });
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('editTaskId');
    setSearchParams(nextParams, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, tasks]);

  const openNewEditor = () => {
    setEditingOcc(null);
    setFormTitle('');
    setFormNotes('');
    setFormKind('appointment');
    setFormDate(selectedDate);
    setFormTime('10:00');
    setFormDuration(30);
    setFormPriority(1);
    setFormRepeat('none');
    setFormWeekdays([DateTime.fromISO(selectedDate).weekday % 7]);
    setFormUntil('');
    setFormCount('');
    setFormReminderType('none');
    setFormReminderOffset(0);
    setFormError(null);
    setEditorOpen(true);
  };

  const openEditEditor = (occ: TaskOccurrence) => {
    setEditingOcc(occ);
    setFormTitle(occ.task.title);
    setFormNotes(occ.task.notes || '');
    setFormKind(occ.task.kind);
    setFormDate(occ.occurrenceDate);
    setFormTime(occ.startTime || '10:00');
    setFormDuration(occ.task.durationMin || 30);
    setFormPriority(occ.task.priority);
    if (occ.task.rrule?.includes('FREQ=DAILY')) setFormRepeat('daily');
    else if (occ.task.rrule?.includes('FREQ=WEEKLY')) setFormRepeat('weekly');
    else if (occ.task.rrule?.includes('FREQ=MONTHLY')) setFormRepeat('monthly');
    else setFormRepeat('none');
    setFormUntil('');
    setFormCount('');
    setFormReminderType(occ.task.reminder?.type || 'none');
    setFormReminderOffset(occ.task.reminder?.offsetMin ?? 0);
    setFormError(null);
    setEditorOpen(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      setFormError('يرجى إدخال عنوان المهمة');
      return;
    }

    const rruleStr =
      formRepeat === 'none'
        ? null
        : buildRRuleString({
            freq: formRepeat,
            weekdays: formRepeat === 'weekly' ? formWeekdays : undefined,
            untilDate: formUntil || null,
            count: formCount ? Number(formCount) : null,
          });

    const updates: Partial<TaskRecord> = {
      title: formTitle.trim(),
      notes: formNotes,
      kind: formKind,
      date: formDate,
      startTime: formKind === 'appointment' ? formTime || '09:00' : formTime || null,
      tz: editingOcc?.task.tz || viewerTz,
      durationMin: Math.max(5, Number(formDuration) || 30),
      priority: formPriority,
      rrule: rruleStr,
      reminder: {
        type: formReminderType,
        offsetMin: Number.isFinite(Number(formReminderOffset)) ? Math.max(0, Number(formReminderOffset)) : 0,
      },
    };

    if (!editingOcc) {
      const nowIso = new Date().toISOString();
      const rec: TaskRecord = {
        id: crypto.randomUUID(),
        accountId: '',
        title: updates.title!,
        notes: updates.notes!,
        kind: updates.kind!,
        date: updates.date!,
        startTime: updates.startTime ?? null,
        tz: updates.tz!,
        durationMin: updates.durationMin!,
        priority: updates.priority!,
        status: 'todo',
        rrule: updates.rrule ?? null,
        seriesId: null,
        originalDate: null,
        exdates: [],
        reminder: updates.reminder!,
        version: 1,
        seq: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      await taskSyncEngine.enqueueUpsert(rec);
      setEditorOpen(false);
      return;
    }

    if (editingOcc.isRecurring && !editingOcc.isOverride) {
      setEditorOpen(false);
      setPendingScopeAction({
        occ: editingOcc,
        updates,
        label: `حفظ تعديلات «${updates.title}»`,
      });
      return;
    }

    await taskSyncEngine.editOccurrenceWithScope(editingOcc, updates, 'all');
    setEditorOpen(false);
  };

  const handleToggleDone = async (occ: TaskOccurrence) => {
    const nextStatus = occ.task.status === 'done' ? 'todo' : 'done';
    if (occ.isRecurring && !occ.isOverride) {
      await taskSyncEngine.editOccurrenceWithScope(occ, { status: nextStatus }, 'this');
    } else {
      await taskSyncEngine.enqueueUpsert({ ...occ.task, status: nextStatus });
    }
  };

  const handleQuickShift = async (occ: TaskOccurrence, deltaMin: number) => {
    if (!occ.startTime) return;
    const shifted = addMinutesToHHmm(occ.startTime, deltaMin);
    const nextDate = shifted.dayDelta !== 0 ? addDaysIso(occ.occurrenceDate, shifted.dayDelta) : occ.occurrenceDate;
    const updates: Partial<TaskRecord> = { date: nextDate, startTime: shifted.time };

    if (occ.isRecurring && !occ.isOverride) {
      setPendingScopeAction({
        occ,
        updates,
        label: `نقل وقت «${occ.task.title}» إلى ${shifted.time}`,
      });
      return;
    }
    await taskSyncEngine.editOccurrenceWithScope(occ, updates, 'all');
  };

  const handleDragEnd = async (ev: DragEndEvent) => {
    const overId = ev.over?.id ? String(ev.over.id) : '';
    if (!overId.startsWith('day:')) return;
    const targetDate = overId.slice(4);
    const occ = ev.active.data.current?.occ as TaskOccurrence | undefined;
    if (!occ || occ.occurrenceDate === targetDate) return;

    const updates: Partial<TaskRecord> = { date: targetDate };
    if (occ.isRecurring && !occ.isOverride) {
      setPendingScopeAction({
        occ,
        updates,
        label: `نقل «${occ.task.title}» إلى ${formatArabicDate(targetDate, viewerTz)}`,
      });
      return;
    }
    await taskSyncEngine.editOccurrenceWithScope(occ, updates, 'all');
  };

  return (
    <div className="col">
      {/* Top toolbar */}
      <div className="card" style={{ padding: 12 }}>
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${view === 'daily' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setView('daily')}
            >
              يومي
            </button>
            <button
              type="button"
              className={`btn btn-sm ${view === 'weekly' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setView('weekly')}
            >
              أسبوعي
            </button>
          </div>

          <div className="row" style={{ gap: 6 }}>
            {outboxCount > 0 && (
              <span className="badge badge-warning">بانتظار المزامنة ({outboxCount})</span>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void taskSyncEngine.syncNow().then((r) => setSyncError(r.ok ? null : r.error || null))}
              aria-label="مزامنة"
            >
              <RefreshCw size={14} />
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={openNewEditor}>
              <Plus size={16} />
              <span>مهمة جديدة</span>
            </button>
          </div>
        </div>

        {syncError && (
          <div className="muted" style={{ color: 'var(--warning)', marginTop: 8, fontSize: '0.82rem' }}>
            تم الحفظ محليًا — ستتم المزامنة تلقائيًا عند عودة الاتصال ({syncError})
          </div>
        )}
      </div>

      {/* Scope selection modal for recurring occurrences */}
      {pendingScopeAction && (
        <div className="card col" style={{ borderColor: 'var(--primary)', background: 'var(--primary-soft)' }}>
          <strong>تعديل موعد متكرر</strong>
          <div className="muted">{pendingScopeAction.label}</div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={async () => {
                const act = pendingScopeAction;
                setPendingScopeAction(null);
                await taskSyncEngine.editOccurrenceWithScope(act.occ, act.updates, 'this');
              }}
            >
              هذا الموعد فقط
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                const act = pendingScopeAction;
                setPendingScopeAction(null);
                await taskSyncEngine.editOccurrenceWithScope(act.occ, act.updates, 'following');
              }}
            >
              هذا الموعد وما بعده
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPendingScopeAction(null)}>
              إلغاء
            </button>
          </div>
        </div>
      )}

      {/* Daily view */}
      {view === 'daily' && (
        <div className="col">
          <div className="card row-between" style={{ padding: 12 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSelectedDate(addDaysIso(selectedDate, -1))}
            >
              السابق
            </button>
            <div style={{ textAlign: 'center' }}>
              <strong>{formatArabicDate(selectedDate, viewerTz)}</strong>
              {selectedDate !== todayDate && (
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ marginTop: 4 }}
                    onClick={() => setSelectedDate(todayDate)}
                  >
                    العودة لليوم
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSelectedDate(addDaysIso(selectedDate, 1))}
            >
              التالي
            </button>
          </div>

          {overdueTasks.length > 0 && (
            <div className="card col" style={{ borderColor: 'var(--danger)' }}>
              <h2 className="card-title" style={{ color: 'var(--danger)' }}>
                مهام متأخرة ({overdueTasks.length})
              </h2>
              {overdueTasks.map((t) => (
                <div key={t.id} className="row-between" style={{ padding: 8, borderRadius: 8, background: 'var(--danger-soft)' }}>
                  <div className="row">
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 28, height: 28, border: 'none', background: 'transparent' }}
                      onClick={() => void taskSyncEngine.enqueueUpsert({ ...t, status: 'done' })}
                    >
                      <Circle size={18} />
                    </button>
                    <div>
                      <strong>{t.title}</strong>
                      <div className="muted" style={{ fontSize: '0.8rem' }}>
                        {formatArabicDate(t.date, t.tz)} · {t.durationMin} د
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void taskSyncEngine.enqueueUpsert({ ...t, date: todayDate })}
                  >
                    نقل لليوم
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="card col">
            <div className="row">
              <Clock size={18} color="var(--primary)" />
              <h2 className="card-title" style={{ margin: 0 }}>المواعيد حسب الساعة ({appointments.length})</h2>
            </div>
            {appointments.length === 0 ? (
              <div className="muted">لا توجد مواعيد ثابتة في هذا اليوم.</div>
            ) : (
              appointments.map((occ) => (
                <div
                  key={`${occ.task.id}:${occ.occurrenceDate}`}
                  data-testid={`daily-appt-${occ.task.id}`}
                  className="row-between"
                  style={{ padding: 10, borderRadius: 10, background: 'var(--surface-alt)' }}
                >
                  <div className="row" style={{ flex: 1 }}>
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 28, height: 28, border: 'none', background: 'transparent' }}
                      onClick={() => void handleToggleDone(occ)}
                    >
                      {occ.task.status === 'done' ? (
                        <CheckCircle2 size={18} color="var(--success)" />
                      ) : (
                        <Circle size={18} />
                      )}
                    </button>
                    <div>
                      <div style={{ fontWeight: 700, textDecoration: occ.task.status === 'done' ? 'line-through' : 'none' }}>
                        {occ.task.title}
                      </div>
                      <div className="muted" style={{ fontSize: '0.84rem' }}>
                        {occ.startTime
                          ? formatAppointmentTimeWithTz(occ.occurrenceDate, occ.startTime, occ.task.tz, viewerTz)
                          : ''}{' '}
                        · {occ.task.durationMin} دقيقة
                      </div>
                      <div className="row" style={{ gap: 6, marginTop: 4 }}>
                        <span className={`badge ${PRIORITY_LABELS[occ.task.priority].cls}`}>
                          {PRIORITY_LABELS[occ.task.priority].text}
                        </span>
                        {occ.isRecurring && (
                          <span className="badge badge-muted">
                            <Repeat size={12} /> متكرر
                          </span>
                        )}
                        {occ.task.reminder?.type === 'call' && (
                          <span className={`badge ${outboxTaskIds.has(occ.task.id) ? 'badge-warning' : 'badge-success'}`}>
                            <PhoneCall size={12} />{' '}
                            {outboxTaskIds.has(occ.task.id)
                              ? 'مكالمة جسر — بانتظار المزامنة'
                              : occ.task.reminder.offsetMin === 0
                                ? 'مكالمة جسر في الموعد'
                                : `مكالمة جسر قبل ${occ.task.reminder.offsetMin} د`}
                          </span>
                        )}
                        {occ.task.reminder?.type === 'notification' && (
                          <span className="badge badge-muted">
                            <Bell size={12} /> إشعار قبل {occ.task.reminder.offsetMin} د
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button type="button" className="icon-btn" onClick={() => openEditEditor(occ)} aria-label="تعديل">
                      <Edit3 size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => void taskSyncEngine.enqueueDelete(occ.task)}
                      aria-label="حذف"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="card col">
            <div className="row">
              <Calendar size={18} color="var(--primary)" />
              <h2 className="card-title" style={{ margin: 0 }}>المهام المرنة ({flexibles.length})</h2>
            </div>
            {flexibles.length === 0 ? (
              <div className="muted">لا توجد مهام مرنة لهذا اليوم.</div>
            ) : (
              flexibles.map((occ) => (
                <div
                  key={`${occ.task.id}:${occ.occurrenceDate}`}
                  className="row-between"
                  style={{ padding: 10, borderRadius: 10, background: 'var(--surface-alt)' }}
                >
                  <div className="row">
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 28, height: 28, border: 'none', background: 'transparent' }}
                      onClick={() => void handleToggleDone(occ)}
                    >
                      {occ.task.status === 'done' ? (
                        <CheckCircle2 size={18} color="var(--success)" />
                      ) : (
                        <Circle size={18} />
                      )}
                    </button>
                    <div>
                      <div style={{ fontWeight: 600, textDecoration: occ.task.status === 'done' ? 'line-through' : 'none' }}>
                        {occ.task.title}
                      </div>
                      <div className="muted" style={{ fontSize: '0.82rem' }}>
                        المدة: {occ.task.durationMin} د · {PRIORITY_LABELS[occ.task.priority].text}
                      </div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button type="button" className="icon-btn" onClick={() => openEditEditor(occ)} aria-label="تعديل">
                      <Edit3 size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => void taskSyncEngine.enqueueDelete(occ.task)}
                      aria-label="حذف"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Weekly view */}
      {view === 'weekly' && (
        <div className="col">
          <div className="card row-between" style={{ padding: 12 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSelectedDate(addDaysIso(selectedDate, -7))}
            >
              الأسبوع السابق
            </button>
            <div style={{ fontSize: '0.9rem', fontWeight: 700 }}>
              {formatArabicDate(weekDates[0], viewerTz)} — {formatArabicDate(weekDates[6], viewerTz)}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSelectedDate(addDaysIso(selectedDate, 7))}
            >
              الأسبوع التالي
            </button>
          </div>

          <div className="muted" style={{ fontSize: '0.82rem' }}>
            اسحب أي مهمة لنقلها إلى يوم آخر، أو استخدم أزرار ±15د لتعديل الوقت بسرعة.
          </div>

          <DndContext sensors={sensors} onDragEnd={(e) => void handleDragEnd(e)}>
            <div className="col">
              {weekDates.map((d) => {
                const dayItems = weeklyOccurrences.filter((o) => o.occurrenceDate === d);
                return (
                  <DroppableDayColumn key={d} date={d} isToday={d === todayDate}>
                    <div className="row-between">
                      <strong>{formatArabicDate(d, viewerTz)}</strong>
                      {d === todayDate && <span className="badge badge-success">اليوم</span>}
                    </div>
                    {dayItems.length === 0 ? (
                      <div className="muted" style={{ fontSize: '0.82rem' }}>لا توجد مهام</div>
                    ) : (
                      dayItems.map((occ) => (
                        <DraggableTaskItem
                          key={`${occ.task.id}:${occ.occurrenceDate}`}
                          occ={occ}
                          viewerTz={viewerTz}
                          onToggleDone={(o) => void handleToggleDone(o)}
                          onEdit={openEditEditor}
                          onQuickShift={(o, dm) => void handleQuickShift(o, dm)}
                        />
                      ))
                    )}
                  </DroppableDayColumn>
                );
              })}
            </div>
          </DndContext>
        </div>
      )}

      {/* Task editor modal */}
      {editorOpen && (
        <div className="modal-backdrop">
          <form className="card col modal-card" onSubmit={(e) => void handleSaveForm(e)}>
            <div className="row-between">
              <h2 className="card-title" style={{ margin: 0 }}>
                {editingOcc ? 'تعديل المهمة' : 'مهمة أو موعد جديد'}
              </h2>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditorOpen(false)}>
                إغلاق
              </button>
            </div>

            {formError && <div className="badge badge-danger">{formError}</div>}

            <div className="field">
              <label htmlFor="t-title">العنوان</label>
              <input
                id="t-title"
                className="input"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                placeholder="مثال: اجتماع المراجعة"
              />
            </div>

            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className={`btn btn-sm ${formKind === 'appointment' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setFormKind('appointment')}
              >
                موعد ثابت
              </button>
              <button
                type="button"
                className={`btn btn-sm ${formKind === 'flexible' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setFormKind('flexible')}
              >
                مهمة مرنة
              </button>
            </div>

            <div className="row" style={{ flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="t-date">التاريخ</label>
                <input
                  id="t-date"
                  type="date"
                  className="input ltr-inline"
                  value={formDate}
                  onChange={(e) => setFormDate(e.target.value)}
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="t-time">الوقت {formKind === 'flexible' ? '(اختياري)' : ''}</label>
                <input
                  id="t-time"
                  type="time"
                  className="input ltr-inline"
                  value={formTime}
                  onChange={(e) => setFormTime(e.target.value)}
                />
              </div>
            </div>

            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="t-dur">المدة (دقيقة)</label>
                <input
                  id="t-dur"
                  type="number"
                  min={5}
                  max={720}
                  className="input"
                  value={formDuration}
                  onChange={(e) => setFormDuration(Number(e.target.value))}
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="t-prio">الأولوية</label>
                <select
                  id="t-prio"
                  className="select"
                  value={formPriority}
                  onChange={(e) => setFormPriority(Number(e.target.value) as 0 | 1 | 2 | 3)}
                >
                  <option value={0}>منخفضة</option>
                  <option value={1}>عادية</option>
                  <option value={2}>مهمة</option>
                  <option value={3}>عاجلة</option>
                </select>
              </div>
            </div>

            <div className="field">
              <label htmlFor="t-repeat">التكرار</label>
              <select
                id="t-repeat"
                className="select"
                value={formRepeat}
                onChange={(e) => setFormRepeat(e.target.value as 'none' | 'daily' | 'weekly' | 'monthly')}
              >
                <option value="none">بدون تكرار</option>
                <option value="daily">يوميًا</option>
                <option value="weekly">أسبوعيًا</option>
                <option value="monthly">شهريًا</option>
              </select>
            </div>

            {formRepeat === 'weekly' && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                {WEEKDAYS_AR.map((dayName, idx) => {
                  const selected = formWeekdays.includes(idx);
                  return (
                    <button
                      key={idx}
                      type="button"
                      className={`btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() =>
                        setFormWeekdays((prev) =>
                          prev.includes(idx)
                            ? prev.length > 1
                              ? prev.filter((x) => x !== idx)
                              : prev
                            : [...prev, idx]
                        )
                      }
                    >
                      {dayName}
                    </button>
                  );
                })}
              </div>
            )}

            {formRepeat !== 'none' && (
              <div className="row">
                <div className="field" style={{ flex: 1 }}>
                  <label htmlFor="t-until">حتى تاريخ (اختياري)</label>
                  <input
                    id="t-until"
                    type="date"
                    className="input ltr-inline"
                    value={formUntil}
                    onChange={(e) => setFormUntil(e.target.value)}
                  />
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label htmlFor="t-count">أو عدد مرات</label>
                  <input
                    id="t-count"
                    type="number"
                    min={1}
                    max={365}
                    className="input"
                    value={formCount}
                    onChange={(e) => setFormCount(e.target.value)}
                  />
                </div>
              </div>
            )}

            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="t-rem-type">التذكير</label>
                <select
                  id="t-rem-type"
                  className="select"
                  value={formReminderType}
                  onChange={(e) => setFormReminderType(e.target.value as ReminderType)}
                >
                  <option value="none">بدون تذكير</option>
                  <option value="notification">إشعار</option>
                  <option value="call">مكالمة جسر التفاعلية</option>
                </select>
              </div>
              {formReminderType !== 'none' && (
                <div className="field" style={{ flex: 1 }}>
                  <label htmlFor="t-rem-off">قبل الموعد بـ (0 = في الموعد)</label>
                  <input
                    id="t-rem-off"
                    type="number"
                    min={0}
                    max={180}
                    className="input"
                    value={formReminderOffset}
                    onChange={(e) => setFormReminderOffset(Number(e.target.value))}
                  />
                </div>
              )}
            </div>

            <div className="field">
              <label htmlFor="t-notes">ملاحظات (اختياري)</label>
              <textarea
                id="t-notes"
                className="textarea"
                rows={2}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
              />
            </div>

            <button type="submit" className="btn btn-primary btn-block">
              حفظ
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
