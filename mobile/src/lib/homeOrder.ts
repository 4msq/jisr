export type HomeCardId = 'next' | 'today' | 'transfer' | 'calls';
export type HomeSectionId = 'assistant' | 'pc' | 'briefing' | 'scenes' | 'clipboard' | 'quick' | 'schedule';

export const HOME_CARDS: ReadonlyArray<{ id: HomeCardId; label: string }> = [
  { id: 'next', label: 'أقرب موعد' },
  { id: 'today', label: 'مهام اليوم' },
  { id: 'transfer', label: 'آخر عملية نقل' },
  { id: 'calls', label: 'تذكيرات الاتصال' },
];

/** Whole blocks of the home page; the small cards above live inside 'quick'. */
export const HOME_SECTIONS: ReadonlyArray<{ id: HomeSectionId; label: string }> = [
  { id: 'assistant', label: 'المساعد الذكي' },
  { id: 'pc', label: 'حالة الكمبيوتر' },
  { id: 'briefing', label: 'موجز اليوم' },
  { id: 'scenes', label: 'أوضاع جسر' },
  { id: 'clipboard', label: 'الحافظة المشتركة' },
  { id: 'quick', label: 'البطاقات السريعة' },
  { id: 'schedule', label: 'جدول اليوم' },
];

export const DEFAULT_HOME_ORDER: HomeCardId[] = HOME_CARDS.map((c) => c.id);
export const DEFAULT_SECTION_ORDER: HomeSectionId[] = HOME_SECTIONS.map((s) => s.id);

const CARDS_KEY = 'jisr_home_order';
const SECTIONS_KEY = 'jisr_home_sections';
const listeners = new Set<() => void>();

/** Accepts only an exact permutation of `defaults`; anything else falls back to the default. */
function parseOrder<T extends string>(raw: string | null, defaults: readonly T[]): T[] {
  try {
    const arr: unknown = raw ? JSON.parse(raw) : null;
    if (
      Array.isArray(arr) &&
      arr.length === defaults.length &&
      new Set(arr).size === arr.length &&
      arr.every((id) => defaults.includes(id as T))
    ) {
      return arr as T[];
    }
  } catch {
    // invalid JSON → default
  }
  return [...defaults];
}

function readOrder<T extends string>(key: string, defaults: readonly T[]): T[] {
  try {
    return parseOrder(localStorage.getItem(key), defaults);
  } catch {
    return [...defaults];
  }
}

function writeOrder(key: string, order: readonly string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(order));
  } catch {
    // ignore
  }
  for (const fn of listeners) fn();
}

export const parseHomeOrder = (raw: string | null) => parseOrder(raw, DEFAULT_HOME_ORDER);
export const parseSectionOrder = (raw: string | null) => parseOrder(raw, DEFAULT_SECTION_ORDER);

export const getHomeOrder = () => readOrder(CARDS_KEY, DEFAULT_HOME_ORDER);
export const getSectionOrder = () => readOrder(SECTIONS_KEY, DEFAULT_SECTION_ORDER);

export const setHomeOrder = (order: HomeCardId[]) => writeOrder(CARDS_KEY, order);
export const setSectionOrder = (order: HomeSectionId[]) => writeOrder(SECTIONS_KEY, order);

/** Returns a new order with the item at `index` moved up (-1) or down (+1); the same array if it cannot move. */
export function moveHomeCard<T>(order: T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (target < 0 || target >= order.length) return order;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function subscribeHomeOrder(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
