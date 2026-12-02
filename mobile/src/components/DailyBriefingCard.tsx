import React, { useEffect, useState } from 'react';
import { Bell, Calendar, CloudSun, FileText, RefreshCw, Volume2, VolumeX } from 'lucide-react';
import type { DailyBriefingDto } from '@jisr/shared';
import { apiFetch } from '../lib/api';
import { speak, stop as stopTts } from '../lib/tts';
import { hapticTap } from '../ui/routes';

export const DailyBriefingCard: React.FC = () => {
  const [briefing, setBriefing] = useState<DailyBriefingDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [speaking, setSpeaking] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh';
      const data = await apiFetch<DailyBriefingDto>(`/api/briefing?tz=${encodeURIComponent(tz)}`);
      setBriefing(data);
    } catch {
      // offline fallback: simply hide card gracefully if never loaded
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    return () => {
      stopTts();
    };
  }, []);

  const handleToggleSpeak = async () => {
    hapticTap();
    if (!briefing) return;
    if (speaking) {
      stopTts();
      setSpeaking(false);
      return;
    }
    setSpeaking(true);
    try {
      await speak(briefing.spokenSummaryAr);
    } finally {
      setSpeaking(false);
    }
  };

  if (loading && !briefing) return null;
  if (!briefing) return null;

  return (
    <section className="card col" style={{ gap: 11 }} data-testid="daily-briefing-card">
      <div className="row-between" style={{ gap: 8 }}>
        <div className="col" style={{ gap: 2 }}>
          <div style={{ fontWeight: 800, fontSize: '0.98rem' }}>
            {briefing.greetingAr} · موجز اليوم
          </div>
          <div className="muted" style={{ fontSize: '0.76rem' }}>
            {briefing.dateAr} · {briefing.hijriDateAr}
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="briefing-speak-btn"
            onClick={() => void handleToggleSpeak()}
          >
            {speaking ? <VolumeX size={15} /> : <Volume2 size={15} />}
            <span>{speaking ? 'إيقاف' : 'اسمع الموجز'}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="تحديث الموجز"
            onClick={() => void load()}
            style={{ paddingInline: 9 }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        {briefing.weather && (
          <span className="badge badge-info">
            <CloudSun size={14} />
            <span>
              {briefing.weather.city} {briefing.weather.temperatureC}° · {briefing.weather.conditionAr}
            </span>
          </span>
        )}
        <span className="badge">
          <Calendar size={13} />
          <span>
            {briefing.agenda.total === 0
              ? 'لا توجد مواعيد اليوم'
              : `${briefing.agenda.remaining} متبقي من ${briefing.agenda.total}`}
          </span>
        </span>
        {briefing.recentFiles[0] && (
          <span className="badge">
            <FileText size={13} />
            <span style={{ maxInlineSize: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {briefing.recentFiles[0].name}
            </span>
          </span>
        )}
        {briefing.pcStatus.unreadAlerts > 0 && (
          <span className="badge badge-warning">
            <Bell size={13} />
            <span>{briefing.pcStatus.unreadAlerts} تنبيهات كمبيوتر</span>
          </span>
        )}
      </div>
    </section>
  );
};
