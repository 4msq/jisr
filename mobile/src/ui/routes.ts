export interface RouteMeta {
  path: string;
  title: string;
  subtitle?: string;
  tabIndex?: number;
}

export const TAB_ROUTES: RouteMeta[] = [
  { path: '/', title: 'الرئيسية', subtitle: 'لوحة التحكم السريعة', tabIndex: 0 },
  { path: '/computer', title: 'الكمبيوتر', subtitle: 'البث المباشر والتحكم', tabIndex: 1 },
  { path: '/files', title: 'الملفات', subtitle: 'التنزيلات والمجلدات المشتركة', tabIndex: 2 },
  { path: '/tasks', title: 'المهام', subtitle: 'المواعيد والمهام اليومية', tabIndex: 3 },
  { path: '/assistant', title: 'المساعد', subtitle: 'المساعد الذكي والصوت المباشر', tabIndex: 4 },
];

export const SUB_ROUTES: RouteMeta[] = [
  { path: '/settings', title: 'الإعدادات' },
  { path: '/pair', title: 'ربط الكمبيوتر' },
  { path: '/phone-setup', title: 'تذكيرات الاتصال' },
  { path: '/calls', title: 'سجل المكالمات' },
  { path: '/sadu', title: 'لوحة سدو' },
  { path: '/budget', title: 'الميزانية اليومية' },
];

export const TAB_ORDER: Record<string, number> = {
  '/': 0,
  '/computer': 1,
  '/files': 2,
  '/tasks': 3,
  '/assistant': 4,
};

const ROUTE_MAP = new Map<string, RouteMeta>(
  [...TAB_ROUTES, ...SUB_ROUTES].map((r) => [r.path, r])
);

export function getRouteMeta(pathname: string): RouteMeta {
  return ROUTE_MAP.get(pathname) ?? { path: pathname, title: 'جسر' };
}

export function isTabRoot(pathname: string): boolean {
  return TAB_ORDER[pathname] !== undefined;
}

export function hapticTap(durationMs = 8) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(durationMs);
    }
  } catch {
    // Safe no-op on iOS Safari
  }
}
