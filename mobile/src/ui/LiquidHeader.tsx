import React from 'react';
import { ChevronRight, Settings as SettingsIcon } from 'lucide-react';
import { hapticTap, type RouteMeta } from './routes';

interface LiquidHeaderProps {
  route: RouteMeta;
  isSubPage: boolean;
  isCollapsed: boolean;
  wsOnline: boolean;
  onBack: () => void;
  onOpenSettings: () => void;
}

export const LiquidHeader: React.FC<LiquidHeaderProps> = ({
  route,
  isSubPage,
  isCollapsed,
  wsOnline,
  onBack,
  onOpenSettings,
}) => {
  const isSettingsPage = route.path === '/settings';

  return (
    <header className={`app-header ${isCollapsed || isSubPage ? 'is-collapsed' : ''}`}>
      <div className="app-header-bar">
        <div className="app-header-start">
          {isSubPage ? (
            <button
              type="button"
              className="glass-back-pill"
              aria-label="رجوع"
              title="رجوع"
              onClick={() => {
                hapticTap(8);
                onBack();
              }}
            >
              <ChevronRight size={18} strokeWidth={2.4} />
              <span>رجوع</span>
            </button>
          ) : (
            <div className="app-brand">
              <span className="brand-mark">
                <img src="/icon.svg?v=bridge1" alt="" width={28} height={28} />
              </span>
              <span className="brand-name">جسر</span>
            </div>
          )}
        </div>

        <div
          className={`app-header-center ${isSubPage || isCollapsed ? 'visible' : ''}`}
          aria-hidden={!isSubPage && !isCollapsed}
        >
          <span className="app-header-title">{route.title}</span>
        </div>

        <div className="app-header-actions">
          <span
            className={`badge glass-chip header-status-chip ${wsOnline ? 'badge-success' : 'badge-warning'}`}
          >
            <span className={`status-dot ${wsOnline ? 'pulse' : ''}`} />
            <span className="header-status-text">
              {wsOnline ? 'متصل بالخادم' : 'غير متصل بالخادم'}
            </span>
          </span>
          {!isSettingsPage && (
            <button
              type="button"
              className="icon-btn glass-icon-btn"
              aria-label="الإعدادات"
              title="الإعدادات"
              onClick={() => {
                hapticTap(8);
                onOpenSettings();
              }}
            >
              <SettingsIcon size={18} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </header>
  );
};
