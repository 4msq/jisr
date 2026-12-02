import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { Home, Monitor, FolderOpen, CheckSquare, MessageSquare } from 'lucide-react';
import { hapticTap, TAB_ORDER } from './routes';

const TABS = [
  { to: '/', label: 'الرئيسية', icon: Home, end: true },
  { to: '/computer', label: 'الكمبيوتر', icon: Monitor, end: false },
  { to: '/files', label: 'الملفات', icon: FolderOpen, end: false },
  { to: '/tasks', label: 'المهام', icon: CheckSquare, end: false },
  { to: '/assistant', label: 'المساعد', icon: MessageSquare, end: false },
] as const;

interface LiquidTabBarProps {
  compact: boolean;
}

export const LiquidTabBar: React.FC<LiquidTabBarProps> = ({ compact }) => {
  const location = useLocation();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const [lens, setLens] = useState<{ left: number; width: number; visible: boolean }>({
    left: 0,
    width: 0,
    visible: false,
  });
  const [gliding, setGliding] = useState(false);
  const prevIdxRef = useRef<number | undefined>(undefined);

  const activeIdx = TAB_ORDER[location.pathname];

  const measureLens = useCallback(() => {
    const track = trackRef.current;
    if (!track || activeIdx === undefined) {
      setLens((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const el = itemRefs.current[activeIdx];
    if (!el) return;

    const trackRect = track.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (trackRect.width <= 0 || elRect.width <= 0) return;

    const nextLeft = elRect.left - trackRect.left;
    const nextWidth = elRect.width;

    setLens((prev) => {
      if (
        prev.visible &&
        Math.abs(prev.left - nextLeft) < 0.5 &&
        Math.abs(prev.width - nextWidth) < 0.5
      ) {
        return prev;
      }
      return { left: nextLeft, width: nextWidth, visible: true };
    });
  }, [activeIdx]);

  useLayoutEffect(() => {
    measureLens();
  }, [measureLens, compact]);

  useEffect(() => {
    if (prevIdxRef.current !== undefined && activeIdx !== undefined && prevIdxRef.current !== activeIdx) {
      setGliding(true);
      const t = window.setTimeout(() => setGliding(false), 320);
      prevIdxRef.current = activeIdx;
      return () => window.clearTimeout(t);
    }
    prevIdxRef.current = activeIdx;
  }, [activeIdx]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const ro = new ResizeObserver(() => measureLens());
    ro.observe(track);
    window.addEventListener('resize', measureLens);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measureLens);
    };
  }, [measureLens]);

  return (
    <nav
      className={`bottom-nav ${compact ? 'is-compact' : ''}`}
      aria-label="التنقل الرئيسي"
    >
      <div className="bottom-nav-capsule glass-strong" ref={trackRef}>
        <div
          aria-hidden="true"
          className={`tab-lens-pill ${lens.visible ? 'visible' : ''} ${gliding ? 'gliding' : ''}`}
          style={{
            width: `${lens.width}px`,
            transform: `translate3d(${lens.left}px, 0, 0)`,
          }}
        />
        {TABS.map((tab, idx) => {
          const Icon = tab.icon;
          return (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              ref={(node) => {
                itemRefs.current[idx] = node;
              }}
              onClick={() => hapticTap(8)}
              className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
            >
              <span className="nav-icon-wrap">
                <Icon size={20} strokeWidth={2.1} />
              </span>
              <span className="nav-label">{tab.label}</span>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
};
