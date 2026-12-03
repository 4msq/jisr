export type ThemePreference = 'dark' | 'light' | 'system' | 'najdi' | 'gazelle';

/** Colour-only palettes layered on the dark theme (data-palette on <html>). */
const PALETTE_COLORS: Partial<Record<ThemePreference, string>> = {
  najdi: '#0b0d1a',
  gazelle: '#16070a',
};

const STORAGE_KEY = 'jisr_theme';
const listeners = new Set<() => void>();

export function getThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system' || raw === 'najdi' || raw === 'gazelle') return raw;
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
  return pref === 'light' ? 'light' : 'dark';
}

export function applyTheme(pref: ThemePreference = getThemePreference()) {
  if (typeof document === 'undefined') return;
  const effective = resolveEffectiveTheme(pref);
  const root = document.documentElement;
  root.dataset.theme = effective;
  const paletteColor = PALETTE_COLORS[pref];
  if (paletteColor) root.dataset.palette = pref;
  else delete root.dataset.palette;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', paletteColor ?? (effective === 'light' ? '#f2f2f7' : '#000000'));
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
