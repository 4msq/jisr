import React, { useEffect, useState } from 'react';
import { Bot, CheckCircle2, Loader2, PhoneCall, Play, XCircle } from 'lucide-react';
import type { BackgroundMissionDto } from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';

export const MissionsCard: React.FC = () => {
  const [missions, setMissions] = useState<BackgroundMissionDto[]>([]);
  const [goal, setGoal] = useState('');
  const [notifyByCall, setNotifyByCall] = useState(true);
  const [launching, setLaunching] = useState(false);

  const load = async () => {
    try {
      const res = await apiFetch<{ ok: boolean; missions: BackgroundMissionDto[] }>('/api/missions');
      setMissions(res.missions || []);
    } catch {
      // ignore offline
    }
  };

  useEffect(() => {
    void load();
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'mission.updated' && msg.mission) {
        setMissions((prev) => {
          const rest = prev.filter((m) => m.id !== msg.mission.id);
          return [msg.mission, ...rest].slice(0, 10);
        });
      }
    });
  }, []);

  const handleLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = goal.trim();
    if (!trimmed || launching) return;
    setLaunching(true);
    try {
      const res = await apiFetch<{ ok: boolean; mission: BackgroundMissionDto }>('/api/missions', {
        method: 'POST',
        body: JSON.stringify({ goal: trimmed, notifyByCall }),
      });
      if (res.mission) {
        setMissions((prev) => [res.mission, ...prev.filter((m) => m.id !== res.mission.id)].slice(0, 10));
      }
      setGoal('');
    } finally {
      setLaunching(false);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      await apiFetch(`/api/missions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' });
      await load();
    } catch {
      // ignore
    }
  };

  return (
    <div className="card col" style={{ gap: 10 }}>
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          <Bot size={18} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>
            وكيل المهام الخلفية المستقل
          </h2>
        </div>
        <span className="badge badge-muted">تلقائي</span>
      </div>

      <form onSubmit={handleLaunch} className="col" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 6 }}>
          <input
            className="input"
            style={{ flex: 1 }}
            placeholder="مثال: رتّب مجلد التنزيلات ولخّص ملفات اليوم..."
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={launching || !goal.trim()}>
            {launching ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
            <span>انطلق</span>
          </button>
        </div>
        <label className="row" style={{ gap: 6, fontSize: '0.8rem', cursor: 'pointer', color: 'var(--text-secondary)' }}>
          <input
            type="checkbox"
            checked={notifyByCall}
            onChange={(e) => setNotifyByCall(e.target.checked)}
          />
          <PhoneCall size={13} />
          <span>اتصل بي عبر مكالمة جسر التفاعلية عند الانتهاء</span>
        </label>
      </form>

      {missions.length > 0 && (
        <div className="col" style={{ gap: 8 }}>
          {missions.slice(0, 4).map((m) => (
            <div
              key={m.id}
              className="col"
              style={{
                gap: 6,
                padding: '9px 11px',
                borderRadius: 12,
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="row-between" style={{ gap: 6 }}>
                <strong style={{ fontSize: '0.84rem' }}>{m.goal}</strong>
                {m.status === 'running' ? (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancel(m.id)}>
                    إيقاف
                  </button>
                ) : m.status === 'completed' ? (
                  <span className="badge badge-success">
                    <CheckCircle2 size={12} /> تم
                  </span>
                ) : (
                  <span className="badge badge-danger">
                    <XCircle size={12} /> {m.status === 'canceled' ? 'ملغاة' : 'فشلت'}
                  </span>
                )}
              </div>

              <div style={{ height: 6, borderRadius: 99, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${m.status === 'completed' ? 100 : Math.max(15, m.progressPct)}%`,
                    height: '100%',
                    borderRadius: 99,
                    background:
                      m.status === 'completed' ? '#34c759' : m.status === 'failed' ? '#ff453a' : 'var(--primary)',
                    transition: 'width 0.35s ease',
                  }}
                />
              </div>

              {m.resultSummary && (
                <div className="muted" style={{ fontSize: '0.78rem', lineHeight: 1.5 }}>
                  {m.resultSummary.slice(0, 220)}
                </div>
              )}
              {m.errorText && (
                <div style={{ fontSize: '0.78rem', color: 'var(--danger)' }}>{m.errorText}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
