import React, { useEffect, useState } from 'react';
import {
  Briefcase,
  Check,
  Gamepad2,
  LayoutDashboard,
  Loader2,
  Moon,
  Shield,
  Sparkles,
} from 'lucide-react';
import type { JarvisSceneDto } from '@jisr/shared';
import { apiFetch } from '../lib/api';
import { hapticTap } from '../ui/routes';

function SceneIcon({ icon }: { icon: string }) {
  switch (icon) {
    case 'briefcase':
      return <Briefcase size={17} />;
    case 'gamepad':
      return <Gamepad2 size={17} />;
    case 'shield':
      return <Shield size={17} />;
    case 'moon':
      return <Moon size={17} />;
    default:
      return <Sparkles size={17} />;
  }
}

export const JarvisScenesCard: React.FC<{ pcOnline: boolean }> = ({ pcOnline }) => {
  const [scenes, setScenes] = useState<JarvisSceneDto[]>([]);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [hudBusy, setHudBusy] = useState(false);

  useEffect(() => {
    void apiFetch<{ items: JarvisSceneDto[] }>('/api/scenes')
      .then((res) => setScenes(res.items || []))
      .catch(() => {});
  }, []);

  const runScene = async (scene: JarvisSceneDto) => {
    hapticTap(10);
    setRunningId(scene.id);
    setStatusNote(null);
    try {
      const res = await apiFetch<{ ok: boolean; sceneName: string; stepsSucceeded: number; stepsTotal: number }>(
        `/api/scenes/${encodeURIComponent(scene.slug)}/run`,
        { method: 'POST', body: '{}' }
      );
      setStatusNote(
        res.ok
          ? `تم تفعيل ${res.sceneName} (${res.stepsSucceeded}/${res.stepsTotal}) ✓`
          : 'تأكد من اتصال الكمبيوتر لتنفيذ الوضع'
      );
      window.setTimeout(() => setStatusNote(null), 3500);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : 'تعذّر تنفيذ الوضع');
    } finally {
      setRunningId(null);
    }
  };

  const toggleDesktopHud = async () => {
    hapticTap();
    setHudBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; text?: string }>('/api/assistant/messages', {
        method: 'POST',
        body: JSON.stringify({ text: 'بدّل إظهار لوحة جسر الشفافة على الكمبيوتر' }),
      });
      if (res.ok) {
        setStatusNote('تم تبديل لوحة جسر على الكمبيوتر ✓');
        window.setTimeout(() => setStatusNote(null), 2600);
      }
    } catch {
      // ignore
    } finally {
      setHudBusy(false);
    }
  };

  if (scenes.length === 0) return null;

  return (
    <section className="card col" style={{ gap: 11 }} data-testid="jarvis-scenes-card">
      <div className="row-between" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className="bento-icon-badge blue" style={{ inlineSize: 34, blockSize: 34 }}>
            <Sparkles size={17} />
          </span>
          <div>
            <div style={{ fontWeight: 700, fontSize: '0.94rem' }}>أوضاع جسر الذكية</div>
            <div className="muted" style={{ fontSize: '0.75rem' }}>
              بضغطة زر أو قل: «يا جسر، وضع الشغل»
            </div>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!pcOnline || hudBusy}
          title="إظهار أو إخفاء لوحة جسر الشفافة على شاشة الويندوز"
          onClick={() => void toggleDesktopHud()}
        >
          <LayoutDashboard size={14} />
          <span>لوحة جسر</span>
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
        {scenes.slice(0, 6).map((s) => {
          const isRunning = runningId === s.id;
          return (
            <button
              key={s.id}
              type="button"
              disabled={runningId !== null || (!pcOnline && s.slug !== 'away')}
              data-testid={`scene-btn-${s.slug}`}
              onClick={() => void runScene(s)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 9,
                padding: '11px 12px',
                borderRadius: 15,
                border: '0.5px solid var(--border)',
                background: 'var(--surface-alt)',
                color: 'inherit',
                cursor: 'pointer',
                textAlign: 'start',
                opacity: !pcOnline && s.slug !== 'away' ? 0.55 : 1,
              }}
            >
              <span
                style={{
                  inlineSize: 32,
                  blockSize: 32,
                  borderRadius: 10,
                  display: 'grid',
                  placeItems: 'center',
                  flexShrink: 0,
                  background: 'rgba(10, 132, 255, 0.16)',
                  color: 'var(--primary)',
                }}
              >
                {isRunning ? <Loader2 size={16} className="spin" /> : <SceneIcon icon={s.icon} />}
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: '0.84rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {s.name}
                </div>
                <div className="muted" style={{ fontSize: '0.7rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {s.steps.length} خطوات
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {statusNote && (
        <div className="row" style={{ gap: 6, fontSize: '0.8rem', color: 'var(--success)', fontWeight: 600 }}>
          <Check size={14} />
          <span>{statusNote}</span>
        </div>
      )}
    </section>
  );
};
