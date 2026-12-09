import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { phoneWs } from '../lib/api';
import { navContextStore } from '../lib/navContext';
import { getRouteMeta, isTabRoot, TAB_ORDER } from '../ui/routes';
import { LiquidHeader } from '../ui/LiquidHeader';
import { LiquidTabBar } from '../ui/LiquidTabBar';
import { GlobalTransferSheet } from './GlobalTransferSheet';
import { GlobalAlertToast } from './GlobalAlertToast';
import { GlobalIncomingCallOverlay } from './GlobalIncomingCallOverlay';
import { useScrollCollapse } from '../ui/useScrollCollapse';
import { useSwipeBack } from '../ui/useSwipeBack';

type StageTransition = 'slide-forward' | 'slide-back' | 'slide-push' | 'slide-pop' | 'fade-in';

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();
  const [wsOnline, setWsOnline] = useState(phoneWs.isConnected());
  const prevPathRef = useRef<string | null>(null);

  useEffect(() => {
    void phoneWs.connect();
    return phoneWs.onStatus(setWsOnline);
  }, []);

  // Track mobile virtual keyboard height via visualViewport so sticky bars & modals stay visible
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onViewportChange = () => {
      const kbHeight = Math.max(0, Math.round(window.innerHeight - vv.height));
      const isOpen = kbHeight > 110;
      document.documentElement.style.setProperty('--kb-offset', isOpen ? `${kbHeight}px` : '0px');
      document.documentElement.classList.toggle('kb-open', isOpen);
    };
    vv.addEventListener('resize', onViewportChange);
    vv.addEventListener('scroll', onViewportChange);
    return () => {
      vv.removeEventListener('resize', onViewportChange);
      vv.removeEventListener('scroll', onViewportChange);
      document.documentElement.style.setProperty('--kb-offset', '0px');
      document.documentElement.classList.remove('kb-open');
    };
  }, []);

  const routeMeta = useMemo(() => getRouteMeta(location.pathname), [location.pathname]);
  const isSubPage = !isTabRoot(location.pathname);
  const isWideComputer = location.pathname === '/computer';
  const isAssistantPage = location.pathname === '/assistant';

  const transitionClass = useMemo<StageTransition>(() => {
    const prev = prevPathRef.current;
    const cur = location.pathname;
    if (!prev || prev === cur) return 'fade-in';

    const prevIdx = TAB_ORDER[prev];
    const curIdx = TAB_ORDER[cur];

    // Switching between main tabs: directional glide matching RTL tab order
    if (prevIdx !== undefined && curIdx !== undefined) {
      return curIdx > prevIdx ? 'slide-forward' : 'slide-back';
    }
    // Navigating into a sub-page (push)
    if (curIdx === undefined) {
      return navType === 'POP' ? 'slide-pop' : 'slide-push';
    }
    // Returning from a sub-page to a tab root (pop)
    return 'slide-pop';
  }, [location.pathname, navType]);

  // Save/restore scroll smoothly across routes
  useEffect(() => {
    const prev = prevPathRef.current;
    if (prev && prev !== location.pathname) {
      if (isTabRoot(prev)) {
        navContextStore.setScrollY(prev, window.scrollY || 0);
      }
      const nextY = isTabRoot(location.pathname)
        ? navContextStore.getScrollY(location.pathname)
        : 0;
      window.scrollTo({ top: nextY, behavior: 'instant' as ScrollBehavior });
    }
    prevPathRef.current = location.pathname;
  }, [location.pathname]);

  const { scrollY, isHeaderCollapsed, isTabBarCompact } = useScrollCollapse(location.pathname);

  const handleBack = useCallback(() => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/');
    }
  }, [navigate]);

  const swipe = useSwipeBack(isSubPage, handleBack);

  const stageStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!swipe.active) return undefined;
    const scale = 1 - swipe.progress * 0.025;
    const radius = Math.round(swipe.progress * 28);
    return {
      transform: `translate3d(${swipe.offsetX}px, 0, 0) scale(${scale.toFixed(4)})`,
      opacity: swipe.settling === 'complete' ? 0.35 : 1 - swipe.progress * 0.14,
      borderRadius: radius > 0 ? `${radius}px` : undefined,
      transition:
        swipe.settling === 'none'
          ? 'none'
          : swipe.settling === 'complete'
            ? 'transform 170ms cubic-bezier(0.32, 0.72, 0, 1), opacity 170ms ease'
            : 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), opacity 240ms ease',
    };
  }, [swipe]);

  // Subtle scroll-linked parallax/fade for the iOS Large Title
  const largeTitleProgress = Math.min(1, scrollY / 44);

  return (
    <div
      className={`app-shell ${isWideComputer ? 'wide-computer' : ''} ${isAssistantPage ? 'is-assistant-page' : ''} ${isSubPage ? 'is-subpage' : ''}`}
    >
      {/* Living obsidian-indigo ambient mesh wallpaper behind translucent glass */}
      <div className="liquid-ambient-bg" aria-hidden="true">
        <span className="ambient-orb ambient-orb-1" />
        <span className="ambient-orb ambient-orb-2" />
        <span className="ambient-orb ambient-orb-3" />
      </div>

      {/* Interactive RTL swipe-back right-edge glass affordance pill */}
      {swipe.active && (
        <div
          aria-hidden="true"
          className="swipe-back-indicator glass-strong"
          style={{
            opacity: Math.min(1, swipe.progress * 2.2),
            transform: `translate3d(${Math.max(-24, swipe.offsetX * 0.22)}px, -50%, 0) scale(${(0.78 + swipe.progress * 0.28).toFixed(3)})`,
          }}
        >
          <ChevronRight size={20} strokeWidth={2.6} />
        </div>
      )}

      <LiquidHeader
        route={routeMeta}
        isSubPage={isSubPage}
        isCollapsed={isHeaderCollapsed}
        wsOnline={wsOnline}
        onBack={handleBack}
        onOpenSettings={() => navigate('/settings')}
      />

      <main className="app-main">
        <div
          key={location.pathname}
          className={`page-stage ${swipe.active ? 'is-swiping' : transitionClass}`}
          style={stageStyle}
        >
          {!isSubPage && !isAssistantPage && (
            <div
              className="ios-large-title-wrap"
              style={{
                opacity: Math.max(0, 1 - largeTitleProgress * 1.35),
                transform: `translate3d(0, ${-largeTitleProgress * 10}px, 0) scale(${1 - largeTitleProgress * 0.04})`,
              }}
            >
              <h1 className="ios-large-title">{routeMeta.title}</h1>
            </div>
          )}
          {children}
        </div>
      </main>

      <LiquidTabBar compact={isTabBarCompact} />
      <GlobalAlertToast />
      <GlobalTransferSheet />
      <GlobalIncomingCallOverlay />
    </div>
  );
};
