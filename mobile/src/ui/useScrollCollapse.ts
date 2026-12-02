import { useEffect, useRef, useState } from 'react';

export interface ScrollCollapseState {
  scrollY: number;
  isHeaderCollapsed: boolean;
  isTabBarCompact: boolean;
}

/**
 * Tracks scroll depth and direction to drive:
 * - iOS Large Title -> compact centered liquid glass header collapse
 * - Floating Liquid Glass Capsule Tab Bar smooth compact-on-scroll-down / expand-on-scroll-up
 */
export function useScrollCollapse(pathname: string): ScrollCollapseState {
  const [state, setState] = useState<ScrollCollapseState>({
    scrollY: 0,
    isHeaderCollapsed: false,
    isTabBarCompact: false,
  });

  const lastYRef = useRef(0);
  const compactRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    lastYRef.current = window.scrollY || 0;
    compactRef.current = false;
    setState({
      scrollY: window.scrollY || 0,
      isHeaderCollapsed: (window.scrollY || 0) > 34,
      isTabBarCompact: false,
    });
  }, [pathname]);

  useEffect(() => {
    const update = () => {
      rafRef.current = null;
      const y = Math.max(0, window.scrollY || 0);
      const delta = y - lastYRef.current;

      if (y < 36) {
        compactRef.current = false;
      } else if (delta > 8 && y > 84) {
        compactRef.current = true;
      } else if (delta < -8) {
        compactRef.current = false;
      }

      lastYRef.current = y;
      const collapsed = y > 34;
      const nextCompact = compactRef.current;

      setState((prev) => {
        if (
          prev.isHeaderCollapsed === collapsed &&
          prev.isTabBarCompact === nextCompact &&
          Math.abs(prev.scrollY - y) < 4
        ) {
          return prev;
        }
        return {
          scrollY: y,
          isHeaderCollapsed: collapsed,
          isTabBarCompact: nextCompact,
        };
      });
    };

    const onScroll = () => {
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(update);
      }
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  return state;
}
