export type ThemePreference = 'dark' | 'light' | 'system';

const STORAGE_KEY = 'jisr_theme';
const listeners = new Set<() => void>();

export function getThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // ignore
  }
  return 'dark';
}

export function resolveEffectiveTheme(pref: ThemePreference = getThemePreference()): 'dark' | 'light' {
  if (pref === 'system') {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  }
  return pref;
}

export function applyTheme(pref: ThemePreference = getThemePreference()) {
  if (typeof document === 'undefined') return;
  const effective = resolveEffectiveTheme(pref);
  document.documentElement.dataset.theme = effective;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', effective === 'light' ? '#f2f2f7' : '#000000');
  }
}

export function setThemePreference(pref: ThemePreference) {
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // ignore
  }
  applyTheme(pref);
  for (const fn of listeners) fn();
}

export function subscribeTheme(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof window !== 'undefined') {
  applyTheme();
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
    if (getThemePreference() === 'system') {
      applyTheme('system');
      for (const fn of listeners) fn();
    }
  });
}
