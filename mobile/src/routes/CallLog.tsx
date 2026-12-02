import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PhoneCall, RefreshCw, Settings } from 'lucide-react';
import { formatArabicDateTime, type CallJobDto } from '@jisr/shared';
import { DateTime } from 'luxon';
import { apiFetch } from '../lib/api';
import { StateBox } from '../components/AsyncState';

const STATUS_AR: Record<CallJobDto['status'], { label: string; cls: string }> = {
  scheduled: { label: 'مجدولة', cls: 'badge-muted' },
  dialing: { label: 'جارٍ الاتصال', cls: 'badge-warning' },
  ringing: { label: 'جارٍ الاتصال', cls: 'badge-warning' },
  no_answer: { label: 'لم يُرد', cls: 'badge-warning' },
  failed: { label: 'فشلت', cls: 'badge-danger' },
  confirmed: { label: 'أكّد المستخدم', cls: 'badge-success' },
  snoozed: { label: 'أجّل التذكير', cls: 'badge-muted' },
  canceled: { label: 'ملغاة', cls: 'badge-muted' },
  completed: { label: 'مكتملة', cls: 'badge-success' },
};

export const CallLogPage: React.FC = () => {
  const navigate = useNavigate();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
  const [jobs, setJobs] = useState<CallJobDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ jobs: CallJobDto[] }>('/api/calls/log');
      setJobs(res.jobs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل سجل المكالمات');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="col">
      <div className="card row-between">
        <div className="row">
          <PhoneCall size={20} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>سجل المكالمات التذكيرية</h2>
        </div>
        <div className="row">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
            <RefreshCw size={14} />
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/phone-setup')}>
            <Settings size={14} />
            <span>الإعداد</span>
          </button>
        </div>
      </div>

      {loading && <StateBox kind="loading" title="جارٍ تحميل سجل المكالمات..." />}
      {error && <StateBox kind="error" title="تعذر التحميل" reason={error} actionLabel="إعادة المحاولة" onAction={() => void load()} />}

      {!loading && jobs.length === 0 && (
        <div className="card muted">لا توجد مكالمات مسجلة بعد.</div>
      )}

      {jobs.map((j) => {
        const st = STATUS_AR[j.status] || { label: j.status, cls: 'badge-muted' };
        const dt = DateTime.fromISO(j.scheduledAt).setZone(tz);
        const dateStr = dt.toISODate() || '';
        const timeStr = dt.toFormat('HH:mm');
        return (
          <div key={j.id} className="card col" style={{ gap: 6 }} data-testid={`call-job-${j.id}`}>
            <div className="row-between">
              <strong>
                {j.taskTitle
                  ? j.taskTitle
                  : j.kind === 'test'
                    ? 'مكالمة اختبار'
                    : j.kind === 'snooze'
                      ? 'تذكير مؤجل (+10 د)'
                      : j.kind === 'retry'
                        ? `إعادة محاولة #${j.attempt}`
                        : 'طلب مباشر'}
              </strong>
              <span className={`badge ${st.cls}`}>{st.label}</span>
            </div>
            <div className="muted" style={{ fontSize: '0.84rem' }}>
              الموعد: {dateStr ? formatArabicDateTime(dateStr, timeStr, tz) : j.scheduledAt}
            </div>
            <div className="muted" style={{ fontSize: '0.82rem' }}>{j.messageText}</div>
            {j.lastError && <div style={{ color: 'var(--danger)', fontSize: '0.82rem' }}>{j.lastError}</div>}
          </div>
        );
      })}
    </div>
  );
};
